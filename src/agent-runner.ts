/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, InlineExtension, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import * as piSdk from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType } from "./agent-types.js";
import { clearAskUserWaiting, createAskUserTool, isAskUserWaiting, waitForAskUserAnswer } from "./ask-user.js";
import { runInChildSessionContext } from "./child-context.js";
import { buildParentContext, extractText } from "./context.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { grantGitAllowance, installGitGuard } from "./git-guard.js";
import { buildLoopTerminationReport, consumeLoopTermination, installLoopGuard } from "./loop-guard.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { classifyRetryFailure, isAuthUnavailable, isFreeTierError, isUpstreamUnreachableError, isUsageLimitError, parseModelChain, parseRetryDelaySeconds } from "./model-fallback-chain.js";
import { describeModel, resolveModel } from "./model-resolver.js";
import { createNestedTodoTool, NESTED_TODO_TOOL_NAME, peekNestedTodos, resolveNestedTodoKey } from "./nested-todos.js";
import { createNestedSubagentTools, getMaxSubagentDepth, type NestedAgentManager } from "./nested-tools.js";
import { buildProjectMemoryBlock } from "./project-memory.js";
import { buildAgentPrompt, type PromptExtras } from "./prompts.js";
import { isGitProtectionEnabled, isLoopDetectionEnabled } from "./settings.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
import { getThoughtLoopGuard, resetThoughtLoopGuard, THOUGHT_LOOP_KICK_PROMPT, ThoughtLoopExhaustedError } from "./thought-loop-guard.js";
import { describeToolInput } from "./tool-input.js";
import type { LiveProgress, NotificationDetails, ResultDisplayMode, SubagentType, ThinkingLevel } from "./types.js";
import type { LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";

/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  WORKFLOW: "SubagentWorkflow",
  GET_RESULT: "get_subagent_result",
  STEER: "steer_subagent",
  STOP: "stop_subagent",
} as const;

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest actually
 * lists this entry. That "declares this entry" check is deliberate: our own test
 * fixtures live under this repo, whose root manifest declares `./src/index.ts`
 * as `@tintinweb/pi-subagents`, so a looser rule would misattribute every
 * co-located file to `pi-subagents`.
 */
function extensionPackageName(extPath: string): string | undefined {
  const entry = resolve(extPath);
  let dir = dirname(extPath);
  for (;;) {
    // Climbing into node_modules means we've left the owning package's tree.
    if (basename(dir) === "node_modules") return undefined;
    let pkg: { name?: unknown; pi?: { extensions?: unknown } };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return undefined; // walked to the filesystem root
      dir = parent;
      continue;
    }
    // First package.json wins — it's the package root; decide here.
    const entries = pkg.pi?.extensions;
    if (
      typeof pkg.name === "string" &&
      Array.isArray(entries) &&
      entries.some((e) => typeof e === "string" && resolve(dir, e) === entry)
    ) {
      const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
      return short.toLowerCase();
    }
    return undefined;
  }
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
  const canonical = extensionCanonicalName(extPath);
  const pkg = extensionPackageName(extPath);
  return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
    if (!isPathEntry) {
      names.add(entry.toLowerCase());
      continue;
    }
    let p = entry;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = homedir() + p.slice(1);
    }
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - `beforeToolCall` blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(
  session: AgentSession,
  ctx: {
    loader: DefaultResourceLoader;
    toolNames: string[];
    disallowedSet: Set<string> | undefined;
    extNames: Set<string>;
    narrowing: Map<string, Set<string>>;
    /**
     * Injected `customTools` to keep active regardless of the built-in list.
     *
     * Two kinds arrive here and they are blocked for different reasons: opt-in
     * nested-delegation tools share EXCLUDED_TOOL_NAMES' names, and
     * StructuredOutput is simply not a built-in, so neither survives a `keep`
     * seeded from `toolNames`.
     */
    readmitToolNames: Set<string>;
  },
): void {
  const { loader, toolNames, disallowedSet, extNames, narrowing, readmitToolNames } = ctx;

  // The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
  // selector is present, extension tools become an explicit allowlist — a loaded
  // extension not named by a selector contributes nothing (its handlers still ran),
  // and `ext:foo/bar` narrows `foo` to just `bar`.
  const inScope = (): Set<string> => {
    const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
    // Tools with `deferred`/`codemode` exposure must stay off the model's tool list
    // until something declares them — `tool_search` does that, and the block further
    // down keeps them alive afterwards. Gating this loop is required: without it every
    // MCP tool would be re-declared on each `turn_end`.
    const active = new Set(session.getActiveToolNames());
    const optInActive = extNames.size > 0;
    for (const extension of loader.getExtensions().extensions) {
      const canons = extensionCanonicalNames(extension.path);
      if (optInActive && !canons.some((c) => extNames.has(c))) continue;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
      for (const [name, entry] of extension.tools) {
        if (narrowed && !narrowed.has(name)) continue;
        if (disallowedSet?.has(name)) continue;
        const exposure = entry?.definition?.exposure;
        if ((exposure === "deferred" || exposure === "codemode") && !active.has(name)) continue;
        keep.add(name);
      }
    }
    // Belt-and-braces: keep an already-active deferred/codemode tool in scope, so a
    // tool that `tool_search` declared survives the next `renarrow()`.
    for (const tool of session.getAllTools()) {
      if (!active.has(tool.name)) continue;
      if (disallowedSet?.has(tool.name)) continue; // disallowed_tools wins over tool_search
      if (tool.exposure === "deferred" || tool.exposure === "codemode") keep.add(tool.name);
    }
    for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
    // Injected tools are legitimately active for this agent — re-admit them so
    // the renarrow keeps them in the active set and beforeToolCall doesn't
    // block them. Already vetted against `disallowed_tools` by the caller,
    // which is the only place that knows which kind may be taken back.
    for (const name of readmitToolNames) keep.add(name);
    return keep;
  };

  const renarrow = () => {
    const allowed = inScope();
    const next = session.getAllTools().map((t) => t.name).filter((n) => allowed.has(n));
    const current = session.getActiveToolNames();
    // setActiveToolsByName unconditionally rebuilds the system prompt, so skip
    // the no-op that steady-state turns would otherwise pay for every turn.
    if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
      session.setActiveToolsByName(next);
    }
  };

  // Activate what registered during session_start (eager MCP servers); pi would
  // otherwise leave only its four default built-ins active at turn 1.
  renarrow();

  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") renarrow();
  });

  const priorBeforeToolCall = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    if (!inScope().has(context.toolCall.name)) {
      return {
        block: true,
        reason: `Tool "${context.toolCall.name}" is not available to this subagent.`,
      };
    }
    return priorBeforeToolCall?.(context, signal);
  };
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 *
 * Exported because the widget's turn counter (`↻3≤20`) has to predict this
 * before the run starts, and a second copy of the expression would drift from
 * the one below that enforces it.
 */
