// Persistence for pi-subagents operational settings.
// - Global:  ~/.pi/agent/subagents.json (via getAgentDir()) — manual defaults, and where a
//   save made from the home directory lands (see isGlobalPiRoot).
// - Project: <cwd>/.pi/subagents.json — written by /agents → Settings; overrides global on load

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NO_FALLBACK } from "./agent-types.js";
import type { SystemOneConfig } from "./early-return-guard.js";
import type { AgentMentionMode, JoinMode, ResultDisplayMode, ViewerMarkdownMode, WidgetMode } from "./types.js";

/** Per-request timeout sanity range for the System 1 classifier (ms). */
const SYSTEM_ONE_TIMEOUT_MS_CEILING = 60_000;
const SYSTEM_ONE_TIMEOUT_MS_FLOOR = 100;

export interface SubagentsSettings {
  maxConcurrent?: number;
  /**
   * 0 = unlimited — the extension's single source of truth for that convention:
   * `normalizeMaxTurns()` in agent-runner.ts treats 0 → `undefined`, and the
   * `/agents` → Settings input prompt explicitly says "0 = unlimited".
   */
  defaultMaxTurns?: number;
  graceTurns?: number;
  defaultJoinMode?: JoinMode;
  /**
   * Master switch for the schedule subagent feature. Defaults to `true`.
   * When `false`: the `Agent` tool's `schedule` param + its guideline are
   * stripped from the tool spec at registration (zero LLM-context cost), the
   * scheduler doesn't bind to the session, and the `/agents → Scheduled jobs`
   * menu entry is hidden. Schema-level removal applies at extension load
   * (next pi session); runtime menu/runtime-fire short-circuit is immediate.
   */
  schedulingEnabled?: boolean;
  /**
   * When true, the effective model of each subagent spawn is validated
   * against `enabledModels` from pi's settings — both global
   * (`<agentDir>/settings.json`) and project-local (`<cwd>/.pi/settings.json`),
   * with project overriding global (mirrors pi's SettingsManager deep-merge).
   *
   * scopeModels guards against runtime LLM choices, not user-level config.
   * Out-of-scope handling reflects this:
   *   - Caller-supplied via `Agent({ model: "..." })` (only when frontmatter
   *     has no `model:`, since frontmatter is authoritative): hard error
   *     returned to the orchestrator, listing the allowed models. The LLM
   *     made an explicit out-of-scope choice and gets explicit feedback.
   *   - Frontmatter-pinned: warning toast + the pinned model runs. The
   *     agent's author/installer chose this; trust it.
   *   - Parent-inherited (neither caller nor frontmatter sets a model):
   *     warning toast + parent's model runs. The user chose the parent's
   *     model when starting the session; trust it.
   *
   * No-op when pi's `enabledModels` is empty or absent — nothing to validate
   * against. Defaults to false: subagents may use any model.
   */
  scopeModels?: boolean;
  /**
   * When true, an unreadable or unparseable agent `.md` aborts extension load
   * instead of being skipped with a warning — pi exits, naming the file.
   *
   * Startup only, by design. Mid-session reloads (one per `Agent` call) keep
   * warning: a bad edit at 3pm should not kill the session on the next
   * unrelated spawn, where the failure would look disconnected from its cause.
   * For a checked-in `.pi/agents/`, failing at startup is the point — the
   * alternative is running a *different* agent than the file names.
   * Defaults to false.
   */
  strictAgentFiles?: boolean;
  /**
   * When true, the three built-in default agents (general-purpose, Explore, Plan)
   * are not registered at startup. User-defined agents from project/global custom
   * agent dirs are completely unaffected — only the hardcoded DEFAULT_AGENTS are suppressed.
   * Defaults to false.
   */
  disableDefaultAgents?: boolean;
  /**
   * Which Agent tool description the LLM sees. "full" (default) is the rich
   * Claude Code-style prompt; "compact" is a ~75% smaller version (one-line
   * agent type list, terse usage notes) for small/local models where tool-spec
   * tokens are expensive; "custom" reads `.pi/agent-tool-description.md`
   * (project, falling back to `<agentDir>/agent-tool-description.md`) with
   * `{{placeholder}}` substitution — a missing/empty file falls back to "full".
   * The mode is read once at tool registration — changing it applies on the
   * next pi session.
   */
  toolDescriptionMode?: ToolDescriptionMode;
  /**
   * Whether the Claude Code-style FleetView (the navigable main+subagents list
   * rendered below the editor) is shown. Defaults to `true`. Pure-UI: when off,
   * the list never registers and the global key handler never captures input.
   */
  fleetView?: boolean;
  /**
   * Whether `@handle message` typed at the prompt is routed to that subagent
   * instead of the main model, and whether `@` offers running agents alongside
   * pi's file completion. Defaults to `model`. Applied live.
   *
   *   - `model`: mentioning an agent that is not running asks the main model to
   *     spawn it with the `Agent` tool, Claude Code's behaviour. Costs a turn,
   *     and the model writes the agent's prompt rather than your text being it.
   *   - `direct`: that agent is started here instead, with the typed message as
   *     its prompt and no main-model turn spent.
   *   - `off`: the input hook falls straight through and the stacked
   *     autocomplete provider delegates everything back to pi's built-in one.
   *
   * Messaging a running agent and resuming a finished one are direct in both
   * `model` and `direct`. The legacy booleans are still accepted: `true` reads
   * as `model`, `false` as `off`.
   */
  agentMentions?: AgentMentionMode;
  /**
   * Whether subagents persist their pi session by default, so `@handle` can
   * reopen an agent's conversation long after its in-memory record is gone.
   * Defaults to `true`. Per-agent `persist_session:` frontmatter overrides it
   * in both directions. Turning it off restores the previous behaviour, where
   * a handle stops resolving roughly ten minutes after the agent finishes and
   * mentioning it starts a fresh run instead. Persisted sessions also appear
   * nested under the spawning session in pi's `/resume`.
   */
  rememberAgents?: boolean;
  /**
   * Display mode for the persistent above-editor agent widget:
   *   - `all`: show every agent.
   *   - `background`: hide agents a caller is awaiting inline — they already
   *     render as that caller's own tool result, so the widget would otherwise
   *     double-render them (#118); everything else (background, queued,
   *     scheduled, RPC) stays.
   *   - `off`: hide the widget entirely.
   * Defaults to `background`. Pure-UI and applied live (toggling refreshes the
   * widget).
   */
  widgetMode?: WidgetMode;
  /**
   * Project/global default for writing each subagent's `.output` transcript
   * (a JSON-lines copy of the run, stored under the OS temp dir).
   * Defaults to `true`. Set `false` to make transcripts opt-in for the whole
   * project (e.g. a repo that shouldn't leave run transcripts on disk for backup
   * or DLP tooling to ingest). A custom agent's `output_transcript` frontmatter
   * overrides this per agent. This governs only the transcript — it does NOT
   * affect the persisted pi session (`persist_session`), worktree commits
   * (`isolation: worktree`), or memory files.
   */
  outputTranscript?: boolean;
  /**
   * Whether `isolation: "worktree"` may create a worktree at all. Defaults to
   * `true`. Set `false` on a repo where worktrees are too slow or too large to
   * be worth it (#184): a requested worktree is then dropped and the agent runs
   * in the main checkout.
   *
   * The drop is deliberately silent — there is no per-result note, because the
   * setting exists for projects whose model asks for a worktree on every call,
   * where a note would be noise on every result. What keeps the orchestrator
   * from claiming a `pi-agent-*` branch anyway is that it is never told the
   * capability exists: `isolationParam` (invocation-config.ts) drops the field
   * from both tool schemas, and `isolationGuideline` (index.ts) drops the
   * matching prose from the full and compact descriptions — a custom one opts
   * in via the `{{isolationGuideline}}` placeholder. Anything that
   * reintroduces the prose has to reintroduce a note with it.
   *
   * Deliberately a downgrade rather than an error. The fail-loud rule covers
   * worktrees that *cannot* be created; this is the user declining one, and
   * throwing would reject exactly the calls that the `isolation: "off"` value
   * exists to tolerate. Enforced below the tool boundary, so it also covers the
   * scheduler and the unvalidated cross-extension RPC path.
   */
  worktreeIsolation?: boolean;
  /**
   * Master switch for scripted workflows. Defaults to `true`.
   *
   * Off is not a soft hide: the `SubagentWorkflow` tool is never registered, so
   * the model is not told it exists and cannot call it, the `/agents`
   * Workflows entry is hidden, and `--subagents-workflow-file` is refused.
   *
   * Absent is not the same as `true`. Unset means *auto*: on, but yielding to
   * another extension that already offers a workflow tool, because two
   * orchestrators in one tool spec is a worse default than none — the model
   * has to guess which to call, and pays for both descriptions to find out.
   * Setting it explicitly pins the answer in both directions: `true` keeps
   * ours whatever else is loaded, `false` is off regardless. See
   * `resolveWorkflowCollisions` in index.ts.
   *
   * Read once at extension init, before registration, so flipping it in
   * `/agents → Settings` takes effect on the next pi session — the same
   * contract `schedulingEnabled` has, and for the same reason: a tool spec is
   * fixed once pi has it.
   */
  workflowsEnabled?: boolean;
  /**
   * Hard ceiling on nested subagent delegation, counted from the main session:
   * main = 0, its subagents = 1, their children = 2. Defaults to `2`; `0` or `1`
   * disables nesting project-wide. Read when a subagent session is built, so a
   * change applies to agents started after it.
   */
  maxSubagentDepth?: number;
  /**
   * Agent type substituted when a caller-supplied `subagent_type` doesn't
   * resolve to exactly one enabled agent (unknown, disabled, or ambiguous by
   * case). Omitted keeps the historical `general-purpose` fallback; a type name
   * routes those calls to that agent instead; `"none"` disables the fallback so
   * dispatch fails closed with an error naming the available types.
   *
   * The boolean `false` is accepted as a spelling of `"none"`, because a boolean
   * would otherwise be dropped as the wrong type and silently leave the
   * PERMISSIVE default in place while the author believes strict dispatch is on
   * — the wrong direction to fail for this setting. Every other value is an
   * agent name, so a mistaken `"off"` fails loudly at dispatch rather than
   * meaning one thing here and another in the resolver.
   */
  fallbackSubagent?: string;
  /**
   * Whether this extension's tool results carry a `usage` field, so subagent
   * spend reaches the parent session's own accounting. Defaults to `false`.
   *
   * Subagents run in their own pi sessions, so by default the parent's footer,
   * statusline and `/cost` show only what the main model spent — a session that
   * delegated most of its work reads as nearly free. Pi folds
   * `toolResult.usage` into `getSessionStats()`, so attaching it makes those
   * surfaces count subagents too, under `/cost`'s "Tools/summaries" bucket.
   *
   * Off by default because it changes numbers the user may already be tracking
   * (a statusline reading session cost will step up), not because the numbers
   * are wrong.
   *
   * Three properties of what gets reported:
   *   - Tokens exclude `cacheRead`, for the reason in `usage.ts` — the parent's
   *     token total therefore rises by billed tokens only.
   *   - Cost is pi's own per-message `usage.cost.total`; we price nothing, and
   *     a model pi has no rates for contributes 0.
   *   - The context-window percentage is untouched. Pi derives it from assistant
   *     messages alone (`getContextUsage`), so a delegating session's context
   *     does not appear to fill up faster.
   */
  reportUsage?: boolean;
  /**
   * Whether the subagent surfaces show an estimated dollar cost next to their
   * token counts (widget, FleetView, conversation viewer, inline results,
   * completion notifications). Defaults to `false`. Applied live.
   *
   * Rendered as `~$0.0042` — the tilde marks it as pi's reported estimate
   * rather than a billed figure, and it is omitted entirely when the model has
   * no pricing data, so a local model shows tokens and no dollars.
   *
   * Independent of `reportUsage`: this one is what a human reads, that one is
   * what the parent session counts.
   */
  showCost?: boolean;

