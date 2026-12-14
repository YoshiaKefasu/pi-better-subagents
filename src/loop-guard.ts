/**
 * loop-guard.ts — detects a subagent stuck in a tool-call loop and breaks it.
 *
 * Three patterns, because a stuck agent loops in one of three ways:
 *
 *   1. **Same call, over and over.** The identical tool with byte-identical
 *      arguments, repeated. Detected by a per-fingerprint streak.
 *   2. **A short cycle.** A small set of calls repeating in order — `read A,
 *      read B, read A, read B, …`. No single call dominates, so a streak
 *      counter never fires; detected by scanning the recent history for a
 *      repeating sequence of period 2–8.
 *   3. **One dead end, ever-changing arguments.** The same file or directory
 *      hit over and over while every other argument changes — a new `pattern`
 *      for the same `path`. Each call is a distinct fingerprint, so (1) never
 *      fires and no cycle repeats, yet the run makes no progress. Detected by
 *      a coarse per-target count over a sliding window derived from the call's
 *      arguments (see
 *      `targetKey`); the tool name is never consulted, so MCP tools are covered
 *      without enumerating them.
 *
 * Both return `{ block: true, reason }` from `beforeToolCall`, so the model
 * sees the guard's message as a tool-result error and can change course —
 * rather than burning turns and tokens on a cycle it cannot escape on its own.
 *
 * The guard deliberately counts *fingerprints*, not tool names: `read` on a
 * different file each turn is normal exploration, while `read` on the same file
 * four times running is a loop. Fingerprint = tool name + its arguments with
 * object keys sorted (so `{a,b}` and `{b,a}` are the same call), joined with a
 * NUL separator so a tool name can never collide with an argument value.
 *
 * `get_subagent_result` is exempt: polling it is how a caller waits on a
 * background agent, which looks like a loop to a fingerprint counter but is a
 * legitimate wait. It still updates the history and streak, so a real cycle
 * that happens to route through it is still caught — the exemption only means
 * the exempt call itself is never the one blocked.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { renderTodos, type SubagentTodo } from "./nested-todos.js";
import { describeToolInput } from "./tool-input.js";

/** Block when the same fingerprint repeats this many times in a row. */
export const LOOP_THRESHOLD = 4;
/**
 * Hard-abort the subagent when the same fingerprint keeps being hammered past
 * this many consecutive repeats. {@link LOOP_THRESHOLD}..`(this - 1)` only
 * block (the model gets a chance to change course); reaching this count means
 * the blocks were ignored, so the run is terminated and the parent is told.
 */
export const LOOP_TERMINATE_THRESHOLD = 6;
/**
 * A period-p cycle that keeps cycling after its first block escalates to a
 * forced termination once the detector has fired this many times in a row
 * (the first firing blocks; this many consecutive firings means it ignored
 * the block). Mirrors the streak ladder, which blocks twice (4th, 5th) before
 * terminating on the 6th.
 */
export const CYCLE_TERMINATE_BLOCKS = 3;
/** Shortest repeating-sequence period the cycle detector considers. */
export const SEQUENCE_MIN_PERIOD = 2;
/** Longest repeating-sequence period — beyond this, a "cycle" is usually legitimate varied work. */
export const SEQUENCE_MAX_PERIOD = 8;
/** How many full cycles of a period-p sequence must repeat before blocking. */
export const SEQUENCE_REPEATS = 3;
/** Ring-buffer cap on remembered fingerprints for the cycle detector. */
export const MAX_HISTORY = 64;
/**
 * Block when the same *exploration target* is hit this many times inside
 * {@link TARGET_WINDOW}, even though the arguments differ. The screenshot case:
 * an agent grepping `src/renderer/win32/candidate_like_box.h` with a new
 * `pattern` every turn. Every call is a distinct fingerprint (so the streak
 * ladder never fires), yet it is the same dead end being hammered — 1,600+
 * calls, 7,000 s, no progress.
 */