export function resolveEffectiveMaxTurns(type: string, explicit?: number): number | undefined {
  return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void { rememberAgents = b; }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/**
 * サーバー要求 retry-delay（30分以内）時の自前待機。サーバーの指示時間は使わず
 * 専用定数で即時再送する（OWN_RETRY_BASE_MS = 0：待機なし即時再送）。stream用
 * subagents-retry の baseDelayMs とは独立。最大3回 — 超えたらフォールバックへ。
 */
const OWN_RETRY_BASE_MS = 0;
const OWN_RETRY_BACKOFF_CAP_MS = 0;
const OWN_RETRY_MAX = 3;

/**
 * FreeTierError（OpenCode 無料枠の IP 制限）の同一モデル再送。プロキシ側は
 * 切り替え中（connecting）でもリクエストをブロックせず素通しできるため、
 * エージェント側で待機せず直ちに同一モデルで再送する（WAIT_MS = 0）。
 * フォールバック（次モデルへ）より先にここを消費する。
 * 最大3回 — 超えたら初めて pendingFallbacks へ。
 */
const FREE_TIER_RETRY_MAX = 3;
const FREE_TIER_RETRY_WAIT_MS = 0;

/** 中断対応の待機。abort 済みなら即時復帰する。 */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 *
 * `configModel` にカンマ連鎖がある場合、先頭から順に走査し、最初に登録済みの
 * モデルを返す（先頭が未登録でも後続が使えるなら即死させないため）。全員
 * 解決不能な場合は `parentModel` へは逃げず `undefined` を返す。フロントマター
 * `model:` はそのエージェントの意図を表すため、解決不能なら黙って親モデルで
 * 走らせるのではなく、呼び出し側（runAgent）にエラーとして扱わせる。
 * `configModel` が無い場合のみ親モデルへフォールバックする。
 */
export function resolveDefaultModel(
  parentModel: Model<any> | undefined,
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
  configModel?: string,
): Model<any> | undefined {
  if (configModel) {
    // 連鎖（カンマ区切り）を先頭から順に走査し、最初に利用可能なモデルを返す。
    // フォールバック先は runAgent のプロンプトループで遅延解決されるが、ここでは
    // 「先頭が未登録でも即死させない」ことが主眼のため、登録済みモデルを採用する。
    const chain = parseModelChain(configModel);
    const available = registry.getAvailable?.();
    const availableKeys = available
      ? new Set(available.map((m: any) => `${m.provider}/${m.id}`))
      : undefined;
    const isAvailable = (p: string, id: string) =>
      !availableKeys || availableKeys.has(`${p}/${id}`);

    for (const head of chain) {
      const slashIdx = head.indexOf("/");
      if (slashIdx === -1) continue;
      const provider = head.slice(0, slashIdx);
      const modelId = head.slice(slashIdx + 1);
      const found = registry.find(provider, modelId);
      if (found && isAvailable(provider, modelId)) return found;
    }
    // 連鎖全体を解決できなかった — 親モデルへ逃げない（呼び出し側でエラー化）。
    return undefined;
  }

  return parentModel;
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

export interface RunOptions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /**
   * Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`).
   *
   * The session name is the ONLY on-disk record of who this conversation
   * belongs to — the pi session id is pi's own, and nothing else links a
   * `.jsonl` back to an agent. It is written as
   * `<type>#<handle>#<alias>#<id8>`, keeping only the parts that exist, so
   * `Agent({ resume })` and `findSessionOnDisk` can reach a finished agent by
   * handle, alias or id from the file alone, once its in-memory record is
   * gone.
   */
  agentId?: string;
  /** Top-level handle this agent was allocated (`@explore`), if any. */
  handle?: string;
  /** Second handle from the spawner's `name` (`@auth-audit`), if any. */
  alias?: string;
  model?: Model<any>;
  /**
   * モデルフォールバック連鎖の残り（先頭を除く生文字列）。先頭は `model`
   * または agentConfig.model として解決済みのはずで、ここにある分は
   * プロンプトループが切替時点で遅延解決する。カンマ無し指定では空。
   */
  modelFallbacks?: string[];
  maxTurns?: number;
  signal?: AbortSignal;
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  /**
   * Stream idle timeout (ms): how long the upstream may stay silent (no session
   * events at all) while `session.prompt()` is awaited before the runner aborts
   * the session and surfaces a retryable "response idle timeout" failure. Tool
   * execution windows are excluded, so a long bash command or test run never
   * trips it. `0` disables the guard; undefined falls back to the default.
   */
  streamIdleTimeoutMs?: number;
  /**
   * Reopen this pi session file rather than starting an empty conversation.
   * `createAgentSession` seeds itself from whatever its SessionManager holds,
   * so pointing it at an existing file rehydrates that agent's history and the
   * prompt continues it. Everything else — tools, model, system prompt, turn
   * caps — is still resolved from the agent type, so the continuation runs
   * under the type's *current* definition, not the one the original run used.
   */
  resumeSessionFile?: string;
  /**
   * True when another agent spawned this one. Only top-level agents get a
   * handle, so only they can be reopened by name — which is the whole reason
   * `rememberAgents` persists a session at all. A nested run's transcript would
   * be unreachable by anything, so it stays in memory unless its own
   * frontmatter asks otherwise.
   */
  nested?: boolean;
  /**
   * True when a workflow run spawned this agent. Its final text is the value
   * `agent()` resolves to rather than a report a person reads, and the prompt
   * says so — but only when `structuredOutput` is unset, since that child
   * already has a `StructuredOutput` tool to answer through and two competing
   * "this is how you return your answer" instructions is worse than one.
   */
  workflow?: boolean;
  /** Override working directory (e.g. for worktree isolation). */
  cwd?: string;
  /**
   * Directory the worktree copy was created from. Set only when `cwd` points
   * into a worktree — the prompt then tells the agent to stay in the copy
   * instead of following the inherited parent prompt back to the main tree.
   */
  worktreeBase?: string;
  /**
   * Where .pi config is discovered (project extensions, skills, pi settings,
   * agent memory). Default: same as the working directory. The manager sets
   * this to the parent session's cwd when `SpawnOptions.cwd` points the
   * working directory elsewhere — the agent works *there* but carries the
   * parent project's config (the target's `.pi` extensions never execute).
   *
   * WARNING for future callers: if you pass `cwd` pointing at a directory the
   * user didn't open, you almost certainly must pass `configCwd` too —
   * omitting it makes the target's `.pi` extensions execute in this process.
   * (Worktree isolation is the one intentional exception: its copy IS the
   * parent's repo, so config resolving inside it is correct.)
   */
  configCwd?: string;
  /** Called on tool start/end with activity info. */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  /**
   * Called on streaming thinking deltas, before any visible text. Lets the
   * widget/viewer show what the model is reasoning about during the silent
   * window before the first text_delta (where the row would otherwise read a
   * bare "thinking…").
   */
  onThinkingDelta?: (delta: string, fullText: string) => void;
  /**
   * Open the git guard for one blocked call in this run.
   *
   * The caller passes `allowGit: true` when it explicitly wants the agent to
   * perform a git write (a commit, a targeted checkout) that the guard would
   * otherwise refuse. One-shot: the next blocked git call passes and the guard
   * closes again, so a single request cannot become a session-wide bypass.
   */
  allowGitOnce?: boolean;
  onSessionCreated?: (session: AgentSession) => void;
  /**
   * Called with the shared {@link LiveProgress} object on each relevant session
   * event (same reference every time). Lets a caller park uncommitted current-turn
   * progress on a record so pollers can see turn-1 progress before it commits.
   */
  onLiveProgress?: (live: LiveProgress) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /**
   * Called once per assistant message_end with that message's usage delta.
   * Lets callers maintain a lifetime accumulator that survives compaction
   * (which replaces session.state.messages and resets stats-derived sums).
   *
   * `cost` is pi's own `usage.cost.total` for that message — priced from the
   * model's rates, so it is 0 (not missing) for a model pi has no pricing for.
   * We never price anything ourselves; every dollar figure this extension shows
   * or reports traces back to this field.
   */
  onAssistantUsage?: (usage: LifetimeUsage) => void;
  /**
   * Called when the session successfully compacts. `tokensBefore` is upstream's
   * pre-compaction context size estimate. Aborted compactions don't fire.
   */
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * Make this child report through a `StructuredOutput` tool built from this
   * schema, and put the validated payload on {@link RunResult.structuredJson}.
   *
   * Already compiled by the caller, so a schema this runtime cannot validate
   * fails at the call that wrote it rather than inside the child.
   */
  structuredOutput?: CompiledSchema;
  /** Runtime bridge for opt-in child-safe nested delegation. */
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    depth: number;
    maxSubagentDepth?: number;
  };
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  /** True if the agent was hard-aborted (max_turns + grace exceeded). */
  aborted: boolean;
  /** True if the agent was steered to wrap up (hit soft turn limit) but finished in time. */
  steered: boolean;
  /**
   * Boundary of THIS invocation's own output: the message count captured before
   * the prompt was sent. The early-return gate reads it as `startIndex` so an
   * empty final turn is only attributed to the CURRENT turn — without it a
   * resume that committed no new assistant would be judged against a stale
   * empty turn from a previous one (see {@link getLastAssistantText}, same
   * #144-shaped boundary contract).
   */
  startLen: number;
  /**
   * A failure message for the run's FINAL assistant turn, when that turn failed:
   * a provider error (stopReason "error"), or a "length" stop that produced no
   * text (a silent max-token death). pi resolves an exhausted-retries failure
   * normally instead of rejecting, so without this the manager would report such
   * a run as completed — with an empty result, or worse, an earlier turn's text
   * presented as the answer (#144). Undefined for a clean stop, or a "length"
   * stop that produced text (a legitimate truncated answer).
   */
  failure?: string;
  /**
   * The validated `StructuredOutput` payload as canonical JSON, when the caller
   * asked for a schema and the child produced one.
   *
   * Deliberately not folded into {@link responseText}: `record.result` picks up
   * a worktree branch note on the way out, which would leave the caller with
   * unparseable JSON, and merging the two would make "produced structured
   * output" indistinguishable from "happened to answer in JSON".
   */
  structuredJson?: string;
  /** Whether the extra structured-output prompt had to be sent. */
  structuredRetried?: boolean;
}

/**
 * 既存のセッション名（`type#token#token`）をトークン配列に分解する。
 *
 * resume のたびに `setSessionName` が走るため、旧い名前を捨てると過去の
 * 短縮IDがディスクから消え、`get_subagent_result` / `resume` がその ID で
 * 引けなくなる。空トークンは落とし、大小の重複は元の表記を保って間引く。
 */