  /**
   * Whether the widget's running rows name the model driving each agent and the
   * thinking level it is running at.
   *
   * Off by default, unlike the tool result and the conversation viewer, which
   * show the pair unconditionally: those have a line to themselves, while the
   * widget row already carries the description, turns, tool uses, tokens and
   * elapsed time, and every character it gains is one the description loses on a
   * narrow terminal.
   */
  showModel?: boolean;
  /**
   * How much of the conversation viewer's transcript renders as Markdown.
   * Defaults to `assistant`. Applied live — the viewer's `m` key cycles this
   * same setting, so a choice made in the overlay persists like one made in
   * `/agents → Settings`.
   *
   * Scoped rather than all-or-nothing because the two kinds of content have
   * different contracts: assistant text is authored as Markdown, while a tool
   * result is whatever bytes the tool produced. Rendering the latter as
   * Markdown is lossy in ways that look like the tool misbehaved — see
   * `ViewerMarkdownMode` for the specific rewrites — so `all` is opt-in.
   */
  viewerMarkdown?: ViewerMarkdownMode;
  /** Whether tool-result blocks are shown in the conversation viewer. Defaults to `full`. */
  resultDisplay?: ResultDisplayMode;
  /**
   * Master switch for the loop guard. Defaults to `true`.
   *
   * When on, each subagent session wraps its `beforeToolCall` with a
   * {@link LoopGuard} that counts tool-call fingerprints (tool name + sorted
   * normalized args) and blocks a call the moment it detects a loop — either
   * the same call repeated `LOOP_THRESHOLD` times in a row, or a short
   * repeating sequence (period 2–8) cycling `SEQUENCE_REPEATS` times. The
   * blocked call returns `{ block: true, reason: "【⚠️ループ検知】…" }` so the
   * model sees the guard's message and can change course instead of burning
   * turns (and tokens) on a cycle it cannot escape on its own.
   *
   * `get_subagent_result` is exempt (`LOOP_GUARD_EXEMPT_TOOLS`): polling it is
   * a legitimate wait, not a loop. It still updates the fingerprint history so
   * a real cycle around it is caught.
   *
   * Applied live — a subagent session installs its guard when it is built, so
   * toggling this affects agents started after the change.
   */
  loopDetectionEnabled?: boolean;
  /**
   * Master switch for the subagent git guard. Defaults to `true`.
   *
   * When on, each subagent session wraps its `beforeToolCall` with a
   * {@link installGitGuard} that reads the `command` of every `bash` /
   * `powershell` call and refuses git writes: `commit`, `push`, `reset`,
   * `restore`, `checkout`, `stash`, `clean`, `rebase`, `merge`, `rm`, … Only
   * the read-only whitelist (`status`, `diff`, `log`, `show`, `rev-parse`,
   * `describe`, and the listing spellings of `branch`/`remote`/`tag`) runs.
   *
   * The guard exists because a subagent that "cleans up after itself" with
   * `git stash` or `git reset --hard` destroys the parent's uncommitted work,
   * and nothing in the agent's transcript brings it back. Off, a subagent may
   * write the working tree and history again.
   *
   * Applied live — a subagent session installs its guard when it is built, so
   * toggling this affects agents started after the change. The main session is
   * never guarded.
   */
  gitProtectionEnabled?: boolean;
  /**
   * Whether an agent's model may be switched away from the one its frontmatter
   * pins. Defaults to `true`. Shown in `/agents → Settings` as "Allow agent
   * switching model".
   *
   * When `false`, a frontmatter-pinned model becomes a hard lock: a spawn or
   * resume that would run the agent on a different model is refused with an
   * error naming the locked model, rather than silently falling back or
   * honoring a caller-supplied override. Agents whose frontmatter has no
   * `model:` are unaffected — there is nothing to lock, and refusing those
   * would break every parent-inherited-model agent.
   *
   * This is the user-level counterpart to `scopeModels`: scopeModels validates
   * against pi's `enabledModels` allowlist (which models may run at all), while
   * this pins a specific agent to the model its author chose. Read live by
   * `guardModelLock` (invocation-config.ts) on both the spawn and resume paths.
   */
  allowModelFallback?: boolean;
  /**
   * Master switch for the subagent "System 1 early-return gate"
   * (early-return-guard.ts). Defaults to `true`.
   *
   * When on, a subagent that finishes is checked — right before its completion
   * nudge reaches the parent — for three signs of a premature early return: an
   * unresolved tool error (type / compile / test failure with no fix report
   * after it), unfinished `subagent_todo` items, or a final message that is
   * only a work-in-progress declaration ("I'll check …") with no deliverable.
   * When any sign is present the parent is NOT notified; the agent is instead
   * resumed in place with a "continue and finish" steer, so the parent is never
   * bothered by a half-done report.
   *
   * Applied live: a subagent already finishing completes with the gate state it
   * read at that moment. Toggling affects agents that finish after the change.
   */
  earlyReturnDetectionEnabled?: boolean;
  /**
   * Cap on automatic "continue" steers the early-return gate sends to ONE agent
   * before giving up and falling through to the parent ("早帰り検知（上限到達）").
   * Defaults to 6. Guards against a model that would otherwise loop forever on
   * a task it cannot finish, burning tokens unseen.
   */
  earlyReturnMaxSteers?: number;
  /**
   * Connection settings for the local System 1 classifier that now owns the
   * early-return verdict (Jev/Laya-compatible `POST /v1/systemone`). All four
   * fields are REQUIRED to be user-supplied — none are hardcoded in the
   * extension, so a missing `endpoint` or `model` simply disables the classifier
   * and the gate fails OPEN (the agent is notified as a normal completion).
   *
   *   - `endpoint`: full URL, e.g. `http://127.0.0.1:1111/v1/systemone`.
   *   - `model`: classifier model name, e.g. `dennou-systemone`.
   *   - `apiKey`: bearer token, if the endpoint requires one.
   *   - `timeoutMs`: per-request timeout (default {@link DEFAULT_SYSTEM_ONE_TIMEOUT_MS}).
   */
  systemOne?: SystemOneConfig;
}

