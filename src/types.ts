/**
 * types.ts — Type definitions for the subagent system.
 */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { LifetimeUsage } from "./usage.js";

export type { ThinkingLevel };

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string;

/** Names of the three embedded default agents. */
export const DEFAULT_AGENT_NAMES = ["general-purpose", "Explore", "Plan"] as const;

/** Memory scope for persistent agent memory. */
export type MemoryScope = "user" | "project" | "local";

/**
 * Isolation mode for agent execution.
 *
 * `"off"` exists for the caller's benefit, not the runtime's: models that fill
 * every optional parameter had no legal way to decline a single-value
 * `isolation` field and kept spawning worktrees they had just reasoned their
 * way out of (#231, #184). It is an input spelling only —
 * `resolveAgentInvocationConfig` collapses it to `undefined`, so nothing
 * downstream sees a value other than `"worktree"`. In an agent file it is a
 * genuine veto, since agent config outranks tool-call params.
 */
export type IsolationMode = "worktree" | "off";

/** Unified agent configuration — used for both default and user-defined agents. */
export interface AgentConfig {
  name: string;
  /** UI name. `display_name` wins; Claude Code's `name` is accepted as a fallback. */
  displayName?: string;
  /** Claude Code-compatible name color (named color or #RRGGBB). */
  color?: string;
  description: string;
  builtinToolNames?: string[];
  /** Raw `ext:` selector entries from the `tools:` CSV, e.g. ["ext:foo", "ext:bar/x"].
   * Presence of any entry flips extension tools to an explicit allowlist. */
  extSelectors?: string[];
  /** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
  disallowedTools?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  extensions: true | string[] | false;
  /** Extension-name denylist applied after the `extensions:` include set. Exclude wins.
   * Plain canonical names only (case-insensitive); no paths, no wildcard. */
  excludeExtensions?: string[];
  /** true = inherit all, string[] = only listed, false = none */
  skills: true | string[] | false;
  model?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  /** Persist this subagent as a normal pi session instead of keeping it in memory only. */
  persistSession?: boolean;
  /** Write the subagent's .output transcript. Defaults to true; false suppresses only that transcript. */
  outputTranscript?: boolean;
  /** Optional session directory used when persistSession is true. Omitted = pi's normal session location. */
  sessionDir?: string;
  /**
   * Nested delegation, off by default: undefined = no nested tools;
   * "all" = any enabled agent; string[] = only those agent types.
   */
  allowedSubagents?: "all" | string[];
  systemPrompt: string;
  promptMode: "replace" | "append";
  /** Default for spawn: fork parent conversation. undefined = caller decides. */
  inheritContext?: boolean;
  /** Default for spawn: no extension tools. undefined = caller decides. */
  isolated?: boolean;
  /** Persistent memory scope — agents with memory get a persistent directory and MEMORY.md */
  memory?: MemoryScope;
  /**
   * Isolation mode — "worktree" runs the agent in a temporary git worktree,
   * "off" refuses one even when the caller asks (frontmatter outranks params).
   */
  isolation?: IsolationMode;
  /** true = this is an embedded default agent (informational) */
  isDefault?: boolean;
  /** false = agent is hidden from the registry */
  enabled?: boolean;
  /** Where this agent was loaded from */
  source?: "default" | "project" | "global";
  /** Path of the .md it was loaded from. Unset for embedded defaults. */
  sourcePath?: string;
}

export type JoinMode = 'async' | 'group' | 'smart';

/**
 * Display mode for the persistent above-editor agent widget.
 * - `all`: show every agent (foreground + background).
 * - `background`: hide foreground agents (they already render inline as the
 *   Agent tool result, #118); show background/queued/scheduled/RPC.
 * - `off`: hide the widget entirely.
 */
export type WidgetMode = 'all' | 'background' | 'off';

/**
 * How much of the conversation viewer's transcript is rendered as Markdown.
 * - `off`: every line wraps as literal text, as it did before the mode existed.
 * - `assistant`: assistant text renders as Markdown; tool results stay verbatim
 *   and dim. The default, because assistant text *is* Markdown by contract
 *   while a tool result is arbitrary bytes — a Markdown pass over a log or a
 *   diff eats `#` from shell comments, swallows a `---` line into a setext
 *   heading, re-fences indented output and redraws `| a | b |` as a table.
 *   (Ordered-list renumbering is the one such rewrite actively suppressed —
 *   see `MARKDOWN_OPTIONS` — because it silently changes data, not layout.)
 * - `all`: tool results render as Markdown too, for tools that genuinely emit
 *   it (#210's `ctx_execute`), accepting the rewrites above on ones that don't.
 */