function existingNameTokens(name: string | undefined): string[] {
  if (!name) return [];
  const out: string[] = [];
  for (const token of name.split("#")) {
    const trimmed = token.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
  let text = "";
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // message_start also fires for user and toolResult messages — resetting on
    // those would wipe assistant text already collected. Reset only when a new
    // ASSISTANT message begins, so getText() is the last assistant message's text.
    if (event.type === "message_start" && event.message.role === "assistant") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
  });
  return { getText: () => text, unsubscribe };
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` is the message count captured before the prompt, so the walk-back
 * never crosses into a previous turn: on a resume whose new turn failed empty,
 * this returns "" instead of the prior turn's answer (#144). Defaults to 0 (a
 * fresh spawn, where the whole history belongs to this run).
 */
function getLastAssistantText(session: AgentSession, startIndex = 0): string {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Two failure shapes, both keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * "aborted" is handled by the manager's abort flag / "stopped" guard, not here.
 * Bounded by `startIndex` (like the text fallback) so a resume that produced no
 * assistant message of its own never inherits a PRIOR turn's stop reason.
 */
function finalTurnError(session: AgentSession, startIndex = 0): string | undefined {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    if (msg.stopReason === "error") {
      return (msg as { errorMessage?: string }).errorMessage?.trim() || "provider error with no output";
    }
    if (msg.stopReason === "length" && !extractText(msg.content).trim()) {
      return "run hit the output token limit before producing any text";
    }
    return undefined;
  }
  return undefined;
}

/**
 * The failure text for a thinking loop that exhausted its KICK resend budget.
 *
 * Deliberately a FIXED string carrying only the repeated unit's LENGTH (never
 * its text): `classifyRetryFailureFamily` classifies by substring match over the
 * lowercased failure, so embedding the raw `unit` could let a unit that happens
 * to read like a transport error ("connection reset", "socket hang up", …) get
 * swallowed into a stream retry — the one thing a loop exhaustion must never do.
 * The fixed message matches none of RETRYABLE_STREAM_ERRORS /
 * TRANSIENT_RETRYABLE_ERRORS, so it classifies as `"none"` → no retry, no
 * fallback, and the parent just sees the explicit “打ち切り” result.
 *
 * Both call shapes use it: `runAgent` parks it in `failure` (→ `result.failure`),
 * `resumeAgent` throws it (→ rejects the promise).
 */
function thoughtLoopExhaustion(guard: ReturnType<typeof getThoughtLoopGuard>): string {
  const text = new ThoughtLoopExhaustedError(guard?.takeExhaustedInfo()).message;
  return text;
}

/** `thoughtLoopExhaustion` as a throwable `Error` (the `resumeAgent` reject path). */
function thoughtLoopExhaustionError(guard: ReturnType<typeof getThoughtLoopGuard>): Error {
  return new Error(thoughtLoopExhaustion(guard));
}

/**
 * Track an agent's CURRENT turn as {@link LiveProgress} — the content pi has
 * streamed but not yet committed to `session.messages` (which happens only at
 * `message_end`, then finalized at `turn_end`; verified against pi-agent-core's
 * `processEvents`). While a response is streaming, `session.messages` holds no
 * trace of it, so a poller reading only messages would miss the whole first
 * turn — this tracker closes that window.
 *
 * Feed every session event to {@link handle}. It mutates ONE shared `live`
 * object in place and calls `emit(live)` with the same reference, so the caller
 * can park it on a record once and read through that reference at any time.
 *
 * - `message_start(assistant)` / `message_end(assistant)` / `turn_end` clear the
 *   streaming text and streamed tool calls — by then the content is committed
 *   to (or absent from) `session.messages`, so live lines must stop carrying it
 *   (prevents duplication with the committed transcript).
 * - `tool_execution_start` / `_end` set/clear the active tool. Those fire AFTER
 *   the assistant message commits, so they only mark which committed call is
 *   executing right now (complementary, not a repeat of the call itself).
 */
export function createLiveProgressTracker(emit: (live: LiveProgress) => void) {
  const live: LiveProgress = {};
  const clearMessage = () => {
    live.currentText = undefined;
    live.recentToolCalls = undefined;
  };
  return {
    live,
    handle(event: AgentSessionEvent): void {
      if (event.type === "message_start" && event.message.role === "assistant") {
        clearMessage();
        emit(live);
      } else if (event.type === "message_update") {
        const e = event.assistantMessageEvent;
        if (e.type === "text_delta") {
          live.currentText = (live.currentText ?? "") + e.delta;
          emit(live);
        } else if (e.type === "toolcall_end") {
          // A tool call fully generated but not yet committed (message_end still
          // ahead) — the only window a first tool call is visible before commit.
          if (!live.recentToolCalls) live.recentToolCalls = [];
          live.recentToolCalls.push({
            name: e.toolCall.name,
            input: describeToolInput(e.toolCall.arguments),
          });
          emit(live);
        }
      } else if (event.type === "tool_execution_start") {
        live.activeToolName = event.toolName;
        live.activeToolInput = describeToolInput(event.args);
        emit(live);
      } else if (event.type === "tool_execution_end") {
        if (live.activeToolName === event.toolName) {
          live.activeToolName = undefined;
          live.activeToolInput = undefined;
        }
        emit(live);
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        clearMessage();
        emit(live);
      } else if (event.type === "turn_end") {
        clearMessage();
        live.activeToolName = undefined;
        live.activeToolInput = undefined;
        emit(live);
      }
    },
  };
}

/**
 * Default stream idle timeout: how long the upstream may stay silent (no
 * session events at all) while a prompt is awaited before the runner gives up
 * on the turn. Overridable per-run via `RunOptions.streamIdleTimeoutMs` and
 * globally via the `subagents-retry.streamIdleTimeoutMs` setting.
 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000;

/**
 * Detects a silently-hung upstream: a provider (e.g. sensenova) that holds the
 * TCP connection open but streams neither chunks nor an error, which would
 * otherwise hang the turn for tens of minutes with no retry.
 *
 * The guard is ARMED only while `session.prompt()` is in flight — that is the
 * "waiting on the upstream" state. Any session event (`message_update` /
 * `text_delta` / `thinking_delta` / `tool_execution_*` / `turn_end` …) proves
 * the upstream is alive and RESETS the timer. While a tool executes
 * (`tool_execution_start` → `tool_execution_end`) the timer is SUSPENDED, so a
 * long bash command or test run never trips it — the model isn't expected to
 * speak during a tool call.
 *
 * On expiry it aborts the session; the runner turns that into a
 * `"response idle timeout after <ms>ms"` failure, which the manager classifies as
 * a retryable stream failure (see RETRYABLE_STREAM_ERRORS) and auto-resends.
 * NOTE: the wording is deliberately "response idle timeout", not "stream idle
 * timeout" — the latter is already claimed by model-fallback-chain.ts's
 * UPSTREAM_UNREACHABLE_PATTERNS (a fallback-classified upstream blip), and we
 * must not hijack that contract for our own client-side silence guard.
 */
export class StreamIdleTimeoutGuard {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private waitingOnPrompt = false;
  private toolDepth = 0;
  private fired = false;
  /** A context compaction is in flight (compaction_start → compaction_end). */
  private compactionWindow = false;

  constructor(
    /** The configured silence window in ms (exposed for the failure message). */
    readonly timeoutMs: number,
    private readonly onTimeout: () => void,
  ) {}

  /** Start (or restart) the idle window because a prompt is now in flight. */
  arm(): void {
    this.clearTimer();
    this.fired = false;
    // Reset the tool depth too: a prior abnormal end (abort / thrown prompt) can
    // drop the matching `tool_execution_end`, leaving toolDepth stuck > 0. This
    // object is reused across the run's prompt loop, so a stale depth would make
    // startTimer's `toolDepth > 0` bail fire-open — the guard would never abort a
    // genuinely silent upstream again. A fresh prompt starts from a clean slate.
    this.toolDepth = 0;
    this.compactionWindow = false;
    this.waitingOnPrompt = true;
    this.startTimer();
  }

  /** The prompt settled — stop watching until the next `arm()`. */
  disarm(): void {
    this.clearTimer();
    this.waitingOnPrompt = false;
  }

  /** Any upstream event: the connection is alive, so restart the window. */
  activity(): void {
    if (!this.waitingOnPrompt) return;
    this.clearTimer();
    this.startTimer();
  }

  /** A tool started executing — suspend the timer for the tool's duration. */
  toolStart(): void {
    this.toolDepth++;
    this.clearTimer();
  }

  /** A tool finished — resume the window (the model may go quiet again). */
  toolEnd(): void {
    if (this.toolDepth > 0) this.toolDepth--;
    if (this.waitingOnPrompt && this.toolDepth === 0) this.startTimer();
  }

  /**
   * A context compaction started — suspend the timer for its duration, exactly
   * like a tool window. Compaction can run long (summarizing a large context)
   * without any streaming event, and the model isn't expected to speak until it
   * settles, so it must never trip the silence guard.
   */
  compactionStart(): void {
    if (this.compactionWindow) return; // nested/repeated start — already suspended
    this.compactionWindow = true;
    this.toolStart();
  }

  /**
   * A context compaction settled — resume the window. Fires on success, abort,
   * or failure alike: any terminal `compaction_end` closes the window, so an
   * aborted compaction can't leave the guard suspended forever.
   */
  compactionEnd(): void {
    if (!this.compactionWindow) return;
    this.compactionWindow = false;
    this.toolEnd();
  }

  /** Whether the guard aborted the current prompt (read after it settles). */
  didFire(): boolean {
    return this.fired;
  }

  /** Tear down for good — the run is over, no more prompts are coming. */
  dispose(): void {
    this.clearTimer();
    this.waitingOnPrompt = false;
  }

  private startTimer(): void {
    if (this.timeoutMs <= 0) return; // 0 disables the guard
    // Clear any already-pending timer first. Without this, a caller that starts
    // a new window while one is live (toolEnd resuming after a tool, or a burst
    // of activity()) would overwrite `this.timer` and leak the old handle — the
    // orphaned timer still fires, aborting a healthy streaming turn.
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // A tool running means the model legitimately isn't streaming; don't
      // fire into a tool window.
      if (!this.waitingOnPrompt || this.toolDepth > 0) return;
      this.fired = true;
      this.onTimeout();
    }, this.timeoutMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => session.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

export async function runAgent(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  const config = getConfig(type);
  const agentConfig = getAgentConfig(type);

  // Resolve working directory: worktree override > parent cwd
  const effectiveCwd = options.cwd ?? ctx.cwd;
  // Filesystem work happens in effectiveCwd; config discovery in configCwd.
  // They differ only for SpawnOptions.cwd spawns (config stays with the parent).
  const configCwd = options.configCwd ?? effectiveCwd;

  const env = await detectEnv(options.pi, effectiveCwd);

  // Get parent system prompt for append-mode agents
  const parentSystemPrompt = ctx.getSystemPrompt();

  // Build prompt extras (memory, skill preloading)
  const extras: PromptExtras = {};
  if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
  if (options.workflow && !options.structuredOutput) extras.workflowChild = true;

  // Magic Context project memory. Read fresh on every spawn so a memory a
  // sibling subagent pinned minutes ago is already in this agent's prompt —
  // a `replace`-mode custom agent has no other route to it, since it never
  // receives the parent system prompt.
  extras.projectMemoryBlock = buildProjectMemoryBlock(configCwd);

  // Whether this session gets the `ask_user` tool. Top-level children only
  // (depth 1, the main session's own agent): a grandchild is bound by its own
  // contract to return its result to its parent AGENT, and that parent is
  // mid-turn — it cannot answer a question, so the run would park forever.
  // The same flag gates the prompt instruction below, so an agent is never told
  // to use a tool it does not have (isolated runs and grandchildren included).
  const askUserAvailable = options.nestedRuntime !== undefined
    && !options.isolated
    && options.nestedRuntime.depth <= 1;
  if (askUserAvailable) extras.askUserTool = true;

  // Resolve extensions/skills: isolated overrides to false
  const extensions = options.isolated ? false : config.extensions;
  // Nulling excludes under isolated also suppresses the orphaned-exclude warning —
  // isolation is an intentional override, not a misconfiguration.
  const excludeExtensions = options.isolated ? undefined : config.excludeExtensions;
  const skills = options.isolated ? false : config.skills;

  // Skill preloading: when skills is string[], preload their content into prompt
  if (Array.isArray(skills)) {
    const loaded = preloadSkills(skills, configCwd);
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  let toolNames = getToolNamesForType(type);

  // Persistent memory: detect write capability and branch accordingly.
  // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
  if (agentConfig?.memory) {
    const existingNames = new Set(toolNames);
    const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
    const effectivelyHas = (name: string) => existingNames.has(name) && !denied?.has(name);
    const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");

    if (hasWriteTools) {
      // Read-write memory: add any missing memory tool names (read/write/edit)
      const extraNames = getMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    } else {
      // Read-only memory: only add read tool name, use read-only prompt
      const extraNames = getReadOnlyMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    }
  }

  // Build system prompt from agent config
  let systemPrompt: string;
  if (agentConfig) {
    systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt, extras);
  } else {
    // Unknown type fallback: spread the canonical general-purpose config (defensive —
    // unreachable in practice since index.ts resolves unknown types before calling runAgent).
    const fallback = DEFAULT_AGENTS.get("general-purpose");
    if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
    systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, parentSystemPrompt, extras);
  }

  // When skills is string[], we've already preloaded them into the prompt.
  // Still pass noSkills: true since we don't need the skill loader to load them again.
  const noSkills = skills === false || Array.isArray(skills);

  const agentDir = getAgentDir();

  // Extension loading:
  // - true  → all default-discovered extensions
  // - false → none (noExtensions)
  // - string[] → loader-level allowlist. Bare names keep the matching
  //   default-discovered extension; path entries load that extension fresh;
  //   "*" keeps all default-discovered extensions. Excluded extensions never
  //   bind handlers or register tools (their factory still runs once).
  //
  // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
  // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
  // would defeat prompt_mode: replace and isolated: true. Parent context, if
  // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
  // is embedded in systemPromptOverride) or inherit_context (conversation).
  // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
  // the LLM. They do NOT control loading — `extensions:` is the sole authority for
  // which extensions load. `ext:foo` against an extension that `extensions:` excluded
  // is an orphan and warns after reload. `isolated` means no extension tools at all.
  const { extNames, narrowing } = parseExtSelectors(
    options.isolated ? [] : (agentConfig?.extSelectors ?? []),
  );
  const noExtensions = extensions === false;

  const extensionsSpec = Array.isArray(extensions)
    ? parseExtensionsSpec(extensions, configCwd)
    : undefined;
  const keepNames = extensionsSpec?.names ?? new Set<string>();
  // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
  // Plain canonical names only (case-insensitive). Note: excluded extensions'
  // factories still run once during reload() (see comment above) — exclusion
  // suppresses handler binding and tool registration; it is not a sandbox.
  const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const hasExcludes = excludeNames.size > 0;
  // The override filters loaded extensions down to `keepNames` minus `excludeNames`.
  // It's only needed when we're neither loading everything without excludes
  // (`extensions: true` or a `"*"` wildcard) nor nothing (`noExtensions`).
  const loadAll = extensions === true || extensionsSpec?.wildcard === true;
  const additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;
  // Pre-filter discovered set, captured by the override — the exclude-typo warning
  // must compare against this, not the surviving set (absence from survivors is
  // an exclude *succeeding*).
  let discoveredNames: Set<string> | undefined;
  const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
    noExtensions || (loadAll && !hasExcludes)
      ? undefined
      : (base) => {
          discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
          return {
            ...base,
            extensions: base.extensions.filter((e) => {
              const canons = extensionCanonicalNames(e.path);
              if (canons.some((n) => excludeNames.has(n))) return false; // exclude wins
              return loadAll || canons.some((n) => keepNames.has(n));
            }),
          };
        };

  // Built-in extensions are only loaded by pi's CLI entry point. Child sessions are
  // SDK-created, so builtins must be supplied explicitly: codemode runs scripts,
  // tool-search pulls deferred tools out of the shelf, and mcp registers the
  // servers from mcp.json. Each registers inactive and only activates when an
  // agent declares the name in its `tools:` list.
  // Guarded for older pi versions and for vitest module mocks that throw on
  // unknown-export access.
  const makeBuiltinFactory = (thunk: () => unknown): InlineExtension | undefined => {
    // NOTE: the thunk body (piSdk property access + factory call) runs inside
    // this try/catch because vitest module mocks may throw on unknown-export
    // access, and older pi versions may lack the export entirely.
    try {
      const factory = thunk();
      // InlineExtension is a function (ExtensionFactory) or a { name, factory } object.
      return typeof factory === "function" || (typeof factory === "object" && factory !== null)
        ? (factory as InlineExtension)
        : undefined;
    } catch {
      return undefined;
    }
  };
  // CLI's builtInExtensions order: codemode → tool-search → mcp.
  const builtinFactories: InlineExtension[] = [
    makeBuiltinFactory(() => piSdk.createCodemodeExtension()),
    makeBuiltinFactory(() =>
      (piSdk as { createToolSearchExtension?: () => InlineExtension }).createToolSearchExtension?.(),
    ),
    makeBuiltinFactory(() => (piSdk as { createMcpExtension?: () => InlineExtension }).createMcpExtension?.()),
  ].filter((f): f is InlineExtension => f !== undefined);

  const loader = new DefaultResourceLoader({
    cwd: configCwd,
    agentDir,
    noExtensions,
    additionalExtensionPaths,
    extensionsOverride,
    ...(builtinFactories.length > 0 && !noExtensions ? { extensionFactories: builtinFactories } : {}),
    noSkills,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await runInChildSessionContext(() => loader.reload());

  // Plain entries in `tools:` are expected to be built-in names (extension tools
  // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
  // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
  // into the allowlist, then dropped it at registration with no signal back.
  if (agentConfig?.builtinToolNames?.length) {
    const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
    for (const name of agentConfig.builtinToolNames) {
      if (!knownBuiltins.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
        });
      }
    }
  }

  // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
  // than aborts. Two distinct misconfigurations to catch:
  //   - `extensions: [foo]` but no extension named foo was discovered (typo or
  //     path that failed to load — path entries fold their canonical name into
  //     `keepNames`, so this covers them too).
  //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
  //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
  //     loading is `extensions:`-authoritative.
  // An exclude_extensions: alongside extensions: false is contradictory — nothing
  // loads, so there is nothing to exclude.
  if (hasExcludes && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    });
  }
  // Exclude typo check: compares against the PRE-filter discovered set (an excluded
  // name absent from the surviving set is the exclude working as intended). Also
  // flags path-like and "*" entries — excludes are plain names only.
  if (hasExcludes && discoveredNames) {
    for (const name of excludeNames) {
      if (!discoveredNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
        });
      }
    }
  }
  if (keepNames.size > 0 || extNames.size > 0) {
    const survivingNames = new Set(
      loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)),
    );
    for (const name of keepNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: excludeNames.has(name)
            ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
        });
      }
    }
    for (const name of extNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
        });
      }
    }
  }

  // Resolve model: explicit option > config.model > parent model.
  // カンマ連鎖の指定時は先頭のみここで解決する。フォールバック先は生文字列の
  // ままプロンプトループへ渡し、切替時点で解決する（遅延解決：フォールバック先の
  // 認証有無はその時点で変わり得るため）。
  const configChain = options.model === undefined ? parseModelChain(agentConfig?.model ?? "") : [];
  const model = options.model ?? resolveDefaultModel(
    ctx.model, ctx.modelRegistry, agentConfig?.model,
  );
  // フロントマター／設定でモデルが指定されていたのに解決できなかった場合、
  // 親モデルで黙って走らせず明示的に失敗させる（Explore 等の意図を守る）。
  if (model === undefined && (configChain.length > 0 || agentConfig?.model !== undefined)) {
    throw new Error(
      `Agent "${type}" specifies model "${agentConfig?.model}" but it could not be resolved ` +
      `against the model registry. Refusing to start on the parent model.`,
    );
  }
  const pendingFallbacks: string[] = [...(options.modelFallbacks ?? []), ...configChain.slice(1)];
  // フォールバック発動のたびに1行ずつ残す透過性メモ（モデル X→Y の切替記録）。
  const modelSwitchNotes: string[] = [];

  // Resolve thinking level: explicit option > agent config > undefined (inherit)
  const thinkingLevel = options.thinkingLevel ?? agentConfig?.thinking;

  const disallowedSet = agentConfig?.disallowedTools
    ? new Set(agentConfig.disallowedTools)
    : undefined;

  // Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
  // set `allowed_subagents` and a nestedRuntime was provided — and never when
  // isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
  // scoping below re-admits them explicitly (registry deny + active-set narrow).
  const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  // At (or past) the cap this agent can never spawn, so it can never own a child
  // to fetch from or steer either — inject nothing rather than three tools whose
  // every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
  // "nesting off" instead of "nesting always fails".
  const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth
    ? options.nestedRuntime
    : undefined;
  const nestedTools = agentConfig?.allowedSubagents && nestedRuntime && !options.isolated
    ? createNestedSubagentTools({
        manager: nestedRuntime.manager,
        pi: options.pi,
        parentAgentId: nestedRuntime.parentAgentId,
        depth: nestedRuntime.depth,
        maxSubagentDepth: effectiveMaxDepth,
        allowedSubagents: agentConfig.allowedSubagents,
        configCwd,
      })
    : [];
  const nestedToolNames = new Set(nestedTools.map(tool => tool.name));

  // Subagent-private todos (subagent_todo). Every non-isolated nested session
  // gets one — no `allowed_subagents` opt-in needed and no depth gate: the
  // depth cap governs delegation, not self-tracking, and progress management
  // is useful precisely to agents that spawn nothing. Never for the main
  // session (`options.nestedRuntime` is undefined there), never when isolated.
  const todoTools = options.nestedRuntime && !options.isolated
    ? [createNestedTodoTool({
        manager: options.nestedRuntime.manager,
        parentAgentId: options.nestedRuntime.parentAgentId,
      })]
    : [];
  const todoToolNames = new Set(todoTools.map(tool => tool.name));

  // Parent-session questions (ask_user). Same opt-out as the todo tool
  // (`disallowed_tools`), but with a depth gate — see `askUserAvailable` above:
  // only a top-level child may ask the parent session. The question goes to the
  // parent as a steer notification, and the runner's loop parks the agent in
  // the waiting state until an answer arrives (via steer_subagent) — see the
  // ask-user gate in the prompt loop below.
  const askUserRuntime = askUserAvailable ? options.nestedRuntime : undefined;
  const askUserTools = askUserRuntime
    ? [createAskUserTool({
        manager: askUserRuntime.manager,
        parentAgentId: askUserRuntime.parentAgentId,
        onQuestion: (question) => {
          // Notify the parent session (main agent / user) in real time.
          // options.pi is the root session's ExtensionAPI, so the message lands
          // in the main session no matter how deep this agent is nested.
          const record = askUserRuntime.manager.getRecord?.(askUserRuntime.parentAgentId);
          const agentLabel = record?.handle ?? record?.alias ?? record?.type ?? askUserRuntime.parentAgentId;
          const agentId = record?.id ?? askUserRuntime.parentAgentId;
          // Carry `details.id` so the `context` hook can name the agent as the
          // `agent_id` of the synthetic `get_subagent_result` call it folds this
          // notification into, instead of hashing the body into an `anon-…` id.
          options.pi.sendMessage<NotificationDetails>({
            customType: "subagent-notification",
            content:
              `[質問 / Confirmation Required]\n` +
              `サブエージェント ${agentLabel} から確認・質問が届きました：\n\n${question}\n\n` +
              `回答を送るには steer_subagent ツールを使用してください：\n` +
              `steer_subagent(agent_id: "${agentId}", message: "回答内容")`,
            display: true,
            details: {
              id: agentId,
              description: agentLabel,
              status: "waiting for answer",
              toolUses: 0,
              turnCount: 0,
              totalTokens: 0,
              durationMs: 0,
              resultPreview: question,
            },
          }, { deliverAs: "steer", triggerTurn: true });
        },
      })]
    : [];
  const askUserToolNames = new Set(askUserTools.map(tool => tool.name));

  // The `agent({ schema })` contract: this child reports its answer by calling
  // StructuredOutput, and `structuredJson` below is what the caller reads. The
  // schema was already compiled by whoever asked for it, so a bad one failed
  // before any of this ran.
  const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
  const structuredTools = options.structuredOutput && structuredCapture
    ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
    : [];
  const structuredToolNames = new Set(structuredTools.map(tool => tool.name));
  // Re-admitted together at every gate below. Kept as one set so a new injected
  // tool cannot be added to some of the gates and forgotten at the rest.
  //
  // `disallowed_tools` is applied HERE rather than at the gates, because the kinds
  // answer to it differently: a nested delegation tool or the todo tool is an
  // opt-in the agent's own frontmatter can take back, while StructuredOutput
  // exists only because this call asked for a schema — removing it would make
  // the request unsatisfiable by construction rather than merely restricted.
  const readmitToolNames = new Set([
    ...[...nestedToolNames].filter(name => !disallowedSet?.has(name)),
    ...[...todoToolNames].filter(name => !disallowedSet?.has(name)),
    ...[...askUserToolNames].filter(name => !disallowedSet?.has(name)),
    ...structuredToolNames,
  ]);

  // ─── Tool scoping ───────────────────────────────────────────────────────
  //
  // Some extensions register their tools ASYNCHRONOUSLY, long after the
  // `loader.reload()` above: pi-mcp calls registerTool from `session_start`
  // (once its MCP servers connect), context-mode from `before_agent_start`.
  // That is deliberate on their part — eagerly spawning an MCP bridge during
  // extension discovery orphans child processes on pi's non-agent code paths
  // (--help, config, trust probing).
  //
  // So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
  // tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
  // the active set, and is frozen at construction — a name absent from the
  // snapshot is dropped forever, even once the tool actually registers (#125).
  //
  // Whenever extensions are in play we therefore:
  //   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
  //     they register;
  //   - express the name-stable, permanent part of the scope (our own
  //     orchestration tools, built-ins the agent didn't ask for, and
  //     `disallowedTools`) as `excludeTools`, which pi re-applies on every
  //     registry refresh;
  //   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
  //     predicate installed after bind — the active set is what the LLM sees,
  //     so a registry tool that is never activated is invisible and uncallable.
  //
  // `noExtensions`/`isolated` keeps the historical static allowlist: nothing
  // async can appear there, and a hard registry gate is the correct boundary.
  const builtinToolNameSet = new Set(toolNames);

  let sessionTools: string[] | undefined;
  let sessionExcludeTools: string[] | undefined;
  if (noExtensions) {
    // Strict allowlist: built-ins the agent asked for, plus any opt-in nested
    // tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
    sessionTools = [
      ...toolNames.filter(
        (t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t),
      ),
      ...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
      // The private todo tool rides the same opt-out as the nested tools.
      ...[...todoToolNames].filter((t) => !disallowedSet?.has(t)),
      // The question tool rides the same opt-out as the todo tool.
      ...[...askUserToolNames].filter((t) => !disallowedSet?.has(t)),
      // Not filtered through `disallowedSet`, unlike the nested tools above:
      // the caller asked for a schema, and removing the only tool that can
      // satisfy it would make the request unsatisfiable by construction rather
      // than merely restricted.
      ...structuredToolNames,
    ];
  } else {
    // Deny the orchestration tools EXCEPT the nested ones this agent opted into —
    // those are injected as customTools and must survive the registry gate.
    const denyTools = new Set<string>(
      EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)),
    );
    // Keep only the built-ins the agent asked for — deny the rest.
    for (const name of BUILTIN_TOOL_NAMES) {
      if (!builtinToolNameSet.has(name)) denyTools.add(name);
    }
    if (disallowedSet) {
      // disallowed_tools wins even over an opt-in nested tool of the same name.
      // Not over StructuredOutput, though — see the allowlist branch above.
      for (const name of disallowedSet) {
        if (!structuredToolNames.has(name)) denyTools.add(name);
      }
    }
    sessionExcludeTools = [...denyTools];
  }

  const settingsManager = SettingsManager.create(configCwd, agentDir);
  const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
  const defaultSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
  // Frontmatter wins when it says anything; otherwise the project default,
  // which `rememberAgents` supplies for top-level agents only. Same precedence
  // as `outputTranscript`.
  const persistSession = agentConfig?.persistSession ?? (options.nested ? false : rememberAgents);
  const sessionManager = options.resumeSessionFile
    // Reopening an existing conversation: the file already carries its own
    // header (cwd, parent) and history, so none of the create-time options
    // apply. `sessionDir` still matters for a later /new or /branch off it.
    ? SessionManager.open(options.resumeSessionFile, configuredSessionDir ?? defaultSessionDir)
    : persistSession
      ? SessionManager.create(effectiveCwd, configuredSessionDir ?? defaultSessionDir, {
          // Optional metadata — it only nests the subagent under its spawner in
          // `/resume`. Until `rememberAgents` this ran solely for the rare
          // `persist_session: true` agent; now it runs for every spawn, so a
          // context without a session manager (a bare programmatic ctx) must
          // still persist rather than take the whole spawn down.
          parentSession: ctx.sessionManager?.getSessionFile?.(),
        })
      : SessionManager.inMemory(effectiveCwd);

  // Pi 0.80.8 replaced createAgentSession's modelRegistry option with
  // modelRuntime, but ExtensionContext still exposes only the registry facade.
  // Pass both so the full supported Pi range retains the parent's providers.
  const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
  const sessionOpts: Parameters<typeof createAgentSession>[0] & {
    modelRegistry: ExtensionContext["modelRegistry"];
    modelRuntime?: unknown;
  } = {
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager,
    modelRegistry: ctx.modelRegistry,
    // `as never` is what keeps this assignable across the supported Pi range:
    // pre-0.80.8 the field exists only via the `modelRuntime?: unknown` shim
    // above, while newer Pi types it as `ModelRuntime` — a shape an opaque
    // `unknown` read off the private facade field can never satisfy.
    ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime as never }),
    model,
    tools: sessionTools,
    customTools: [...nestedTools, ...todoTools, ...askUserTools, ...structuredTools],
    resourceLoader: loader,
  };
  if (sessionExcludeTools) {
    sessionOpts.excludeTools = sessionExcludeTools;
  }
  if (thinkingLevel) {
    sessionOpts.thinkingLevel = thinkingLevel;
  }

  const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));

  const baseSessionName = agentConfig?.name ?? type;
  // The identity a resume needs once the record is gone: type first (it is what
  // the reader recognizes), then the names someone could type, then the short id
  // from a completion notification. `findSessionOnDisk` matches any `#` token.
  //
  // A resume APPENDS to the existing name instead of replacing it. Every resume
  // stamps a fresh short id, and a replacement would erase the ids the earlier
  // runs were announced under — after which `get_subagent_result <first-id>`
  // had nothing left on disk to match, even though the conversation was right
  // there. Keeping the chain makes every historical token addressable forever
  // (`code-reviewer#reviewer-tab#f2907f56#c0ac6ca2`).
  const nameTokens = existingNameTokens(session.sessionName);
  const push = (token: string | undefined) => {
    if (token && !nameTokens.includes(token)) nameTokens.push(token);
  };
  // 既存名の先頭は旧い type 名であり得るので、現在の type を先頭に戻す。
  if (nameTokens.length === 0 || nameTokens[0] !== baseSessionName) {
    nameTokens.unshift(baseSessionName);
  }
  push(options.handle);
  push(options.alias);
  push(options.agentId?.slice(0, 8));
  session.setSessionName(nameTokens.join("#"));

  // Bind extensions so that session_start fires and extensions can initialize
  // (e.g. loading credentials, setting up state). Tool gating already happened
  // at session construction via the `tools:` allowlist above — no separate
  // post-bind filter is needed. All ExtensionBindings fields are optional.
  await session.bindExtensions({
    onError: (err) => {
      options.onToolActivity?.({
        type: "end",
        toolName: `extension-error:${err.extensionPath}`,
      });
    },
  });

  // With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
  // the ACTIVE set still needs managing: pi activates only its four default
  // built-ins at turn 1, and `ext:` narrowing has no registry-level expression
  // (we can't deny the name of a tool that hasn't registered yet). Both are
  // handled below by re-deriving scope from the loader's live extension maps —
  // `registerTool` writes into those same maps, so late arrivals are judged too.
  if (!noExtensions) {
    installExtensionToolScope(session, {
      loader,
      toolNames,
      disallowedSet,
      extNames,
      narrowing,
      readmitToolNames,
    });
  }
  // ループ検知: installExtensionToolScope の外側に置き、その beforeToolCall（inScope
  // チェック）に先に委譲する。prior が block した呼び出しは数えない（スコープ外
  // 拒否をループと誤認しないため）。`extensions: false` でも効くようこの位置に置く。
  // git 変更・破壊操作ガード: サブエージェントの bash / powershell から `git commit`,
  // `git reset --hard`, `git checkout .` 等を実行させない（読み取りのみ許可）。
  // installLoopGuard より先に置く = このガードがループ検知の prior になる。ループ検知は
  // 「prior がブロックした呼び出しは数えない」ので、git ブロックの連続がループ誤検知
  // （=強制終了）に化けない。親セッションは runAgent を通らないので影響しない。
  installGitGuard(session, isGitProtectionEnabled());
  // 呼び出し側が allowGit: true を明示した時だけ、次の 1 回の git 書き込みを許可する。
  // 既定 false なので従来の挙動（読み取りのみ許可）は一切変わらない。
  grantGitAllowance(session, options.allowGitOnce);
  installLoopGuard(session, isLoopDetectionEnabled());
  // 思考ループ検知: `thinking_delta` が同じフレーズを 4 回反復したら abort して
  // "KISS…進めなさい" を再送する。loop-guard（ツール呼び出し用）と責務を分離した
  // 別ガード。無効時（loopDetectionEnabled: false）は null になり、以降の observe は何もしない。
  const thoughtLoopGuard = getThoughtLoopGuard(session, isLoopDetectionEnabled());

  options.onSessionCreated?.(session);

  // Track turns for graceful max_turns enforcement
  let turnCount = 0;
  // フォールバック判定用：tool が1回でも実行されたか（2ターン目以降＝作業ありの目安）。
  let toolUsed = false;
  const maxTurns = resolveEffectiveMaxTurns(type, options.maxTurns);
  let softLimitReached = false;
  let aborted = false;

  let currentMessageText = "";
  // Running total of this message's thinking, for onThinkingDelta. Reset with
  // the text on message_start so each assistant message's reasoning starts clean.
  let currentThinkingText = "";
  // Uncommitted current-turn progress (turn-1 streaming window), parked on the
  // caller's record via onLiveProgress so pollers see it before message_end.
  const liveTracker = options.onLiveProgress
    ? createLiveProgressTracker(options.onLiveProgress)
    : undefined;
  // Stream idle timeout: aborts a silently-hung upstream (see the class doc).
  // Armed around each `session.prompt()`; fed every session event below.
  const idleGuard = new StreamIdleTimeoutGuard(
    options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    () => session.abort(),
  );
  const unsubTurns = session.subscribe((event: AgentSessionEvent) => {
    liveTracker?.handle(event);
    // Any event proves the upstream is alive; tool windows suspend the timer.
    idleGuard.activity();
    if (event.type === "tool_execution_start") idleGuard.toolStart();
    if (event.type === "tool_execution_end") idleGuard.toolEnd();
    // コンパクション中は模型が沈黙してよい（ツール窓と同じ扱い）。成功・中断・
    // 失敗いずれの compaction_end でも窓を閉じる（放置するとガードが沈黙する）。
    if (event.type === "compaction_start") idleGuard.compactionStart();
    if (event.type === "compaction_end") idleGuard.compactionEnd();
    if (event.type === "turn_end") {
      turnCount++;
      options.onTurnEnd?.(turnCount);
      if (maxTurns != null) {
        if (!softLimitReached && turnCount >= maxTurns) {
          softLimitReached = true;
          session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
        } else if (softLimitReached && turnCount >= maxTurns + graceTurns) {
          aborted = true;
          session.abort();
        }
      }
    }
    if (event.type === "message_start" && event.message.role === "assistant") {
      currentMessageText = "";
      currentThinkingText = "";
      // 新しい assistant メッセージが始まった＝思考バッファも白紙に戻す。
      // キック再送で始まったターンがここで scan を re-arm する。role を絞るのは、
      // toolResult 等でも message_start が飛んできて buffer を誤って消すのを防ぐ
      // （途中でツール結果が割り込んでも思考の反復は取り続けたい）。
      thoughtLoopGuard?.resetTurn();
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta") {
      currentThinkingText += event.assistantMessageEvent.delta;
      options.onThinkingDelta?.(event.assistantMessageEvent.delta, currentThinkingText);
      // 同じフレーズの 4 回反復を検知したら abort（fire-and-forget）。
      // observe が内部で latch するので後続 delta で再発火しない。実際の再送は
      // 下の consumeFired() で abort が throw するか resolve するか確定してから決める。
      if (thoughtLoopGuard?.observe(event.assistantMessageEvent.delta) !== undefined) {
        // .catch で reject 漏洩を防ぐ（abort が非同期で失敗しても unhandled にしない）。
        void session.abort().catch(() => {});
      }
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentMessageText += event.assistantMessageEvent.delta;
      options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
    }
    if (event.type === "tool_execution_start") {
      toolUsed = true;
      options.onToolActivity?.({ type: "start", toolName: event.toolName });
    }
    if (event.type === "tool_execution_end") {
      options.onToolActivity?.({ type: "end", toolName: event.toolName });
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const u = (event.message as any).usage;
      if (u) options.onAssistantUsage?.({
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cost: u.cost?.total ?? 0,
      });
    }
    if (event.type === "compaction_end" && !event.aborted && event.result) {
      options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
    }
  });

  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);

  // Build the effective prompt: optionally prepend parent context
  let effectivePrompt = prompt;
  if (options.inheritContext) {
    const parentContext = buildParentContext(ctx);
    if (parentContext) {
      effectivePrompt = parentContext + prompt;
    }
  }

  // Boundary for the history fallback: only assistant text produced from here
  // on counts as this run's output (a fresh session, so usually 0).
  const startLen = session.messages.length;
  let structuredRetried = false;
  // 最後にプロンプトが throw した時の原本。解決済み failure（文字列）と違い、
  // throw は呼び出し元（manager の .catch 経路＝stream リトライ判定）に
  // そのまま届けるのが従来動作のため、フォールバック枯渇時も throw で返す。
  let lastThrown: unknown;
  // 直近の試行の失敗文言（成功時は undefined）。ループの継続・切替判断に使う。
  let failure: string | undefined;
  let promptToSend = effectivePrompt;
  // 同一モデルでの継続を試したか（モデルごとに1回まで — 無限再送の防止）。
  let sameModelContinued = false;
  // サーバー要求 retry-delay（30分以内）の自前リトライ回数（上限超過でフォールバックへ）。
  // モデル切替成功時にリセットする。
  let ownRetryCount = 0;
  // FreeTierError（無料枠IP制限）の同一モデル VPN 回転待ちリトライ回数。
  // モデル切替成功時にリセットする（ownRetryCount と同様、モデルごとに3回）。
  let freeTierRetryCount = 0;
  // nested セッションの ToDo/ask_user 保持キー（handle ?? id）。ask_user の
  // 待機状態も同じキーで引くため、ループの外で一度だけ解決する。
  const nestedRecordForKey = options.nestedRuntime
    ? options.nestedRuntime.manager.getRecord?.(options.nestedRuntime.parentAgentId)
    : undefined;
  const nestedTodoKey = options.nestedRuntime
    ? nestedRecordForKey
      ? resolveNestedTodoKey(nestedRecordForKey)
      : options.nestedRuntime.parentAgentId
    : undefined;
  // ループ強制終了（loop-guard が abort した）場合の親向け報告文。プロンプトループ
  // を抜けた後に result の responseText/failure に載せて親へ返す。
  let loopTerminationReport: string | undefined;
  try {
    for (;;) {
      try {
        // Arm the stream idle guard for the duration of this prompt: if the
        // upstream goes silent (no events at all) it aborts the session, and
        // the `idleGuard.didFire()` check below surfaces a retryable failure.
        idleGuard.arm();
        try {
          await session.prompt(promptToSend);
        } finally {
          idleGuard.disarm();
        }
        failure = finalTurnError(session, startLen);
        lastThrown = undefined;
        // 思考ループ検知（abort が resolve した経路）：catch 側と同様、ここでも一度だけ
        // 叩く。どちらの経路で abort が着地しても、思考ループなら再送か打ち切りに回る。
        // ここで発火していたら finalTurnError の結果は破棄する（ループで終わったターン
        // のエラー文言を「失敗」として扱わない）。
        const thoughtResolved = thoughtLoopGuard?.consumeFired() ?? "none";
        if (thoughtResolved === "resend") {
          // 中断後の再送はしない（ユーザーが止めたのに KICK を送っては暴走）。
          if (aborted || options.signal?.aborted === true) break;
          failure = undefined;
          promptToSend = THOUGHT_LOOP_KICK_PROMPT;
          continue;
        }
        if (thoughtResolved === "exhausted") {
          failure = thoughtLoopExhaustion(thoughtLoopGuard);
          lastThrown = undefined;
          break;
        }
      } catch (err) {
        // ツールループ強制終了を先にチェックする：loop-guard が abort した直後に
        // 思考ループガードも latch していた場合、強制終了済みセッションへ KICK を
        // 送っては暴走する。terminate 報告が最優先。
        const termInfoFirst = consumeLoopTermination(session);
        if (termInfoFirst !== undefined) {
          loopTerminationReport = buildLoopTerminationReport(session, type, termInfoFirst, nestedTodoKey !== undefined ? peekNestedTodos(nestedTodoKey) : []);
          failure = loopTerminationReport;
          lastThrown = undefined;
          break;
        }
        // 思考ループ検知：guard が abort した場合は投げず、再送か打ち切りへ回す。
        // consumeFired() は one-shot なので catch 内（この位置）だけで一度だけ叩く。
        // idleGuard.didFire() よりも優先される（思考ループで abort した直後は
        // didFire() は false のはずだが、念のため優先）。
        const thought = thoughtLoopGuard?.consumeFired() ?? "none";
        if (thought === "resend") {
          // 中断後の再送はしない。
          if (aborted || options.signal?.aborted === true) break;
          promptToSend = THOUGHT_LOOP_KICK_PROMPT;
          continue;
        }
        if (thought === "exhausted") {
          // 上限到達：これ以上の再送は暴走。明示エラーとして打ち切り、lastThrown を
          // undefined にして上流の通信断リトライに誤って渡さない。
          failure = thoughtLoopExhaustion(thoughtLoopGuard);
          lastThrown = undefined;
          break;
        }
        // ループ強制終了: loop-guard が abort した場合は投げず、報告文を failure に
        // 載せてループを抜ける（再送・フォールバックには絶対に回さない）。上で既に
        // チェック済みだが、abort が着地する順序で届く可能性を拾うため再度取る。
        const termInfo = consumeLoopTermination(session);
        if (termInfo !== undefined) {
          loopTerminationReport = buildLoopTerminationReport(session, type, termInfo, nestedTodoKey !== undefined ? peekNestedTodos(nestedTodoKey) : []);
          failure = loopTerminationReport;
          lastThrown = undefined;
          break;
        }
        // throw されたエラーが使用制限でも retry-delay でもなければ従来通り
        // そのまま上へ（manager の .catch が stream リトライ可否を判定する）。
        // 即 rethrow の意味は変えない — retry-delay 付きだけ failure として
        // ループ下の秒数分岐へ回す。
        // 使用制限（429 系）・上流到達不能（502 系）・無料枠IP制限（FreeTierError）は
        // throw せず failure として下のフォールバック分岐へ回す。429/502 は同じモデルで
        // 粘っても回復見込みが薄いが、FreeTierError は VPN 回転待ちの同一モデル再送
        // （下の FREE_TIER 分岐）を先に消費してからフォールバックへ降りるため、
        // ここでの throw はフォールバック連鎖をすり抜けることになる。
        const message = err instanceof Error ? err.message : String(err);
        // 自前のストリーム無通信アイドルタイムアウト（idleGuard）が abort した
        // 場合は、この "aborted" を握りつぶして下の didFire() 分岐で retryable な
        // "response idle timeout" 失敗へ差し替える。ここで即 rethrow すると差し替え
        // に到達できず、無言でハングした上流をリトライできなくなる。
        if (!idleGuard.didFire()
          && parseRetryDelaySeconds(message) === undefined
          && !isUsageLimitError(message)
          && !isUpstreamUnreachableError(message)
          && !isFreeTierError(message)) throw err;
        failure = message;
        lastThrown = err;
      }
      // A silently-hung upstream: the idle guard aborted the session. Surface
      // it as a retryable stream failure (RETRYABLE_STREAM_ERRORS) so the
      // manager's retryStreamFailure auto-resends, instead of hanging forever
      // with no error and no retry. Checked before the abort gate below — the
      // guard's abort is ours, not the user's, so it must still retry.
      // lastThrown に Error を積むのが重要: runAgent は `failure && lastThrown`
      // が揃ったときだけ throw して manager の .catch 経路へ渡す。lastThrown を
      // undefined のままにすると result.failure に乗って resolve し、stream
      // リトライ（throw 経由）が発火しなくなる。
      // MED: only override a real failure. If the turn already produced a
      // failure (or succeeded), don't clobber it with an idle-timeout label.
      if (idleGuard.didFire() && failure !== undefined) {
        failure = `response idle timeout after ${idleGuard.timeoutMs}ms`;
        lastThrown = new Error(failure);
      }

      // ask_user 質問待機ゲート（structured 再送より前に置く）。
      // 子が親へ質問中のときは結果を確定させず、回答を待つ。
      // 回答は steer_subagent 経由で待機 Promise に届き、
      // そのまま次ターンのプロンプトとして再開する。
      if (
        failure === undefined &&
        nestedTodoKey !== undefined &&
        !softLimitReached && !aborted &&
        isAskUserWaiting(nestedTodoKey)
      ) {
        let answer: string;
        try {
          answer = await waitForAskUserAnswer(nestedTodoKey, options.signal);
        } catch {
          // 中断（AbortSignal 発火・待機解除）: クリーンに待機を外して抜ける。
          break;
        }
        promptToSend = answer;
        continue;
      }
      // One more prompt when a schema was asked for and nothing usable came back
      // — the model answered in prose, or only ever called the tool invalidly.
      // Inside this `try`, so the turn tracking, the text collector and above all
      // the abort forwarding are still live: torn down first, a retry would be
      // unkillable. この再送ターンも下のフォールバック判定の対象になる。
      if (failure === undefined && !structuredRetried && structuredCapture !== undefined
        && structuredCapture.json === undefined
        && !aborted && options.signal?.aborted !== true) {
        structuredRetried = true;
        promptToSend = structuredRetryPrompt(structuredCapture);
        continue;
      }
      if (failure === undefined) break; // 成功
      // 中断後の切替は行わない（abort 後に別モデルで仕事を始めてはならない）。
      if (aborted || options.signal?.aborted === true) break;
      // retry-delay 分岐は classifyRetryFailure（model-fallback-chain とテストで共有）に一任。
      // 30分以内は専用定数で待って同一モデル再送（フォールバック非消費）、使い切り・30分超はフォールバックへ。
      const retryClass = classifyRetryFailure(failure);
      // 透過性メモと再送プロンプトの原因表示。502 系・無料枠IP制限を「使用制限」と呼ぶのは誤るため分ける。
      const failureCauseLabel = isFreeTierError(failure)
        ? "無料枠IP制限エラー"
        : isUpstreamUnreachableError(failure) ? "上流到達不能エラー" : "使用制限エラー";
      const requestedDelayS = parseRetryDelaySeconds(failure);
      if (retryClass === "own-retry" && ownRetryCount < OWN_RETRY_MAX) {
        ownRetryCount++;
        const waitMs = Math.min(OWN_RETRY_BASE_MS * 2 ** (ownRetryCount - 1), OWN_RETRY_BACKOFF_CAP_MS);
        await sleepAbortable(waitMs, options.signal);
        if (aborted || options.signal?.aborted) break;
        promptToSend = `（サーバーから ${requestedDelayS}s のリトライ待機が要求されましたが、短時間のためフォーク側の設定で待機して同一モデルで再送します。エラー: ${failure}）\n続きを進めてください。`;
        continue;
      }
      // FreeTierError（無料枠IP制限）: プロキシは切替中でも素通しできるため、
      // 待機なしで即時再送する。フォールバック（次モデルへ）より先に、最大3回まで
      // 同一モデルで粘ってから初めて pendingFallbacks へ降りる。
      // 429/502 系と文言が重複する場合は従来の優先順位（usage-limit / upstream）を優先する。
      if (requestedDelayS === undefined && isFreeTierError(failure)
        && !isUsageLimitError(failure) && !isUpstreamUnreachableError(failure)
        && freeTierRetryCount < FREE_TIER_RETRY_MAX) {
        freeTierRetryCount++;
        await sleepAbortable(FREE_TIER_RETRY_WAIT_MS, options.signal);
        if (aborted || options.signal?.aborted) break;
        promptToSend = `（${failureCauseLabel}のため中断しました。直ちに同一モデルで再送します（${freeTierRetryCount}/${FREE_TIER_RETRY_MAX}）。エラー: ${failure}）\n続きを進めてください。`;
        continue;
      }
      // 使用制限扱い：fallback 判定、または短 delay の自前リトライ使い切り。
      const ownExhausted = retryClass === "own-retry" && ownRetryCount >= OWN_RETRY_MAX;
      const usageLike = retryClass === "fallback" || ownExhausted;
      // ターンを1回以上完了 or tool 実行済みなら「作業あり」とみなす。
      // auth枯渇は作業がなく失うものがないため hasPriorWork なしでも同一継続を1回だけ許可する。
      const _hasPriorWork = toolUsed || turnCount >= 1;
      // retry-delay 付きは自前リトライ側で回数管理済みのためここでは扱わない
      // （短は上で再送し、使い切ったら下のフォールバックへ。長はフォールバック直行）。
      // retry-delay 付き auth（実測形 Server requested 21555s ... auth_unavailable）は同一モデル継続を通さずフォールバック直行する。
      const isUpstreamErr = isUpstreamUnreachableError(failure);
      if (requestedDelayS === undefined && retryClass === "fallback" && !sameModelContinued &&
          (isUpstreamErr || isAuthUnavailable(failure))) {
        // 作業ロスト防止：同一セッション・同一モデルでの継続を1回だけ試す。
        // stream リトライには回さない（429 系で同一モデルに粘ると CPA 側の
        // クールダウンを汚染するため、粘着はこの1回に限定する）。
        sameModelContinued = true;
        promptToSend = `（${failureCauseLabel}のため中断しました。エラー: ${failure}）\n続きを進めてください。`;
        continue;
      }
      // 使用制限扱いでない失敗、または連鎖の枯渇は従来の失敗扱いで抜ける。
      if (!usageLike || pendingFallbacks.length === 0) break;
      // フォールバック：次モデルへ。エントリはここで初めて解決する（遅延解決）。
      let switched = false;
      while (pendingFallbacks.length > 0 && !switched) {
        const nextInput = pendingFallbacks.shift()!;
        const resolvedNext = resolveModel(nextInput, ctx.modelRegistry);
        if (typeof resolvedNext === "string") {
          // その時点で解決不能（未認証等）な候補は飛ばして次へ。
          // 全滅した場合はこの解決エラーが最後のエラーとして残る。
          failure = resolvedNext;
          lastThrown = undefined;
          continue;
        }
        const fromId = session.model ? describeModel(session.model).modelId : nextInput;
        try {
          // pi のセッションモデル切替 API（AgentSession.setModel）が存在する
          // ため新規セッション方式ではなくこちらを優先する：同一セッションに
          // 留まるので履歴・tool 結果が失われず、作業ロストが起きない。
          await session.setModel(resolvedNext);
          if (aborted || options.signal?.aborted) break;
        } catch (err) {
          // 切替失敗（そのモデルの認証なし等）は次の候補へ。
          failure = err instanceof Error ? err.message : String(err);
          lastThrown = err;
          continue;
        }
        const toId = describeModel(resolvedNext).modelId;
        modelSwitchNotes.push(`モデルを ${fromId} → ${toId} に切り替えて継続しました（${failureCauseLabel}のため）。`);
        sameModelContinued = false;
        ownRetryCount = 0;
        freeTierRetryCount = 0;
        // 同一プロンプトで継続する（履歴はセッションに残っている）。
        promptToSend = effectivePrompt;
        failure = undefined;
        lastThrown = undefined;
        switched = true;
      }
      if (!switched) break; // 全モデル枯渇：最後のエラーをそのまま返す
    }
  } finally {
    unsubTurns();
    collector.unsubscribe();
    cleanupAbort();
    idleGuard.dispose();
    // 質問待機が残ったまま抜けた経路の掃除（soft limit 到達・中断でゲートを
    // 飛ばした等）。待機 Promise は reject され、エントリも消える。
    if (nestedTodoKey !== undefined && isAskUserWaiting(nestedTodoKey)) {
      clearAskUserWaiting(nestedTodoKey);
    }
  }
  // throw で終わった試行が最後なら従来通り reject する（manager の .catch 経路）。
  // own-retry待機中のabortは failure/lastThrown を残したまま抜けるが成功扱いにせず投げもしない。
  if (failure !== undefined && lastThrown !== undefined && !aborted && options.signal?.aborted !== true) throw lastThrown;

  // ループ強制終了が prompt を throw でなく正常解決（aborted stopReason）で終わらせた
  // 経路: ここで初めて検知する。報告文を組み立て、responseText/failure に載せる。
  if (loopTerminationReport === undefined) {
    const termInfo = consumeLoopTermination(session);
    if (termInfo !== undefined) {
      loopTerminationReport = buildLoopTerminationReport(session, type, termInfo, nestedTodoKey !== undefined ? peekNestedTodos(nestedTodoKey) : []);
      failure = loopTerminationReport;
    }
  }

  const baseText = collector.getText().trim() || getLastAssistantText(session, startLen);
  const transparencyNotes = modelSwitchNotes;
  // ループ強制終了時は報告文をそのまま親への応答本文にする（進捗を伝えるため）。
  const responseText = loopTerminationReport !== undefined
    ? loopTerminationReport
    : transparencyNotes.length > 0
    ? (baseText ? `${baseText}\n\n${transparencyNotes.join("\n")}` : transparencyNotes.join("\n"))
    : baseText;
  // A child asked for structured output that never gave any has failed, however
  // articulate its prose was. Reported through `failure` so it travels the same
  // path as a provider error rather than arriving as a successful empty answer.
  const structuredFailure = structuredCapture !== undefined && structuredCapture.json === undefined
    ? structuredCapture.lastError !== undefined
      ? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
      : "The agent did not report its answer through StructuredOutput."
    : undefined;
  return {
    responseText,
    session,
    aborted,
    steered: softLimitReached,
    startLen,
    // ループ内の failure を優先する：切替時の遅延解決エラー等は最終ターンに
    // 記録されないため、再計算だけでは失われる。成功時は undefined なので
    // 従来通り再計算（＋構造化失敗）が効く。
    failure: failure ?? finalTurnError(session, startLen) ?? structuredFailure,
    ...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
    ...(structuredRetried ? { structuredRetried } : {}),
  };
}