/** User-supplied System 1 classifier connection settings — see {@link SystemOneConfig} (early-return-guard.ts). */
export type { SystemOneConfig } from "./early-return-guard.js";
/** System 1 config accessors live on the guard module — re-exported for index.ts convenience. */
export { getSystemOneConfig, setSystemOneConfig } from "./early-return-guard.js";

export type ToolDescriptionMode = "full" | "compact" | "custom";

/** Setter hooks used by applySettings to wire persisted values into in-memory state. */
export interface SettingsAppliers {
  setMaxConcurrent: (n: number) => void;
  setDefaultMaxTurns: (n: number) => void;
  setGraceTurns: (n: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setSchedulingEnabled: (b: boolean) => void;
  setScopeModels: (enabled: boolean) => void;
  setStrictAgentFiles: (b: boolean) => void;
  setDisableDefaultAgents: (b: boolean) => void;
  setToolDescriptionMode: (mode: ToolDescriptionMode) => void;
  setFleetView: (b: boolean) => void;
  setAgentMentions: (mode: AgentMentionMode) => void;
  setRememberAgents: (b: boolean) => void;
  setWidgetMode: (mode: WidgetMode) => void;
  setOutputTranscript: (b: boolean) => void;
  setWorktreeIsolation: (b: boolean) => void;
  setWorkflowsEnabled: (b: boolean) => void;
  setMaxSubagentDepth: (n: number) => void;
  setFallbackSubagent: (v: string | undefined) => void;
  setReportUsage: (b: boolean) => void;
  setShowCost: (b: boolean) => void;
  setShowModel: (b: boolean) => void;
  setViewerMarkdown: (mode: ViewerMarkdownMode) => void;
  setResultDisplay: (mode: ResultDisplayMode) => void;
  setLoopDetectionEnabled: (b: boolean) => void;
  setGitProtectionEnabled: (b: boolean) => void;
  setAllowModelFallback: (b: boolean) => void;
  setEarlyReturnDetectionEnabled: (b: boolean) => void;
  setEarlyReturnMaxSteers: (n: number) => void;
  setSystemOneConfig: (c: SystemOneConfig | undefined) => void;
}

/** Emit callback — a subset of `pi.events.emit` to keep helpers testable. */
export type SettingsEmit = (event: string, payload: unknown) => void;

const VALID_JOIN_MODES: ReadonlySet<string> = new Set<JoinMode>(["async", "group", "smart"]);
const VALID_TOOL_DESCRIPTION_MODES: ReadonlySet<string> = new Set<ToolDescriptionMode>(["full", "compact", "custom"]);
const VALID_WIDGET_MODES: ReadonlySet<string> = new Set<WidgetMode>(["all", "background", "off"]);
const VALID_VIEWER_MARKDOWN_MODES: ReadonlySet<string> = new Set<ViewerMarkdownMode>(["off", "assistant", "all"]);
const VALID_RESULT_DISPLAY_MODES: ReadonlySet<string> = new Set<ResultDisplayMode>(["full", "collapsed"]);
const VALID_AGENT_MENTION_MODES: ReadonlySet<string> = new Set<AgentMentionMode>(["model", "direct", "off"]);

/**
 * In-memory state for the two settings that are read live on the hot path
 * rather than through an applier closure: the loop guard (loop-guard.ts) and
 * the model lock (invocation-config.ts). Both need a plain `isX()` read from
 * modules that have no access to index.ts's closure, so the state lives here —
 * the same reason `scopeModelsEnabled` lives in model-scope.ts.
 *
 * Defaults mirror the `SubagentsSettings` docstrings: both on.
 */
/** 自動 Steer 再送の既定上限。無限ループ防止（設定で上書き可）。実体はここ（settings）。
 *  旧実装は early-return-guard.ts に置いていたが、settings から参照するため循環 import
 *  による TDZ エラーになる — 実体をこちらに移し、guard からの import は廃止した。 */
export const DEFAULT_EARLY_RETURN_MAX_STEERS = 6;

let loopDetectionEnabled = true;
let gitProtectionEnabled = true;
let allowModelFallback = true;
let earlyReturnDetectionEnabled = true;
let earlyReturnMaxSteers = DEFAULT_EARLY_RETURN_MAX_STEERS;

/** Whether the loop guard blocks repeating tool-call cycles. */
export function isLoopDetectionEnabled(): boolean { return loopDetectionEnabled; }
/** Set whether the loop guard is active for subagents started after this. */
export function setLoopDetectionEnabled(b: boolean): void { loopDetectionEnabled = b; }

/** Whether subagents are blocked from git writes (read-only whitelist only). */
export function isGitProtectionEnabled(): boolean { return gitProtectionEnabled; }
/** Set whether the git guard is active for subagents started after this. */
export function setGitProtectionEnabled(b: boolean): void { gitProtectionEnabled = b; }

/** Whether an agent's frontmatter-pinned model may be switched away from. */
export function isAllowModelFallback(): boolean { return allowModelFallback; }
/** Set whether agent model switching is allowed (false = frontmatter model is a hard lock). */
export function setAllowModelFallback(b: boolean): void { allowModelFallback = b; }

/** Ceiling for the early-return auto-steer cap — anything beyond this is a hand-edit error. */
const EARLY_RETURN_MAX_STEERS_CEILING = 20;

/** Whether the subagent early-return gate is active.
 *
 * `SUBAGENTS_EARLY_RETURN_DISABLED=1` で強制 OFF（設定より優先）。テスト実行時に
 * 既定 true のゲートが拾えないよう、テスト側はこの環境変数で一律無効化する —
 * 開発機の実 `~/.pi/agent/subagents.json` にある `systemOne`（実ポート）を拾って
 * 未モックの resume が走る事故（print-mode / notification-full-result が落ちる）を
 * 根元で断つ。早帰り挙動自体を試すテストは `setEarlyReturnDetectionEnabled(true)` で
 * 明示的に立て直す。 */
export function isEarlyReturnDetectionEnabled(): boolean {
  if (process.env.SUBAGENTS_EARLY_RETURN_DISABLED === "1") return false;
  return earlyReturnDetectionEnabled;
}
/** Set whether the subagent early-return gate is active for agents finishing after this. */
export function setEarlyReturnDetectionEnabled(b: boolean): void { earlyReturnDetectionEnabled = b; }

/** Max automatic "continue" steers the early-return gate sends to one agent. */
export function getEarlyReturnMaxSteers(): number { return earlyReturnMaxSteers; }
/** Set the early-return auto-steer cap (1..{@link EARLY_RETURN_MAX_STEERS_CEILING}). */
export function setEarlyReturnMaxSteers(n: number): void {
  if (Number.isInteger(n) && n >= 1 && n <= EARLY_RETURN_MAX_STEERS_CEILING) earlyReturnMaxSteers = n;
}

// Sanity ceilings — prevent hand-edited configs from asking for values that
// make no operational sense (e.g. 1e6 concurrent subagents). Permissive enough
// that any realistic power-user setting passes through.
const MAX_CONCURRENT_CEILING = 1024;
const MAX_TURNS_CEILING = 10_000;
const GRACE_TURNS_CEILING = 1_000;
const SUBAGENT_DEPTH_CEILING = 16;

/**
 * Sanitize the `systemOne` block. Accepts both `apiKey` and `api_key` spellings
 * (users copying the Magic Context config may use either). Any field that fails
 * validation is dropped, so a half-configured block simply disables the
 * classifier and the gate fails open — it never sends a request with a garbage
 * endpoint or a non-numeric timeout.
 */
function sanitizeSystemOne(raw: unknown): SystemOneConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const out: SystemOneConfig = {};
  if (typeof r.endpoint === "string" && /^https?:\/\/\S+/.test(r.endpoint.trim())) {
    out.endpoint = r.endpoint.trim();
  }
  if (typeof r.model === "string" && r.model.trim()) out.model = r.model.trim();
  const key = typeof r.apiKey === "string" && r.apiKey.trim()
    ? r.apiKey.trim()
    : typeof r.api_key === "string" && r.api_key.trim()
    ? r.api_key.trim()
    : undefined;
  if (key) out.apiKey = key;
  if (
    Number.isInteger(r.timeoutMs) &&
    (r.timeoutMs as number) >= SYSTEM_ONE_TIMEOUT_MS_FLOOR &&
    (r.timeoutMs as number) <= SYSTEM_ONE_TIMEOUT_MS_CEILING
  ) {
    out.timeoutMs = r.timeoutMs as number;
  }
  // An endpoint + model pair is the minimum for the classifier to be usable.
  // Without either, getSystemOneConfig() still returns the object but the client
  // refuses to send (fail-open) — keeping the "configured but incomplete" signal
  // distinguishable from "not configured at all".
  return out;
}