export type ViewerMarkdownMode = 'off' | 'assistant' | 'all';

/**
 * Whether tool-result blocks are rendered in the conversation viewer.
 * - `full`: show the result header, output, and any truncation note.
 * - `collapsed`: omit tool-result blocks entirely while keeping assistant tool-call rows.
 */
export type ResultDisplayMode = 'full' | 'collapsed';

/**
 * How `@handle message` starts an agent that is not already running.
 * - `model`: inject Claude Code's `agent_mention` reminder and let the main
 *   model spawn it with the `Agent` tool, which is what Claude Code does.
 * - `direct`: spawn it here, immediately, with the typed message as its prompt
 *   and no main-model turn spent.
 * - `off`: `@` means only "attach a file" again.
 *
 * Messaging a running agent and resuming a finished one are direct in every
 * mode — Claude Code only differs from us on the *new* invocation.
 */
export type AgentMentionMode = 'model' | 'direct' | 'off';

/**
 * What `@handle` resolved to: an agent still in memory (running, or finished
 * with a session, or finished with only its file on disk), or a name that is an
 * agent type and can be started.
 */
export type MentionResolution =
  | { kind: "live"; record: AgentRecord }
  | { kind: "type"; type: SubagentType };

/**
 * Uncommitted, real-time progress of an agent's CURRENT turn.
 *
 * pi commits an `assistant` message to `session.messages` only at its
 * `message_end` (verified against pi-agent-core: `processEvents` pushes on
 * `message_end`, not during `message_start`/`message_update`). So while a
 * response is still streaming — or while its first tool call is still being
 * generated — `session.messages` holds no trace of it, and a poller reading
 * only messages would see `hasWork = false` and report "still running".
 *
 * This record carries exactly the content that has NOT been committed yet, so
 * `buildRunningProgressBlock` can show progress from the very first delta.
 * Every field is cleared the moment its content commits (`message_end`) or the
 * turn finishes (`turn_end`), so live lines never duplicate committed ones.
 */
export interface LiveProgress {
  /** Assistant text streamed so far in the in-flight message (cleared at `message_end`). */
  currentText?: string;
  /** Tool calls generated in the in-flight message but not yet committed (cleared at `message_end`). */
  recentToolCalls?: Array<{ name: string; input?: string }>;
  /** Tool currently executing (`tool_execution_start` → `tool_execution_end`). */
  activeToolName?: string;
  /** One-line summary of the active tool's input. */
  activeToolInput?: string;
}