export const TARGET_REPEAT_BLOCK = 12;
/**
 * Hard-abort once the same exploration target has been hit this many times
 * inside {@link TARGET_WINDOW}: the block above was ignored, so the run is
 * terminated and reported.
 */
export const TARGET_REPEAT_TERMINATE = 15;
/**
 * How many recent calls the target counter looks at.
 *
 * Counting a *window* rather than a run is deliberate: the observed 1,600-grep
 * dead end was not perfectly consecutive — every few turns one call went to the
 * containing directory (`src/renderer/win32`) instead of the file, which reset a
 * consecutive counter back to zero and hid the loop forever. A window lets one
 * stray call age out instead of erasing the evidence.
 */
export const TARGET_WINDOW = 20;
/**
 * Fields whose value names a place the call reads from: a file, a directory, a
 * URL. Matched on the *key*, case-insensitively, so an MCP tool called
 * `mcp__fs__read_multiple_files` with `path` is caught exactly like a built-in
 * `read` — the guard never enumerates tool names, because it cannot know the
 * MCP servers a given machine has installed.
 */
const LOCATOR_KEY_TOKENS: ReadonlySet<string> = new Set<string>([
  "path",
  "filepath",
  "filename",
  "file",
  "files",
  "dir",
  "directory",
  "folder",
  "url",
  "uri",
  "glob",
  "globs",
  "workspace",
  "repo",
  "repository",
]);
/**
 * Tokens that mark a key as payload no matter where they appear: a value named
 * `fileContent` / `sourceCode` / `sqlBody` is data an agent legitimately
 * rewrites every turn, never a place.
 */
const HARD_PAYLOAD_KEY_TOKENS: ReadonlySet<string> = new Set<string>([
  "content",
  "contents",
  "body",
  "data",
  "text",
  "bytes",
  "blob",
  "code",
  "sql",
]);
/**
 * Tokens that only mean "payload" when they are the *whole* key. `query` alone
 * is a search string, but `queryPath` names a place; `name` alone is an
 * identifier, but `fileName` is a file. Judging these as a compound would hide
 * exactly the dead end this axis exists to catch.
 */
const SOFT_PAYLOAD_KEY_TOKENS: ReadonlySet<string> = new Set<string>([
  "source",
  "query",
  "pattern",
  "regex",
  "id",
  "language",
  "cause",
  "name",
]);
/**
 * Keys that describe *where the process runs*, not what it works on. Skipped in
 * both passes: otherwise `bash {command:"git status", cwd:"/repo"}` would be
 * filed under `/repo`, and a dozen different git commands in one checkout would
 * read as one dead end.
 */
const CONTEXT_KEY_TOKENS: ReadonlySet<string> = new Set<string>(["cwd", "root"]);
// `root` is excluded on purpose: it is overwhelmingly the working directory of
// a listing command, and treating it as a target would block a dozen different
// `list` calls in one repo. Directory-scoped loops still surface through an
// explicit `path`/`dir` argument, which the keyed pass prefers.

/**
 * A string that *looks* like a locator even when its key says nothing:
 * contains a path separator, or is a `name.ext` whose extension starts with a
 * letter. The letter requirement keeps versions and decimals (`1.5`, `v1.2`,
 * `1.5.3`) out — those are values an agent legitimately varies.
 */