/** Drop fields that don't match the expected shape. Silent — garbage becomes absent. */
function sanitize(raw: unknown): SubagentsSettings {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const out: SubagentsSettings = {};
  if (
    Number.isInteger(r.maxConcurrent) &&
    (r.maxConcurrent as number) >= 1 &&
    (r.maxConcurrent as number) <= MAX_CONCURRENT_CEILING
  ) {
    out.maxConcurrent = r.maxConcurrent as number;
  }
  if (
    Number.isInteger(r.defaultMaxTurns) &&
    (r.defaultMaxTurns as number) >= 0 &&
    (r.defaultMaxTurns as number) <= MAX_TURNS_CEILING
  ) {
    out.defaultMaxTurns = r.defaultMaxTurns as number;
  }
  if (
    Number.isInteger(r.graceTurns) &&
    (r.graceTurns as number) >= 1 &&
    (r.graceTurns as number) <= GRACE_TURNS_CEILING
  ) {
    out.graceTurns = r.graceTurns as number;
  }
  if (
    Number.isInteger(r.maxSubagentDepth) &&
    (r.maxSubagentDepth as number) >= 0 &&
    (r.maxSubagentDepth as number) <= SUBAGENT_DEPTH_CEILING
  ) {
    out.maxSubagentDepth = r.maxSubagentDepth as number;
  }
  if (typeof r.defaultJoinMode === "string" && VALID_JOIN_MODES.has(r.defaultJoinMode)) {
    out.defaultJoinMode = r.defaultJoinMode as JoinMode;
  }
  if (typeof r.schedulingEnabled === "boolean") {
    out.schedulingEnabled = r.schedulingEnabled;
  }
  if (typeof r.scopeModels === "boolean") {
    out.scopeModels = r.scopeModels;
  }
  if (typeof r.strictAgentFiles === "boolean") {
    out.strictAgentFiles = r.strictAgentFiles;
  }
  if (typeof r.disableDefaultAgents === "boolean") {
    out.disableDefaultAgents = r.disableDefaultAgents;
  }
  if (typeof r.toolDescriptionMode === "string" && VALID_TOOL_DESCRIPTION_MODES.has(r.toolDescriptionMode)) {
    out.toolDescriptionMode = r.toolDescriptionMode as ToolDescriptionMode;
  }
  if (typeof r.fleetView === "boolean") {
    out.fleetView = r.fleetView;
  }
  // Was a boolean before the `model` mode existed. A hand-written or
  // previously-written `true` means "on", which is now the default `model`.
  if (typeof r.agentMentions === "boolean") {
    out.agentMentions = r.agentMentions ? "model" : "off";
  } else if (typeof r.agentMentions === "string" && VALID_AGENT_MENTION_MODES.has(r.agentMentions)) {
    out.agentMentions = r.agentMentions as AgentMentionMode;
  }
  if (typeof r.rememberAgents === "boolean") {
    out.rememberAgents = r.rememberAgents;
  }
  if (typeof r.widgetMode === "string" && VALID_WIDGET_MODES.has(r.widgetMode)) {
    out.widgetMode = r.widgetMode as WidgetMode;
  }
  if (typeof r.outputTranscript === "boolean") {
    out.outputTranscript = r.outputTranscript;
  }
  if (typeof r.worktreeIsolation === "boolean") {
    out.worktreeIsolation = r.worktreeIsolation;
  }
  if (typeof r.reportUsage === "boolean") {
    out.reportUsage = r.reportUsage;
  }
  if (typeof r.showCost === "boolean") {
    out.showCost = r.showCost;
  }
  if (typeof r.showModel === "boolean") {
    out.showModel = r.showModel;
  }
  if (typeof r.viewerMarkdown === "string" && VALID_VIEWER_MARKDOWN_MODES.has(r.viewerMarkdown)) {
    out.viewerMarkdown = r.viewerMarkdown as ViewerMarkdownMode;
  }
  if (typeof r.resultDisplay === "string" && VALID_RESULT_DISPLAY_MODES.has(r.resultDisplay)) {
    out.resultDisplay = r.resultDisplay as ResultDisplayMode;
  }
  if (typeof r.loopDetectionEnabled === "boolean") {
    out.loopDetectionEnabled = r.loopDetectionEnabled;
  }
  if (typeof r.gitProtectionEnabled === "boolean") {
    out.gitProtectionEnabled = r.gitProtectionEnabled;
  }
  if (typeof r.allowModelFallback === "boolean") {
    out.allowModelFallback = r.allowModelFallback;
  }
  if (typeof r.earlyReturnDetectionEnabled === "boolean") {
    out.earlyReturnDetectionEnabled = r.earlyReturnDetectionEnabled;
  }
  if (
    Number.isInteger(r.earlyReturnMaxSteers) &&
    (r.earlyReturnMaxSteers as number) >= 1 &&
    (r.earlyReturnMaxSteers as number) <= EARLY_RETURN_MAX_STEERS_CEILING
  ) {
    out.earlyReturnMaxSteers = r.earlyReturnMaxSteers as number;
  }
  out.systemOne = sanitizeSystemOne(r.systemOne);
  // Never materialize an absent systemOne as an explicit `undefined` key: a
  // project file without a systemOne block would otherwise override — and erase
  // — the global file's block during loadSettings' `{...global, ...project}`
  // merge, since an own-key undefined spreads over a defined value. Deleting it
  // keeps "not configured here" meaning "inherit", which is what lets a global
  // classifier config apply to every project that does not override it.
  if (out.systemOne === undefined) delete out.systemOne;
  if (typeof r.workflowsEnabled === "boolean") {
    out.workflowsEnabled = r.workflowsEnabled;
  }
  if (r.fallbackSubagent === false) {
    // The only non-string spelling worth accepting: a boolean would otherwise be
    // dropped, silently leaving the PERMISSIVE default in place. Every string is
    // an agent name except the `none` sentinel, which the resolver recognizes —
    // so a mistaken "off" fails loudly at dispatch instead of meaning something
    // different here than it does there.
    out.fallbackSubagent = NO_FALLBACK;
  } else if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
    out.fallbackSubagent = r.fallbackSubagent.trim();
  }
  return out;
}