/**
 * Send a new prompt to an existing session (resume).
 */
export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: {
    onToolActivity?: (activity: ToolActivity) => void;
    /** See RunOptions.onThinkingDelta — streaming thinking of this resume's turn. */
    onThinkingDelta?: (delta: string, fullText: string) => void;
    /** See RunOptions.onTextDelta — streaming text of this resume's turn. */
    onTextDelta?: (delta: string, fullText: string) => void;
    onAssistantUsage?: (usage: LifetimeUsage) => void;
    onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
    /** See RunOptions.onLiveProgress — uncommitted progress of this resume's turn. */
    onLiveProgress?: (live: LiveProgress) => void;
    signal?: AbortSignal;
    /**
     * Stream idle timeout (ms): abort a silently-hung upstream during a
     * resumed turn, same as `runAgent`. Tool windows are excluded. `0` disables.
     */
    streamIdleTimeoutMs?: number;
  } = {},
): Promise<{ text: string; failure?: string; startLen: number }> {
  // Boundary for the history fallback: the session already holds prior turns,
  // so only assistant text produced by THIS resume prompt counts as its output
  // — a failed resume must not surface the previous turn's answer (#144).
  const startLen = session.messages.length;
  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);

  // A resumed turn streams and commits exactly like a fresh one (only at
  // message_end), so it needs the same live tracking — otherwise the resumed
  // turn's in-flight text is invisible to a poller until it commits.
  const liveTracker = options.onLiveProgress
    ? createLiveProgressTracker(options.onLiveProgress)
    : undefined;

  // Stream idle timeout guard for the resumed turn (see StreamIdleTimeoutGuard).
  // The subscription below feeds it every session event; tool windows suspend it.
  const idleGuard = new StreamIdleTimeoutGuard(
    options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    () => session.abort(),
  );
  // Running total of the resumed turn's thinking, for onThinkingDelta — same
  // accumulator shape as runAgent, so each assistant message starts clean.
  let currentThinkingText = "";
  // Running total of the resumed turn's visible text, for onTextDelta — lets a
  // tracker flip from the reasoning tail to the answer line mid-message.
  let currentMessageText = "";
  // 思考ループ検知（resume 経路）：runAgent と同じく `thinking_delta` を監視し、
  // 同じフレーズの 4 回反復で abort → "KISS…進めなさい" 再送する。ガードは
  // セッション跨ぎ（WeakMap）で再利用し、再送バジェットを引き继く。pause 前の
  // バッファが残っているため白紙に戻してから始める。
  const thoughtLoopGuard = getThoughtLoopGuard(session, isLoopDetectionEnabled());
  resetThoughtLoopGuard(session);
  let promptToSend = prompt;
  // runAgent と対称：ユーザー abort（signal・stop）後は KICK を再送しない。
  let aborted = false;

  // Subscribe whenever any consumer needs events — including the idle guard,
  // which must see activity to know the upstream is alive. Without this, a
  // resume with none of the optional callbacks would starve the guard and
  // misfire mid-stream.
  const needsEvents = options.onToolActivity || options.onThinkingDelta || options.onTextDelta || options.onAssistantUsage
    || options.onCompaction || liveTracker || idleGuard.timeoutMs > 0 || (thoughtLoopGuard?.isEnabled() ?? false);
  const unsubEvents = needsEvents
    ? session.subscribe((event: AgentSessionEvent) => {
        liveTracker?.handle(event);
        // Feed the idle guard: any event proves the upstream is alive; tool
        // windows suspend its timer.
        idleGuard.activity();
        if (event.type === "message_start" && event.message.role === "assistant") {
          currentThinkingText = "";
          currentMessageText = "";
          thoughtLoopGuard?.resetTurn();
        }
        if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta") {
          currentThinkingText += event.assistantMessageEvent.delta;
          options.onThinkingDelta?.(event.assistantMessageEvent.delta, currentThinkingText);
          // 同じフレーズの 4 回反復で abort（fire-and-forget）。発火は latch される
          // ので後続 delta で再発火しない。実際の再送は prompt() が着地した後
          // consumeFired() で判断する。
          if (thoughtLoopGuard?.observe(event.assistantMessageEvent.delta) !== undefined) {
            // .catch で reject 漏洩を防ぐ。
            void session.abort().catch(() => {});
          }
        }
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
          currentMessageText += event.assistantMessageEvent.delta;
          options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
        }
        if (event.type === "tool_execution_start") {
          idleGuard.toolStart();
          options.onToolActivity?.({ type: "start", toolName: event.toolName });
        }
        if (event.type === "tool_execution_end") {
          idleGuard.toolEnd();
          options.onToolActivity?.({ type: "end", toolName: event.toolName });
        }
        // コンパクション中も模型は沈黙してよい（runAgent と同じ保護）。
        if (event.type === "compaction_start") idleGuard.compactionStart();
        if (event.type === "compaction_end") idleGuard.compactionEnd();
        if (event.type === "message_end" && event.message.role === "assistant") {
          const u = (event.message as any).usage;
          if (u) options.onAssistantUsage?.({
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cost: u.cost?.total ?? 0,
          });
        }
        if (event.type === "compaction_end" && !event.aborted && event.result) {
          options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
        }
      })
    : () => {};

  try {
    // 思考ループ検知：ガードは上で取得済み（WeakMap・セッション跨ぎ再利用）。for(;;)
    // ループで再送を回す。resetThoughtLoopGuard は既に呼んだのでここでは不要。
    for (;;) {
      try {
        idleGuard.arm();
        try {
          await session.prompt(promptToSend);
        } finally {
          idleGuard.disarm();
        }
      } catch (err) {
        // 思考ループ検知：guard が abort した場合。catch 入口で拾い、
        // idle タイムアウト（下）に吸い込まれないようにする。
        const thought = thoughtLoopGuard?.consumeFired() ?? "none";
        if (thought === "resend") {
          // 中断後の再送はしない（ユーザーが止めたのに KICK を送ると暴走する）。
          if (aborted || options.signal?.aborted === true) throw err;
          promptToSend = THOUGHT_LOOP_KICK_PROMPT;
          continue;
        }
        if (thought === "exhausted") {
          throw thoughtLoopExhaustionError(thoughtLoopGuard);
        }
        // Surface our own silence-guard abort as a retryable stream failure. Without
        // this the raw "aborted" would classify as "none" and the manager would stop
        // retrying a resumed turn that merely hung upstream.
        if (idleGuard.didFire()) {
          throw new Error(`response idle timeout after ${idleGuard.timeoutMs}ms`);
        }
        throw err;
      }
      // 思考ループ検知（abort が resolve した経路）：catch 側と同様に拾う。
      const thoughtResolved = thoughtLoopGuard?.consumeFired() ?? "none";
      if (thoughtResolved === "resend") {
        // 中断後の再送はしない。
        if (aborted || options.signal?.aborted === true) break;
        promptToSend = THOUGHT_LOOP_KICK_PROMPT;
        continue;
      }
      if (thoughtResolved === "exhausted") {
        throw thoughtLoopExhaustionError(thoughtLoopGuard);
      }
      break; // 成功
    }
  } finally {
    collector.unsubscribe();
    unsubEvents();
    cleanupAbort();
    idleGuard.dispose();
  }

  return {
    text: collector.getText().trim() || getLastAssistantText(session, startLen),
    failure: finalTurnError(session, startLen),
    startLen,
  };
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(
  session: AgentSession,
  message: string,
): Promise<void> {
  await session.steer(message);
}