export interface AgentRecord {
  id: string;
  type: SubagentType;
  /**
   * Typeable name for the `@handle message` prompt mention, derived from the
   * agent type and numbered when siblings collide (`explore`, `explore-2`).
   * Top-level agents only — nested children are hidden from every top-level
   * surface, so nothing can address them.
   */
  handle?: string;
  /**
   * A second, memorable handle from the spawner's `name` (`@auth-audit`), drawn
   * from the same namespace as `handle` so the two can never collide. Purely
   * additive: `handle` is assigned regardless, so a named agent stays reachable
   * by its type and `@explore` never comes to mean "start another one".
   */
  alias?: string;
  description: string;
  /**
   * The full prompt the parent passed at spawn (or on the latest resume) — the
   * verbatim task instruction the child is working from. The early-return gate
   * sends this to System 1 instead of the 3-5 word `description`, which alone is
   * too thin to tell a "〜します" mid-work declaration from a real completion
   * report.
   */
  prompt: string;
  status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error";
  result?: string;
  error?: string;
  toolUses: number;
  startedAt: number;
  completedAt?: number;
  session?: AgentSession;
  /** Uncommitted live progress of the current running turn (see {@link LiveProgress}). */
  liveProgress?: LiveProgress;
  abortController?: AbortController;
  promise?: Promise<string>;
  groupId?: string;
  joinMode?: JoinMode;
  /** Set when result was already consumed via get_subagent_result — suppresses completion notification. */
  resultConsumed?: boolean;
  /** Steering messages queued before the session was ready. */
  pendingSteers?: string[];
  /**
   * Git allowance queued alongside {@link pendingSteers}.
   *
   * A steer can arrive before the session exists (`record.session` undefined),
   * and the guard is installed on the session — so the intent has to wait with
   * the message and be applied by whoever flushes the queue.
   */
  pendingAllowGit?: boolean;
  /**
   * How many automatic "continue" steers the early-return gate has sent to this
   * agent (0 = none). Compared against `earlyReturnMaxSteers` to fall through to
   * the parent instead of looping forever.
   */
  earlyReturnSteers?: number;
  /**
   * Set once the early-return gate has hit its steer cap and stamped an
   * "早帰り検知（上限到達）" note onto `result`, so the note is added exactly
   * once even though every later gate pass re-enters this path.
   */
  earlyReturnExhaustedNoted?: boolean;
  /**
   * 空ターン（本文空＋toolCall無し）バケツの通算回数。
   *
   * System 1 の INCOMPLETE（{@link earlyReturnSteers}）とは質が違う（上流の空応答）
   * ため独立したバケツで数え、6 回の意味的予算を消費させない。
   */
  emptyTurnSteers?: number;
  /** 空ターンバケツの連続回数。空ターンでないターンが確定すると 0 に戻る。 */
  emptyTurnStreak?: number;
  /** 空ターンバケツの上限到達注記を 1 度載せたか（重複防止）。 */
  emptyTurnExhaustedNoted?: boolean;
  /**
   * Boundary of the latest run/resume's own output — the `session.messages.length`
   * captured before the prompt went out (from {@link RunResult.startLen}). The
   * early-return gate passes this as `startIndex` so an empty final turn is only
   * attributed to the current turn, never to a stale empty assistant from an
   * earlier turn.
   */
  runStartLen?: number;
  /** Worktree info if the agent is running in an isolated worktree. */
  worktree?: { path: string; branch: string; baseSha: string; workPath: string };
  /**
   * Repo the {@link worktree} belongs to. Cleanup deletes the directory when a
   * run ends, so a resume has to rebuild it — and rebuilding needs a cwd inside
   * that repo (a caller-supplied cwd can target a different one).
   */
  worktreeBase?: string;
  /**
   * The pi api that created this agent's worktree. Kept so a resume can rebuild
   * the directory (see {@link worktreeBase}) without every caller passing it.
   */
  pi?: import("@earendil-works/pi-coding-agent").ExtensionAPI;
  /** Worktree cleanup result after agent completion. */
  worktreeResult?: { hasChanges: boolean; branch?: string };
  /** The tool_use_id from the original Agent tool call. */
  toolCallId?: string;
  /** Path to the streaming output transcript file. */
  outputFile?: string;
  /**
   * The agent's pi session file, when it was persisted (`persist_session`, or
   * the `rememberAgents` default). Captured so a mention can reopen the
   * conversation after the record itself has been evicted; undefined for an
   * in-memory session, which leaves nothing to reopen.
   */
  sessionFile?: string;
  /** Cleanup function for the output file stream subscription. */
  outputCleanup?: () => void;
  /**
   * The project root pi config (settings.json included) was discovered from
   * at spawn — `SpawnOptions.configCwd ?? ctx.cwd`. Carried on the record
   * because the resume paths (`startResume` / `resume`) have no spawn context
   * of their own: the stream-retry gate must read the SAME retry settings the
   * spawn path read, and without it a resumed run would silently fall back to
   * `process.cwd()` and lose the project's `subagents-retry` section.
   */
  configCwd?: string;
  /**
   * Lifetime usage breakdown, accumulated via `message_end` events. Survives
   * compaction. Total = input + output + cacheWrite (cacheRead deliberately
   * excluded — see issue #38). Initialized to zeros at spawn.
   */
  lifetimeUsage: LifetimeUsage;
  /** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
  compactionCount: number;
  /**
   * Whether this agent was spawned to run in the background. Tri-state, set at
   * spawn from `SpawnOptions.isBackground`: `true` = background, `false` = an
   * inline spawn whose caller is awaiting it (`spawnAndWait`), `undefined` =
   * the caller never declared it (e.g. a cross-extension RPC spawn, which is detached
   * and has no inline surface). The widget's background-only filter keys off this
   * — and excludes only explicit `false`, so `undefined` agents stay visible.
   * Reliable across ALL spawn paths, unlike the UI-only `invocation` snapshot,
   * which only the Agent-tool path populates.
   */
  isBackground?: boolean;
  /** Resolved spawn params, captured for UI display. Fixed at spawn time. */
  invocation?: AgentInvocation;
  /** Nesting depth: top-level subagent = 1. */
  depth?: number;
  /**
   * The validated `StructuredOutput` payload, as canonical JSON.
   *
   * Set only when the spawn asked for a schema. Separate from `result` because
   * `result` is prose for a reader — previewed in the widget, written to the
   * transcript, and appended to with the worktree branch note — and JSON that
   * has been appended to no longer parses.
   */
  structuredJson?: string;
  /** Whether the child needed the extra structured-output prompt. */
  structuredRetried?: boolean;
  /** Parent agent ID for ownership-scoped nested controls. */
  parentAgentId?: string;
  /**
   * The workflow run that owns this child, when a workflow spawned it.
   *
   * Owned the same way a nested child is owned by its parent: filtered out of
   * every top-level surface, and outside the `maxConcurrent` pool. See
   * `isTopLevelAgent`.
   */
  workflowId?: string;
  /** Effective inherited nesting cap for this branch. */
  maxSubagentDepth?: number;
  /**
   * Session id of the root (main) session this branch descends from. Nested
   * spawns inherit it so their transcripts file under the same session
   * directory as their ancestors' instead of the child session's own id.
   */
  rootSessionId?: string;
}