function globalPath(): string {
  return join(getAgentDir(), "subagents.json");
}

/**
 * True when `<cwd>/.pi` IS the global agent dir's own parent (`~/.pi`), i.e.
 * the user ran pi from their home directory. `projectPath(cwd)` then returns
 * `~/.pi/subagents.json`, which is not a project-scoped file but another file
 * sitting next to the global one — and because project values override global
 * ones on load, a stale write there silently shadows every manual default in
 * `<agentDir>/subagents.json`. `rememberAgents: false` left in that spot is
 * exactly how every subagent ended up on `SessionManager.inMemory()`:
 * records with no `sessionFile`, hence no way back to their transcripts.
 *
 * Only this exact identity counts: a real project's `.pi` (or any other
 * directory) keeps its own file. Compared case-insensitively after
 * normalization because Windows paths differ in case by origin.
 */
function isGlobalPiRoot(cwd: string): boolean {
  try {
    return resolve(cwd, ".pi").toLowerCase() === resolve(getAgentDir(), "..").toLowerCase();
  } catch {
    // getAgentDir() throwing here is unreachable in practice; if it ever
    // happens, treating the cwd as a project is the historical behaviour.
    return false;
  }
}

function projectPath(cwd: string): string {
  return join(cwd, ".pi", "subagents.json");
}