/**
 * Get the subagent's conversation messages as formatted text.
 *
 * `resultDisplay` mirrors the viewer's "Viewer results" setting: under
 * `collapsed`, tool result bodies are dropped and each tool call's input is
 * summarized in the `[Tool Calls]` line instead (the `subagent_todo` result
 * stays — the viewer's exception, so a parent can still read the child's
 * progress). `full` (default) keeps the old shape: tool inputs as bare names,
 * tool results truncated at 200 chars.
 */
export function getAgentConversation(session: Pick<AgentSession, "messages">, resultDisplay: ResultDisplayMode = "full"): string {
  const collapsed = resultDisplay === "collapsed";
  const parts: string[] = [];

  for (const msg of session.messages) {
    if (msg.role === "user") {
      const text = typeof msg.content === "string"
        ? msg.content
        : extractText(msg.content);
      if (text.trim()) parts.push(`[User]: ${text.trim()}`);
    } else if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const c of msg.content) {
        if (c.type === "text" && c.text) textParts.push(c.text);
        else if (c.type === "toolCall") {
          const name = (c as any).name ?? (c as any).toolName ?? "unknown";
          // collapsed: the result body is hidden below, so the input is what
          // says what the call actually did.
          const input = collapsed ? describeToolInput((c as any).arguments ?? (c as any).input) : undefined;
          toolCalls.push(input ? `  Tool: ${name} — ${input}` : `  Tool: ${name}`);
        }
      }
      if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join("\n")}`);
      if (toolCalls.length > 0) parts.push(`[Tool Calls]:\n${toolCalls.join("\n")}`);
    } else if (msg.role === "toolResult") {
      // collapsed hides result bodies; subagent_todo is the deliberate
      // exception (same as the viewer) so child progress stays readable.
      if (collapsed && msg.toolName !== NESTED_TODO_TOOL_NAME) continue;
      const text = extractText(msg.content);
      const truncated = text.length > 200 ? text.slice(0, 200) + "..." : text;
      parts.push(`[Tool Result (${msg.toolName})]: ${truncated}`);
    }
  }

  return parts.join("\n\n");
}