/**
 * What a session reports as its level: pi's `ThinkingLevel` plus the `"off"` a
 * model with thinking disabled reports. Display-only — spawning still takes a
 * `ThinkingLevel`, so this widening cannot leak into an invocation.
 */
export type EffectiveThinkingLevel = ThinkingLevel | "off";

export interface AgentInvocation {
  /** Short display name for tight rows, e.g. "haiku 4.5". Always set once known. */
  modelName?: string;
  /** Canonical `provider/id`, for surfaces with room to disambiguate providers. */
  modelId?: string;
  /** The level actually in effect, once a session exists to report one. */
  thinking?: EffectiveThinkingLevel;
  /**
   * What the caller asked for, kept only when they did not get it — pi clamped
   * the level to the model's capabilities, or an agent file's frontmatter
   * outranked the parameter (#182). The snapshot exists to answer "did the spawn
   * honor my instructions?" (#62), which it cannot do if the request is lost, so
   * neither `requested*` field is overwritten once set.
   */
  requestedThinking?: EffectiveThinkingLevel;
  /** The caller's `model` parameter, as written, when an agent file's pin won. */
  requestedModel?: string;
  maxTurns?: number;
  isolated?: boolean;
  inheritContext?: boolean;
  isolation?: IsolationMode;
}

/** Details attached to custom notification messages for visual rendering. */
export interface NotificationDetails {
  id: string;
  description: string;
  status: string;
  toolUses: number;
  turnCount: number;
  maxTurns?: number;
  totalTokens: number;
  /**
   * Estimated cost in USD, from pi's per-message `usage.cost.total`. Always
   * populated (0 when the model has no pricing); the renderer decides whether
   * to show it, per the `showCost` setting.
   */
  totalCost?: number;
  durationMs: number;
  outputFile?: string;
  error?: string;
  resultPreview: string;
  /** Additional agents in a group notification. */
  others?: NotificationDetails[];
}

export interface EnvInfo {
  isGitRepo: boolean;
  branch: string;
  platform: string;
}

/**
 * A subagent spawn registered to fire on a schedule.
 *
 * Stored at `<cwd>/.pi/subagent-schedules/<sessionId>.json`. Session-scoped:
 * survives `/resume` but resets on `/new`, mirroring pi-chonky-tasks.
 */
export interface ScheduledSubagent {
  id: string;
  /** Unique within store. Defaults to `description`. */
  name: string;
  description: string;
  /** Raw user input — cron expr | "+10m" | ISO | "5m". */
  schedule: string;
  scheduleType: "cron" | "once" | "interval";
  /** Computed at create time for interval/once. */
  intervalMs?: number;

  // spawn params (subset of Agent tool params; no inherit_context, no resume)
  subagent_type: SubagentType;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  isolated?: boolean;
  isolation?: IsolationMode;

  // state
  enabled: boolean;
  /** ISO timestamp. */
  createdAt: string;
  lastRun?: string;
  lastStatus?: "success" | "error" | "running";
  /** Refreshed on every fire and on store load. */
  nextRun?: string;
  runCount: number;
}

export interface ScheduleStoreData {
  /** For future migrations. */
  version: 1;
  jobs: ScheduledSubagent[];
}