const LOCATOR_VALUE_HINT = /[\\/]|^(?=.*[A-Za-z])[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/;

/**
 * Tools whose repeated calls are a legitimate wait, not a loop. The guard
 * still records them (history + streak) so a cycle around them is caught; the
 * exemption only means the exempt call itself is never blocked.
 */
export const LOOP_GUARD_EXEMPT_TOOLS: ReadonlySet<string> = new Set<string>(["get_subagent_result"]);

/** What `beforeToolCall` returns to refuse a call. */
export interface LoopVerdict {
  block: true;
  reason: string;
  /**
   * Set on the verdict that must ALSO hard-abort the session (the loop survived
   * its block(s)). `installLoopGuard` reads this to abort + report; it is never
   * returned to the model as-is (the abort wins and the parent gets the report).
   */
  terminate?: true;
  /** Present exactly when {@link terminate} is set — the facts for the parent report. */
  terminationInfo?: LoopTerminationInfo;
}

/** Facts about a loop that escalated to a forced termination. */
export interface LoopTerminationInfo {
  /** The looping tool name (streak) or a compact label (cycle). */
  toolName: string;
  /** How many times the loop was observed when it tripped the terminate threshold. */
  count: number;
  /** Human-readable detail of what looped (already localized). */
  detail: string;
}

/**
 * Stable JSON with object keys sorted, so argument order never changes a
 * fingerprint. Arrays keep their order (position matters); primitives pass
 * through `JSON.stringify`.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  const parts = keys.map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${parts.join(",")}}`;
}

/**
 * A call's loop identity: tool name, a NUL separator, then the sorted-args
 * JSON. The NUL keeps a tool named `read{x:1}` from colliding with `read` on
 * args `{x:1}` — no legal tool name contains NUL.
 */
function fingerprint(toolName: string, input: unknown): string {
  return `${toolName}\0${input == null ? "" : stableStringify(input)}`;
}

/** Human-readable label for a fingerprint in the block reason. */
function shortLabel(fp: string): string {
  const nul = fp.indexOf("\0");
  const tool = nul === -1 ? fp : fp.slice(0, nul);
  const args = nul === -1 ? "" : fp.slice(nul + 1);
  return args && args !== "{}" ? `${tool}(${args})` : tool;
}

/**
 * The place a call is aimed at, or undefined when the tool names no single
 * locator. Deliberately generic — derived from the argument shape, never from a
 * list of tool names: built-ins, MCP tools and anything added later all work.
 *
 * Coarse on purpose: it is the axis along which an agent hammers one dead end
 * while varying every other argument (a new `pattern` for the same `path`, a
 * new `offset` for the same file, a new query against the same document).
 */
function targetKey(toolName: string, input: unknown): string | undefined {
  const locator = findLocator(input, 0);
  return locator === undefined ? undefined : `${toolName}\0${locator}`;
}


/**
 * Depth cap for the locator walk. Three levels covers the shapes seen in the
 * wild (`{path}`, `{request:{file_path}}`, `{args:{input:{path}}}`); deeper
 * nesting is request payload, and walking it would cost time per tool call.
 */
const LOCATOR_MAX_DEPTH = 3;
/**
 * Array entries inspected per level. Multi-file tools send a handful of paths;
 * eight is enough to find the first one without scanning a batch payload.
 */
const LOCATOR_MAX_ITEMS = 8;
/**
 * Strings longer than this are payload (file bodies, code blocks), never a
 * locator. 2 KB is well above the longest real path and far below any body, so
 * the walk rejects huge strings before copying them.
 */
const LOCATOR_MAX_CHARS = 2048;

/** Split `filePath` / `file_path` / `FILEPATH` into lowercase tokens. */
function keyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token !== "");
}

/** True when a key names a place (and is not a payload key such as `fileContent`). */
function isLocatorKey(key: string): boolean {
  const tokens = keyTokens(key);
  if (tokens.some(token => HARD_PAYLOAD_KEY_TOKENS.has(token))) return false;
  if (tokens.length === 1 && SOFT_PAYLOAD_KEY_TOKENS.has(tokens[0])) return false;
  return tokens.some(token => LOCATOR_KEY_TOKENS.has(token));
}