/**
 * Read a settings file. Missing file is silent (returns `{}`). A file that
 * exists but can't be parsed emits a warning to stderr so users aren't
 * silently reverted to defaults — and still returns `{}` so startup proceeds.
 */
function readSettingsFile(path: string): SubagentsSettings {
  if (!existsSync(path)) return {};
  try {
    return sanitize(JSON.parse(readFileSync(path, "utf-8")));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[pi-subagents] Ignoring malformed settings at ${path}: ${reason}`);
    return {};
  }
}

/**
 * Load merged settings: global provides defaults, project overrides.
 *
 * A cwd whose `.pi` is the global agent dir's parent (running pi from `~`) is
 * not a project: it has no project file of its own, and reading one there
 * would let a leftover file override the user's global defaults — see
 * {@link isGlobalPiRoot}. In that case global is the only scope.
 */
export function loadSettings(cwd: string = process.cwd()): SubagentsSettings {
  if (isGlobalPiRoot(cwd)) return readSettingsFile(globalPath());
  return { ...readSettingsFile(globalPath()), ...readSettingsFile(projectPath(cwd)) };
}

/**
 * Write settings, normally to the project file. The one exception is the
 * home-directory case {@link isGlobalPiRoot} covers: a "project" file at
 * `~/.pi/subagents.json` is a shadow of the global one, so a save made from
 * there goes to `<agentDir>/subagents.json` instead — otherwise the next load
 * would read it straight back as an override.
 */
export function saveSettings(s: SubagentsSettings, cwd: string = process.cwd()): boolean {
  const path = isGlobalPiRoot(cwd) ? globalPath() : projectPath(cwd);
  try {
    mkdirSync(dirname(path), { recursive: true });
    // Preserve an on-disk `systemOne` block that the caller did not explicitly
    // include, so a partial save (e.g. `saveSettings({ loopDetectionEnabled: false })`)
    // can never erase the user's hand-edited endpoint/apiKey. Only a caller that
    // explicitly passes a `systemOne` key (present, even if sanitized to
    // undefined = "remove it") overrides what is on disk. Scoped to systemOne
    // on purpose: every other field stays "caller's snapshot wins", so an absent
    // field (the caller's "use default" signal) still drops out of the file.
    const existing = readSettingsFile(path);
    const merged = "systemOne" in s ? s : { ...s, systemOne: existing.systemOne };
    writeFileSync(path, JSON.stringify(merged, null, 2), "utf-8");
    return true;
  } catch {
    return false;
  }
}

/** Apply persisted settings to the in-memory state via caller-supplied setters. */
export function applySettings(s: SubagentsSettings, appliers: SettingsAppliers): void {
  if (typeof s.maxConcurrent === "number") appliers.setMaxConcurrent(s.maxConcurrent);
  if (typeof s.defaultMaxTurns === "number") appliers.setDefaultMaxTurns(s.defaultMaxTurns);
  if (typeof s.graceTurns === "number") appliers.setGraceTurns(s.graceTurns);
  if (typeof s.maxSubagentDepth === "number") appliers.setMaxSubagentDepth(s.maxSubagentDepth);
  if (typeof s.fallbackSubagent === "string") appliers.setFallbackSubagent(s.fallbackSubagent);
  if (s.defaultJoinMode) appliers.setDefaultJoinMode(s.defaultJoinMode);
  if (typeof s.schedulingEnabled === "boolean") appliers.setSchedulingEnabled(s.schedulingEnabled);
  if (typeof s.scopeModels === "boolean") appliers.setScopeModels(s.scopeModels);
  if (typeof s.strictAgentFiles === "boolean") appliers.setStrictAgentFiles(s.strictAgentFiles);
  if (typeof s.disableDefaultAgents === "boolean") appliers.setDisableDefaultAgents(s.disableDefaultAgents);
  if (s.toolDescriptionMode) appliers.setToolDescriptionMode(s.toolDescriptionMode);
  if (typeof s.fleetView === "boolean") appliers.setFleetView(s.fleetView);
  if (s.agentMentions) appliers.setAgentMentions(s.agentMentions);
  if (typeof s.rememberAgents === "boolean") appliers.setRememberAgents(s.rememberAgents);
  if (s.widgetMode) appliers.setWidgetMode(s.widgetMode);
  if (typeof s.outputTranscript === "boolean") appliers.setOutputTranscript(s.outputTranscript);
  if (typeof s.worktreeIsolation === "boolean") appliers.setWorktreeIsolation(s.worktreeIsolation);
  if (typeof s.reportUsage === "boolean") appliers.setReportUsage(s.reportUsage);
  if (typeof s.showCost === "boolean") appliers.setShowCost(s.showCost);
  if (typeof s.showModel === "boolean") appliers.setShowModel(s.showModel);
  if (s.viewerMarkdown) appliers.setViewerMarkdown(s.viewerMarkdown);
  if (s.resultDisplay) appliers.setResultDisplay(s.resultDisplay);
  if (typeof s.workflowsEnabled === "boolean") appliers.setWorkflowsEnabled(s.workflowsEnabled);
  if (typeof s.loopDetectionEnabled === "boolean") appliers.setLoopDetectionEnabled(s.loopDetectionEnabled);
  if (typeof s.gitProtectionEnabled === "boolean") appliers.setGitProtectionEnabled(s.gitProtectionEnabled);
  if (typeof s.allowModelFallback === "boolean") appliers.setAllowModelFallback(s.allowModelFallback);
  if (typeof s.earlyReturnDetectionEnabled === "boolean") appliers.setEarlyReturnDetectionEnabled(s.earlyReturnDetectionEnabled);
  if (typeof s.earlyReturnMaxSteers === "number") appliers.setEarlyReturnMaxSteers(s.earlyReturnMaxSteers);
  // Unconditional (no `if (s.systemOne)` guard): when a settings file removes the
  // block, in-memory config must clear too — otherwise a once-configured
  // classifier would stay live in memory after its config was deleted, reading a
  // stale endpoint/key until the next reload. `loadSettings` merges
  // `{...global, ...project}`, where a project file with no `systemOne` key
  // inherits the global block — so a genuinely-absent block only reaches here
  // when neither scope defines one, which is exactly when it should be cleared.
  appliers.setSystemOneConfig(s.systemOne);
}

/**
 * Format the user-facing toast for a settings mutation. Pure function —
 * routes the success/failure of `saveSettings` into the right message + level
 * so the UI layer (index.ts) stays a thin wire between input and notification.
 */
export function persistToastFor(
  successMsg: string,
  persisted: boolean,
): { message: string; level: "info" | "warning" } {
  return persisted
    ? { message: successMsg, level: "info" }
    : { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
}

/**
 * Load merged settings, apply them to in-memory state, and emit the
 * `subagents:settings_loaded` lifecycle event. Returns the loaded settings so
 * callers can log/inspect. Extension init wires this once.
 */
export function applyAndEmitLoaded(
  appliers: SettingsAppliers,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): SubagentsSettings {
  const settings = loadSettings(cwd);
  applySettings(settings, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

/**
 * Persist a settings snapshot, emit the `subagents:settings_changed` event
 * (regardless of persist outcome so listeners see the in-memory change), and
 * return the toast the UI should display. Event payload carries the `persisted`
 * flag so listeners can react to write failures.
 */
export function saveAndEmitChanged(
  snapshot: SubagentsSettings,
  successMsg: string,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): { message: string; level: "info" | "warning" } {
  const persisted = saveSettings(snapshot, cwd);
  emit("subagents:settings_changed", { settings: snapshot, persisted });
  return persistToastFor(successMsg, persisted);
}