/** Normalize separators so `src\a.ts` and `src/a.ts` are one target. */
function normalizeLocator(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * First locator inside `value`, walking keys in sorted order so the result is
 * deterministic regardless of the JSON key order the model produced.
 *
 * Two passes on purpose: a *keyed* locator (`path`, `file_path`) always wins
 * over a value that merely looks like a path. Without that ordering, a
 * `bash {command:"git status", cwd:"/repo"}` call would be filed under `/repo`
 * and a dozen different git commands in one checkout would read as one dead end.
 */
function findLocator(value: unknown, depth: number): string | undefined {
  return walkLocator(value, depth, true) ?? walkLocator(value, depth, false);
}

function walkLocator(value: unknown, depth: number, byKey: boolean): string | undefined {
  if (depth > LOCATOR_MAX_DEPTH || value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, LOCATOR_MAX_ITEMS)) {
      const hit = walkLocator(item, depth + 1, byKey);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (keyTokens(key).some(token => CONTEXT_KEY_TOKENS.has(token))) continue;
    const entry = record[key];
    if (typeof entry === "string") {
      // Length is checked BEFORE trim(): a 500KB file body must not be copied
      // just to be discarded.
      if (entry.length > LOCATOR_MAX_CHARS) continue;
      const trimmed = entry.trim();
      if (trimmed === "") continue;
      const hit = byKey ? (isLocatorKey(key) ? trimmed : undefined) : LOCATOR_VALUE_HINT.test(trimmed) ? trimmed : undefined;
      if (hit !== undefined) return normalizeLocator(hit);
      continue;
    }
    const hit = walkLocator(entry, depth + 1, byKey);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Locator part of a target key (`tool\0locator`), for the block reason. */
function shortLocator(target: string): string {
  const nul = target.indexOf("\0");
  return nul === -1 ? target : target.slice(nul + 1);
}

function loopReason(detail: string): LoopVerdict {
  return {
    block: true,
    reason:
      `【⚠️ループ検知】${detail}。` +
      "同じ操作の繰り返しをやめ、別のアプローチを試すか、これ以上進めないならその旨を報告して終了してください。",
  };
}

/**
 * Build the verdict that escalates a surviving loop to a forced termination.
 * Carries {@link LoopTerminationInfo} out-of-band (on the verdict) so
 * `installLoopGuard` can abort the session and hand the parent a report without
 * the model ever acting on this call.
 */
function terminateReason(info: LoopTerminationInfo): LoopVerdict {
  return {
    block: true,
    terminate: true,
    terminationInfo: info,
    reason:
      `【⚠️ループ検知】${info.detail}。ブロック後も解消しないため、このサブエージェントを強制終了します。`,
  };
}

/**
 * Per-session loop detector. One instance per subagent session, held in a
 * {@link WeakMap} by `installLoopGuard` so the streak/history survive across
 * the many `beforeToolCall` invocations of a single run.
 */
export class LoopGuard {
  /** Consecutive repeats of the current fingerprint. */
  private streak = 0;
  /** The fingerprint currently streaking, or undefined before the first call. */
  private lastKey: string | undefined;
  /**
   * Recent exploration targets (see {@link targetKey}), oldest first, capped at
   * {@link TARGET_WINDOW}. A *window* rather than a streak: an occasional call
   * aimed elsewhere must age out, not reset the count (the real dead end
   * alternated the file with its parent directory).
   */
  private readonly targetHistory: string[] = [];
  /** Recent fingerprints, oldest first, capped at {@link MAX_HISTORY}. */
  private readonly history: string[] = [];
  /**
   * Consecutive cycle-detector firings. A period-p loop that keeps cycling
   * AFTER its first block re-fires the detector on each subsequent call; once
   * this run reaches {@link CYCLE_TERMINATE_BLOCKS} the loop has ignored its
   * block, so it escalates to a forced termination.
   */
  private cycleBlockRun = 0;
  /**
   * Latch: once a loop has escalated to a forced termination, EVERY subsequent
   * call is refused unconditionally. `session.abort()` is fire-and-forget — it
   * settles the in-flight prompt asynchronously, so the hook that triggered it
   * still returns and the model may squeeze in more turns before the abort
   * lands. Without this latch those post-terminate turns sail straight through
   * (the observed run kept hammering the same `bash` call 60+ times past the
   * terminate threshold). The first terminate verdict is cached in
   * {@link terminatedVerdict} and replayed for every call afterwards, so no
   * further call ever reaches the model.
   */
  private terminated = false;
  /** The cached terminate verdict replayed once {@link terminated} is latched. */
  private terminatedVerdict: LoopVerdict | undefined;

  /**
   * Record a tool call and return a block verdict if it completes a loop.
   *
   * Exempt tools are recorded but never blocked: they update `streak` and
   * `history` exactly like any other call, so a cycle routing through them is
   * caught on the non-exempt member, but the exempt call itself always passes.
   */
  observe(toolName: string, input: unknown): LoopVerdict | undefined {
    // Double lock: once terminated, refuse everything unconditionally. This is
    // the backstop for the async-abort gap — the abort will stop the run, but
    // until it does, no further call may reach the model.
    if (this.terminated) return this.terminatedVerdict;

    const key = fingerprint(toolName, input);
    const exempt = LOOP_GUARD_EXEMPT_TOOLS.has(toolName);

    // Streak: the same fingerprint back-to-back.
    if (key === this.lastKey) {
      this.streak++;
    } else {
      this.streak = 1;
      this.lastKey = key;
    }

    // Coarse window: the same exploration target hit repeatedly with different
    // arguments. One call aimed elsewhere does NOT reset it (the real dead end
    // interleaved the file with its parent directory); entries age out of
    // TARGET_WINDOW instead.
    // Exempt tools are a legitimate wait: they must not advance this counter,
    // or a dozen `get_subagent_result` polls would prime a block for the next
    // real call on the same target.
    const target = exempt ? undefined : targetKey(toolName, input);
    if (target !== undefined) {
      this.targetHistory.push(target);
      if (this.targetHistory.length > TARGET_WINDOW) this.targetHistory.shift();
    }
    const targetHits =
      target === undefined ? 0 : this.targetHistory.filter(key => key === target).length;

    // History for the cycle detector, capped so memory stays bounded and old
    // calls eventually fall out of consideration.
    this.history.push(key);
    if (this.history.length > MAX_HISTORY) this.history.shift();

    // An exempt call is never the one blocked — but it has been recorded.
    if (exempt) return undefined;

    // Streak: block at LOOP_THRESHOLD, hard-abort at LOOP_TERMINATE_THRESHOLD.
    if (this.streak >= LOOP_TERMINATE_THRESHOLD) {
      return this.latchTerminate({
        toolName: toolName,
        count: this.streak,
        detail: `同一のツール呼び出し（${shortLabel(key)}）が ${this.streak} 回連続しました`,
      });
    }
    if (this.streak >= LOOP_THRESHOLD) {
      return loopReason(`同一のツール呼び出し（${shortLabel(key)}）が ${this.streak} 回連続しました`);
    }

    // Coarse target streak: same file/dir hammered with ever-changing
    // arguments. The exact-fingerprint ladder above can never see this, which
    // is how a run reached 1,600+ greps on one file without being stopped.
    if (target !== undefined && targetHits >= TARGET_REPEAT_TERMINATE) {
      return this.latchTerminate({
        toolName: toolName,
        count: targetHits,
        detail:
          `同じ対象（${shortLocator(target)}）への ${toolName} が引数を変えながら ` +
          `直近 ${TARGET_WINDOW} 回のうち ${targetHits} 回に達しました`,
      });
    }
    if (target !== undefined && targetHits >= TARGET_REPEAT_BLOCK) {
      return loopReason(
        `同じ対象（${shortLocator(target)}）への ${toolName} が引数を変えながら ` +
          `直近 ${TARGET_WINDOW} 回のうち ${targetHits} 回に達しました`,
      );
    }

    const cycle = this.detectCycle();
    if (cycle === undefined) {
      // No loop right now — a cycle that resolved must earn its escalation afresh.
      this.cycleBlockRun = 0;
      return undefined;
    }
    this.cycleBlockRun++;
    if (this.cycleBlockRun >= CYCLE_TERMINATE_BLOCKS) {
      // The cycle already blocked (at least once) and is still cycling.
      const seq = this.currentCycleSequence() ?? "周期ループ";
      return this.latchTerminate({
        toolName: toolName,
        count: this.cycleBlockRun,
        detail: `ツール呼び出しが周期ループ（${seq}）をブロック後も解消せず ${this.cycleBlockRun} 回連続で検知しました`,
      });
    }
    return cycle;
  }

  /**
   * Escalate to a forced termination and latch the guard. The first call
   * builds the terminate verdict, sets {@link terminated}, and caches it; every
   * call after that replays the cached verdict via the {@link terminated}
   * check at the top of {@link observe}. Returns the verdict either way.
   */
  private latchTerminate(info: LoopTerminationInfo): LoopVerdict {
    if (!this.terminated) {
      this.terminated = true;
      this.terminatedVerdict = terminateReason(info);
    }
    return this.terminatedVerdict!;
  }

  /**
   * The most recent period-p sequence (labels), recovered from the tail the
   * detector just matched. Best-effort — only used to label a cycle termination.
   */
  private currentCycleSequence(): string | undefined {
    for (let period = SEQUENCE_MIN_PERIOD; period <= SEQUENCE_MAX_PERIOD; period++) {
      const needed = period * SEQUENCE_REPEATS;
      if (this.history.length < needed) continue;
      const tail = this.history.slice(this.history.length - needed);
      let allMatch = true;
      for (let i = 0; i < period; i++) {
        const base = tail[i];
        for (let cycle = 1; cycle < SEQUENCE_REPEATS; cycle++) {
          if (tail[cycle * period + i] !== base) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) break;
      }
      if (allMatch) return tail.slice(0, period).map(shortLabel).join(" → ");
    }
    return undefined;
  }

  /**
   * Scan the tail of the history for a repeating sequence of period 2–8 that
   * has cycled {@link SEQUENCE_REPEATS} times. Returns on the smallest such
   * period, so a period-2 loop is reported as period 2 rather than a multiple.
   */
  private detectCycle(): LoopVerdict | undefined {
    const h = this.history;
    for (let period = SEQUENCE_MIN_PERIOD; period <= SEQUENCE_MAX_PERIOD; period++) {
      const needed = period * SEQUENCE_REPEATS;
      if (h.length < needed) continue;
      const tail = h.slice(h.length - needed);
      let allMatch = true;
      for (let i = 0; i < period; i++) {
        const base = tail[i];
        for (let cycle = 1; cycle < SEQUENCE_REPEATS; cycle++) {
          if (tail[cycle * period + i] !== base) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) break;
      }
      if (allMatch) {
        const seq = tail.slice(0, period).map(shortLabel).join(" → ");
        return loopReason(
          `ツール呼び出しが周期 ${period} のループ（${seq}）を ${SEQUENCE_REPEATS} 周回しました`,
        );
      }
    }
    return undefined;
  }

  /** Forget all history — used when a session is resumed so a stale streak cannot block a fresh run. */
  reset(): void {
    this.streak = 0;
    this.lastKey = undefined;
    this.targetHistory.length = 0;
    this.history.length = 0;
    this.cycleBlockRun = 0;
    this.terminated = false;
    this.terminatedVerdict = undefined;
  }
}

/** One guard per session, so the streak/history persist across a run's many calls. */
const guards = new WeakMap<AgentSession, LoopGuard>();
/**
 * Sessions whose loop already triggered `abort()`. The guard's latch replays the
 * terminate verdict for every later call (the abort is fire-and-forget, so the
 * run keeps producing turns until it lands), and aborting once per replayed
 * verdict would spam the session with redundant aborts.
 */
const abortedSessions = new WeakSet<AgentSession>();

/**
 * The loop that forced a termination, per session. Set by `installLoopGuard`
 * when the guard escalates past its block(s); the runner reads it via
 * {@link consumeLoopTermination} once the aborted run settles and renders the
 * parent-facing report (it owns the todo key + session transcript). One-shot:
 * cleared on read so a resumed run starts clean.
 */
const pendingTerminations = new WeakMap<AgentSession, LoopTerminationInfo>();

/**
 * Take the pending loop-termination info for a session, if the guard forced one.
 * One-shot: reading it clears it.
 */
export function consumeLoopTermination(session: AgentSession): LoopTerminationInfo | undefined {
  const info = pendingTerminations.get(session);
  if (info !== undefined) pendingTerminations.delete(session);
  return info;
}

/**
 * Render the parent-facing forced-termination report: the current todo list and
 * the last few tool calls before the loop, so the parent can resume from where
 * the child actually was rather than from a bare "it looped".
 */
export function buildLoopTerminationReport(
  session: AgentSession,
  agentName: string,
  info: LoopTerminationInfo,
  todos: SubagentTodo[],
): string {
  const parts: string[] = [];
  parts.push(`${agentName}サブエージェントがループハルシネーションで止まらなかった。最後のtodoと数ターンを残します。`);
  parts.push("", "【現在のToDoリスト】", todos.length > 0 ? renderTodos(todos) : "（ToDoは空）");
  parts.push("", "【ループ前の直近のツール実行】");
  const recent = recentToolCalls(session);
  parts.push(recent.length > 0 ? recent.join("\n") : "（直近のツール実行なし）");
  parts.push("", `【強制終了】${info.toolName} で ${info.count} 回で強制終了（${info.detail}）。`);
  return parts.join("\n");
}

/**
 * The last few distinct tool calls, oldest first, for the termination report.
 * Consecutive repeats of the same call (the loop itself) collapse to one entry,
 * so the pre-loop work surfaces instead of N copies of the looping call.
 */
function recentToolCalls(session: AgentSession, limit = 5): string[] {
  const out: string[] = [];
  let last = "";
  const msgs = session.messages;
  for (let i = msgs.length - 1; i >= 0 && out.length < limit; i--) {
    const msg = msgs[i];
    if (msg.role !== "assistant") continue;
    for (const c of msg.content) {
      if (c.type !== "toolCall") continue;
      const call = c as { name?: string; toolName?: string; arguments?: unknown; input?: unknown };
      const name = call.name ?? call.toolName ?? "unknown";
      const input = describeToolInput(call.arguments ?? call.input);
      const fp = `${name}\0${input ?? ""}`;
      if (fp === last) continue; // collapse the loop's own repetition
      last = fp;
      out.push(`- ${name}${input ? ` — ${input}` : ""}`);
      if (out.length >= limit) break;
    }
  }
  return out.reverse();
}

/**
 * Wrap a session's `beforeToolCall` with a loop guard.
 *
 * Delegates to the prior hook FIRST and counts nothing when the prior hook
 * blocked — a call refused for being out of scope is not evidence of a loop,
 * and counting it would let scope rejections masquerade as loop detections.
 * When the prior hook passes, the call is recorded and may itself be blocked.
 *
 * No-op when `enabled` is false, so `loopDetectionEnabled: false` removes the
 * guard without touching the session's existing `beforeToolCall` chain.
 */
export function installLoopGuard(session: AgentSession, enabled: boolean): void {
  if (!enabled) return;
  let guard = guards.get(session);
  if (!guard) {
    guard = new LoopGuard();
    guards.set(session, guard);
  }
  const prior = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    const outer = await prior?.(context, signal);
    if (outer?.block === true) return outer;
    const verdict = guard!.observe(context.toolCall.name, context.toolCall.arguments);
    if (verdict) {
      if (verdict.terminate) {
        // The loop survived its block(s): record the facts and abort the run.
        // The abort is fire-and-forget (it settles the in-flight prompt once
        // this hook returns); the runner renders the parent report from
        // consumeLoopTermination after the run unwinds.
        pendingTerminations.set(session, verdict.terminationInfo!);
        if (!abortedSessions.has(session)) {
          abortedSessions.add(session);
          void session.abort();
        }
      }
      return { block: true, reason: verdict.reason };
    }
    return outer;
  };
}

/**
 * Reset the guard installed on a session (no-op if none). Called on resume so
 * a streak accumulated before the pause cannot block the first call of the new
 * run — the model is choosing afresh, not mid-loop.
 */
export function resetLoopGuard(session: AgentSession): void {
  guards.get(session)?.reset();
  abortedSessions.delete(session);
}
