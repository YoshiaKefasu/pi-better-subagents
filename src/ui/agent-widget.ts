/**
 * agent-widget.ts — Persistent widget showing running/completed agents above the editor.
 *
 * Displays a tree of agents with animated spinners, live stats, and activity descriptions.
 * Uses the callback form of setWidget for themed rendering.
 */

import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { renderAgentNameLabel, renderAgentNamePlain } from "../agent-color.js";
import { type AgentManager, isTopLevelAgent } from "../agent-manager.js";
import { getConfig } from "../agent-types.js";
import type { AgentInvocation, AgentRecord, SubagentType, WidgetMode } from "../types.js";
import { getLifetimeCost, getLifetimeTotal, getSessionContextPercent, type LifetimeUsage, type SessionLike } from "../usage.js";

// ---- Constants ----

/** Maximum number of rendered lines before overflow collapse kicks in. */
const MAX_WIDGET_LINES = 12;

/** Braille spinner frames for animated running indicator. */
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Statuses that indicate an error/non-success outcome (used for linger behavior and icon rendering). */
export const ERROR_STATUSES = new Set(["error", "aborted", "steered", "stopped"]);

/** Tool name → human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
  read: "reading",
  bash: "running command",
  edit: "editing",
  write: "writing",
  grep: "searching",
  find: "finding files",
  ls: "listing",
};

// ---- Types ----

export type Theme = {
  fg(color: string, text: string): string;
  bold(text: string): string;
  /**
   * Present on pi's real theme. Used to paint the selected row's highlight:
   * the theme's `selectedBg` token behind the ordinary text color. Optional so
   * a plain `{ fg, bold }` test theme still typechecks — without it the
   * highlight falls back to inverse video, or to no highlight at all.
   */
  getBgAnsi?(color: string): string;
  inverse?(text: string): string;
};

export type UICtx = {
  setStatus(key: string, text: string | undefined): void;
  setWidget(
    key: string,
    content: undefined | ((tui: any, theme: Theme) => { render(): string[]; invalidate(): void }),
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
};

/** Per-agent live activity state. */
export interface AgentActivity {
  activeTools: Map<string, string>;
  toolUses: number;
  responseText: string;
  /** Streaming thinking text, cleared once visible response text begins. Optional so partial activity snapshots (tests, disk restores) stay valid. */
  thinkingText?: string;
  session?: SessionLike;
  /** Current turn count. */
  turnCount: number;
  /** Effective max turns for this agent (undefined = unlimited). */
  maxTurns?: number;
}

/** Metadata attached to Agent tool results for custom rendering. */
export interface AgentDetails {
  displayName: string;
  description: string;
  subagentType: string;
  toolUses: number;
  tokens: string;
  durationMs: number;
  status: "queued" | "running" | "completed" | "steered" | "aborted" | "stopped" | "error" | "background";
  /** Human-readable description of what the agent is currently doing. */
  activity?: string;
  /** Current spinner frame index (for animated running indicator). */
  spinnerFrame?: number;
  /** Short label for the model the run used, e.g. "haiku 4.5". */
  modelName?: string;
  /** Notable config tags (e.g. ["thinking: high", "isolated"]). */
  tags?: string[];
  /** Current turn count. */
  turnCount?: number;
  /** Effective max turns (undefined = unlimited). */
  maxTurns?: number;
  /** Estimated cost in USD; 0 when the model has no pricing data. */
  cost?: number;
  agentId?: string;
  error?: string;
}

// ---- Formatting helpers ----

/** Apply foreground styling while restoring it after nested foreground/full ANSI resets. */
export function fgPreservingNestedStyles(theme: Theme, color: string, text: string): string {
  const styledEmpty = theme.fg(color, "");
  const styleStart = styledEmpty.replace(/\u001b\[(?:0|39)m/g, "");
  return theme.fg(color, text.replace(/\u001b\[(?:0|39)m/g, reset => `${reset}${styleStart}`));
}

/** Close an ANSI background set by `theme.getBgAnsi(...)` (reset-background, keeps foreground). */
const _BG_RESET = "\u001b[49m";

/**
 * Paint `text` as the selected row: the theme's `selectedBg` behind the text
 * as passed in (callers hand it already in the text color, so the same color
 * that reads on the terminal background reads on `selectedBg`). Selection is
 * the only thing that gets a background here — an unselected row is plain
 * text — so the highlighted row reads as the one the arrow keys are on.
 *
 * Falls back to inverse video when the theme has no background-token accessor
 * — or when that accessor reports the bare background-reset (`\u001b[49m`, a
 * no-op on such a terminal, i.e. it has no real selection background) — so a
 * test theme without one still shows *something*; a theme with neither returns
 * `text` unchanged.
 */
export function highlightSelected(theme: Theme, text: string): string {
  return renderAgentNameLabel(text, "orange", theme, { bold: true });
}

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

/**
 * Format a cost as `~$0.0042`, or "" when there is nothing to show.
 *
 * The tilde is load-bearing: this is pi's own estimate from the model's listed
 * rates, not a billed figure, and the surfaces that print it sit next to token
 * counts that ARE exact.
 *
 * Nothing is printed for zero, which is also what a model with no pricing data
 * reports: `$0.00` beside a local model's tokens would claim its cost was
 * measured and found to be nothing, rather than never measured at all. For the
 * same reason a real cost too small for four decimals reads `<$0.0001` — it was
 * measured, and rounding it to `~$0.0000` would say the opposite.
 */
export function formatCost(cost: number): string {
  if (!(cost > 0)) return "";                     // also catches NaN
  if (cost < 0.0001) return "<$0.0001";
  if (cost >= 1) return `~$${cost.toFixed(2)}`;
  // Under a dollar: cents at minimum, four decimals at most, nothing trailing.
  // Most single runs land between a tenth of a cent and a dime, where rounding
  // to cents would collapse a 4x difference in spend into the same figure.
  const rounded = Number(cost.toFixed(4));
  const decimals = (String(rounded).split(".")[1] ?? "").length;
  return `~$${rounded.toFixed(Math.max(2, decimals))}`;
}

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Thresholds for percent: <70% dim, 70–85% warning, ≥85% error.
 * Compaction count rendered as `⇊N` in dim.
 *
 *   "12.3k token"               — no annotations
 *   "12.3k token (45%)"         — percent only
 *   "12.3k token (⇊2)"          — compactions only (e.g. right after compact)
 *   "12.3k token (45% · ⇊2)"    — both
 */
export function formatSessionTokens(
  tokens: number,
  percent: number | null,
  theme: Theme,
  compactions = 0,
): string {
  const tokenStr = formatTokens(tokens);
  const annot: string[] = [];
  if (percent !== null) {
    const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(percent)}%`));
  }
  if (compactions > 0) {
    annot.push(theme.fg("dim", `⇊${compactions}`));
  }
  if (annot.length === 0) return tokenStr;
  return `${tokenStr} (${annot.join(" · ")})`;
}

/** Format turn count with optional max limit: "↻5≤30" or "↻5". */
export function formatTurns(turnCount: number, maxTurns?: number | null): string {
  return maxTurns != null ? `↻${turnCount}≤${maxTurns}` : `↻${turnCount}`;
}

/** Format milliseconds as human-readable duration. */
export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Format duration from start/completed timestamps. */
export function formatDuration(startedAt: number, completedAt?: number): string {
  if (completedAt) return formatMs(completedAt - startedAt);
  return `${formatMs(Date.now() - startedAt)} (running)`;
}

/** Get display name for any agent type (built-in or custom). */
export function getDisplayName(type: SubagentType): string {
  return getConfig(type).displayName;
}

/** Short label for prompt mode: "twin" for append, nothing for replace (the default). */
export function getPromptModeLabel(type: SubagentType): string | undefined {
  const config = getConfig(type);
  return config.promptMode === "append" ? "twin" : undefined;
}

/**
 * Mode label is not included — callers add it where they want it.
 *
 * Both model forms come back so each surface can pick by width; the
 * "(asked X)" annotation is applied here rather than by callers, so a value the
 * spawn did not honor cannot be rendered as though it had been (#182).
 */
export function buildInvocationTags(
  invocation: AgentInvocation | undefined,
): { modelName?: string; modelId?: string; tags: string[] } {
  const tags: string[] = [];
  if (!invocation) return { tags };
  const asked = (value: string | undefined, requested: string | undefined): string | undefined =>
    value && requested && requested !== value ? `${value} (asked ${requested})` : value;
  const thinking = asked(invocation.thinking, invocation.requestedThinking);
  if (thinking) tags.push(`thinking: ${thinking}`);
  if (invocation.isolated) tags.push("isolated");
  if (invocation.isolation === "worktree") tags.push("worktree");
  if (invocation.inheritContext) tags.push("inherit context");
  if (invocation.maxTurns != null) tags.push(`max turns: ${invocation.maxTurns}`);
  return {
    modelName: asked(invocation.modelName, invocation.requestedModel),
    modelId: asked(invocation.modelId, invocation.requestedModel),
    tags,
  };
}

/** Truncate text to a single line, max `len` chars, keeping the head. */
export function truncateLine(text: string, len = 60): string {
  const line = text.split("\n").find(l => l.trim())?.trim() ?? "";
  if (line.length <= len) return line;
  return line.slice(0, len) + "…";
}

/**
 * Truncate text to a single line, max `maxLen` **columns**, keeping the **tail**.
 *
 * The streaming counterpart to `truncateLine`: while an agent is thinking or
 * answering, the newest characters land at the right edge, so a head-keeping cut
 * freezes the line on text that never changes and hides the stream. Keeping the
 * tail instead — `…` prefix, latest chars flush right — makes the line read as
 * live: each delta pushes the window left and the newest word is always on
 * screen.
 *
 * Reads the *last* non-empty line, since that is where multi-line streamed text
 * is currently growing. Widths are measured in terminal columns (a CJK char is
 * 2), matching the `truncateToWidth` clamp that later runs over the widget row —
 * cutting by character count would leave that clamp to swallow the newest wide
 * characters this exists to show.
 */
export function tailLine(text: string, maxLen = 60): string {
  const line = text.split("\n").filter(l => l.trim()).pop()?.trim() ?? "";
  if (visibleWidth(line) <= maxLen) return line;
  // Leave 1 column for the leading `…`, and slice from the *end* of the line so
  // what survives is its newest (rightmost) text. Slicing from column 0 instead
  // would take the head — the oldest characters — and cut the stream off at the
  // right edge, which is the exact failure this helper exists to prevent.
  const total = visibleWidth(line);
  const budget = Math.max(1, maxLen - 1);
  return "…" + sliceByColumn(line, Math.max(0, total - budget), budget, true);
}

/**
 * Build a human-readable activity string from currently-running tools, response
 * text, or — before any text streams — the model's thinking.
 *
 * Priority: active tools > response text > thinking tail > "thinking…". The
 * thinking tail only surfaces while the model is reasoning and has emitted no
 * visible text yet, which is exactly the window a bare "thinking…" used to
 * leave opaque.
 *
 * `maxWidth` caps the streamed response / thinking line; callers with a wide
 * surface (the conversation viewer) pass their content width so reasoning isn't
 * cut to the widget's default 60 chars on an otherwise roomy terminal. Streamed
 * text keeps its **tail** (`tailLine`), so the newest characters stay visible
 * while the line streams.
 */
export function describeActivity(
  activeTools: Map<string, string>,
  responseText?: string,
  thinkingText?: string,
  maxWidth?: number,
): string {
  if (activeTools.size > 0) {
    const groups = new Map<string, number>();
    for (const toolName of activeTools.values()) {
      const action = TOOL_DISPLAY[toolName] ?? toolName;
      groups.set(action, (groups.get(action) ?? 0) + 1);
    }

    const parts: string[] = [];
    for (const [action, count] of groups) {
      if (count > 1) {
        parts.push(`${action} ${count} ${action === "searching" ? "patterns" : "files"}`);
      } else {
        parts.push(action);
      }
    }
    return parts.join(", ") + "…";
  }

  // No tools active — show the tail of the response text if available
  if (responseText && responseText.trim().length > 0) {
    return tailLine(responseText, maxWidth);
  }

  // Still reasoning, nothing visible yet — show the tail of the latest thinking
  // line, so the newest reasoning characters stay on screen as they stream in.
  if (thinkingText && thinkingText.trim().length > 0) {
    return tailLine(thinkingText, maxWidth);
  }

  return "thinking…";
}

// ---- Widget manager ----

export class AgentWidget {
  private uiCtx: UICtx | undefined;
  private widgetInterval: ReturnType<typeof setInterval> | undefined;
  /** Tracks how many turns each finished agent has survived. Key: agent ID, Value: turns since finished. */
  private finishedTurnAge = new Map<string, number>();
  /** How many extra turns errors/aborted agents linger (completed agents clear after 1 turn). */
  private static readonly ERROR_LINGER_TURNS = 2;

  /** Whether the fleet list's selection is active (arrow keys are on the widget). */
  private selectionActive = false;
  /** Which roster row the selection is on: 0 = the Main Agent heading, 1..N = subagents. */
  private selectedIndex = 0;

  /** Whether the widget callback is currently registered with the TUI. */
  private widgetRegistered = false;
  /** Cached TUI reference from widget factory callback, used for requestRender(). */
  private tui: any | undefined;
  /** Last status bar text, used to avoid redundant setStatus calls. */
  private lastStatusText: string | undefined;

  constructor(
    private manager: AgentManager,
    private agentActivity: Map<string, AgentActivity>,
    /**
     * Read live at render time. Selects which agents the widget shows — see
     * `WidgetMode`. Defaults to `"all"` when a caller supplies no policy; the
     * extension supplies one defaulting to `"background"`.
     */
    private mode: () => WidgetMode = () => "all",
    /**
     * Read live at render time, like `mode`. Whether running agents show an
     * estimated cost beside their token count. Defaults to off — the extension
     * supplies the user's `showCost` setting.
     */
    private showCost: () => boolean = () => false,
    /**
     * Read live at render time, like `mode`. Whether running agents name the
     * model driving them and the thinking level it is running at. Defaults to
     * off — the extension supplies the user's `showModel` setting — because the
     * row is already dense and the same pair is on the tool result and in the
     * conversation viewer unconditionally.
     */
    private showModel: () => boolean = () => false,
  ) {}

  /**
   * Agents eligible for the widget, per the current `WidgetMode`:
   *   - `off`: none (the widget's existing empty-state path hides it entirely).
   *   - `background`: drop only agents *known* to be foreground
   *     (`isBackground === false`); keep everything else — background, queued,
   *     scheduled, or RPC-spawned (`undefined`). Keying off the `isBackground`
   *     record flag rather than the UI-only `invocation` snapshot (which only the
   *     Agent-tool path sets), and excluding rather than allow-listing, means
   *     only proven-foreground runs drop out — nothing else silently vanishes.
   *   - `all`: every agent.
   */
  private widgetAgents() {
    const all = this.manager.listAgents().filter(isTopLevelAgent);
    switch (this.mode()) {
      case "off": return [];
      case "background": return all.filter(a => a.isBackground !== false);
      default: return all;
    }
  }

  /** Set the UI context (grabbed from first tool execution). */
  setUICtx(ctx: UICtx) {
    if (ctx !== this.uiCtx) {
      // UICtx changed — the widget registered on the old context is gone.
      // Force re-registration on next update().
      this.uiCtx = ctx;
      this.widgetRegistered = false;
      this.tui = undefined;
      this.lastStatusText = undefined;
    }
  }

  /**
   * Called on each new turn (tool_execution_start).
   * Ages finished agents and clears those that have lingered long enough.
   */
  onTurnStart() {
    // Age all finished agents
    for (const [id, age] of this.finishedTurnAge) {
      this.finishedTurnAge.set(id, age + 1);
    }
    // Trigger a widget refresh (will filter out expired agents)
    this.update();
  }

  /** Ensure the widget update timer is running. */
  ensureTimer() {
    if (!this.widgetInterval) {
      this.widgetInterval = setInterval(() => this.update(), 80);
    }
  }

  /** Check if a finished agent should still be shown in the widget. */
  private shouldShowFinished(agentId: string, status: string): boolean {
    const age = this.finishedTurnAge.get(agentId) ?? 0;
    const maxAge = ERROR_STATUSES.has(status) ? AgentWidget.ERROR_LINGER_TURNS : 1;
    return age < maxAge;
  }

  /** Record an agent as finished (call when agent completes). */
  markFinished(agentId: string) {
    if (!this.finishedTurnAge.has(agentId)) {
      this.finishedTurnAge.set(agentId, 0);
    }
  }

  /**
   * Drop an agent's finished-age (call when a settled agent starts running
   * again, i.e. a background resume). markFinished only seeds an age it has not
   * seen before, so a resumed agent would otherwise keep the age from its
   * previous run — already past the linger limit, hiding the new run's
   * completion line entirely.
   */
  markRunning(agentId: string) {
    this.finishedTurnAge.delete(agentId);
  }

  /**
   * Reflect the fleet list's selection onto the widget. `index` 0 is the Main
   * Agent heading, 1..N are the subagents in `getSelectionRoster()` order —
   * the same rows the widget renders, so the highlight lands on a row that is
   * actually drawn. The fleet list calls this on every arrow move; the widget
   * only repaints.
   */
  setSelection(active: boolean, index: number): void {
    this.selectionActive = active;
    this.selectedIndex = index;
    this.tui?.requestRender();
  }

  /** Drop the selection when the fleet list deactivates (Esc / prompt focus). */
  clearSelection(): void {
    this.setSelection(false, 0);
  }

  /**
   * The agents the fleet list navigates, in the same order the widget renders
   * them: every top-level agent the current mode shows that is running, queued,
   * or a finished one still lingering, earliest-started first. The fleet list
   * renders none of these rows itself (it lives below the editor as a hint
   * line), so both sides read one list and the selected row's highlight and
   * the selected row are a 1:1 match.
   */
  getSelectionRoster() {
    return this.widgetAgents()
      .filter(a => a.status === "running"
        || (a.completedAt != null && this.shouldShowFinished(a.id, a.status)))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Render a finished agent line, given an already-styled name and mode tag. */
  private renderFinishedLine(a: { id: string; type: SubagentType; status: string; description: string; toolUses: number; startedAt: number; completedAt?: number; error?: string; lifetimeUsage?: LifetimeUsage }, name: string, modeTag: string, theme: Theme): string {
    const duration = formatMs((a.completedAt ?? Date.now()) - a.startedAt);

    let icon: string;
    let statusText: string;
    if (a.status === "completed") {
      icon = theme.fg("success", "✓");
      statusText = "";
    } else if (a.status === "steered") {
      icon = theme.fg("warning", "✓");
      statusText = theme.fg("warning", " (turn limit)");
    } else if (a.status === "stopped") {
      icon = theme.fg("dim", "■");
      statusText = theme.fg("dim", " stopped");
    } else if (a.status === "error") {
      icon = theme.fg("error", "✗");
      const errMsg = a.error ? `: ${a.error.slice(0, 60)}` : "";
      statusText = theme.fg("error", ` error${errMsg}`);
    } else {
      // aborted
      icon = theme.fg("error", "✗");
      statusText = theme.fg("warning", " aborted");
    }

    const parts: string[] = [];
    const activity = this.agentActivity.get(a.id);
    if (activity) parts.push(formatTurns(activity.turnCount, activity.maxTurns));
    if (a.toolUses > 0) parts.push(`${a.toolUses} tool use${a.toolUses === 1 ? "" : "s"}`);
    // From the record, not the activity tracker: that entry is deleted the
    // moment an agent finishes, and "what did it cost" is a question asked
    // about finished agents.
    const costText = this.showCost() ? formatCost(getLifetimeCost(a.lifetimeUsage)) : "";
    if (costText) parts.push(costText);
    parts.push(duration);

    return `${icon} ${name}${modeTag}  ${theme.fg("dim", a.description)} ${theme.fg("dim", "·")} ${theme.fg("dim", parts.join(" · "))}${statusText}`;
  }

  /**
   * Render one roster entry's row(s) at selection index `selIndex`. A running
   * agent is two lines (header + activity); queued and finished are one each.
   * The name is plain text when the row is unselected and gets the selectedBg
   * highlight when it is the one the arrow keys are on — the agent's own color
   * badge is gone, so selection is the only background on the widget.
   */
  private renderAgentRows(a: AgentRecord, selIndex: number, theme: Theme, truncate: (line: string) => string, maxActivityLen?: number): string[] {
    const selected = this.selectionActive && this.selectedIndex === selIndex;
    const modeLabel = getPromptModeLabel(a.type);
    const modeTag = modeLabel ? ` ${theme.fg("dim", `(${modeLabel})`)}` : "";

    const renderName = (bold: boolean): string => selected
      ? highlightSelected(theme, getDisplayName(a.type))
      : renderAgentNamePlain(a.type, theme, { bold, fallbackColor: a.status === "running" ? undefined : "dim" });

    if (a.status === "running") {
      const frame = SPINNER[Math.floor(Date.now() / 80) % SPINNER.length];
      const bg = this.agentActivity.get(a.id);
      const toolUses = bg?.toolUses ?? a.toolUses;
      // Spend comes from the record, never from the activity tracker — see the
      // note below; the record outlives the run and carries a nested child's.
      const tokens = getLifetimeTotal(a.lifetimeUsage);
      const contextPercent = getSessionContextPercent(bg?.session);
      const tokenText = tokens > 0 ? formatSessionTokens(tokens, contextPercent, theme, a.compactionCount) : "";
      const costText = this.showCost() ? formatCost(getLifetimeCost(a.lifetimeUsage)) : "";
      const elapsed = formatMs(Date.now() - a.startedAt);

      const parts: string[] = [];
      if (this.showModel()) {
        // Leading, and paired: a thinking level means nothing without the model
        // it applies to. Tags come from buildInvocationTags so the "(asked X)"
        // annotation survives.
        const { modelName, tags } = buildInvocationTags(a.invocation);
        if (modelName) parts.push(modelName);
        const thinkingTag = tags.find(tag => tag.startsWith("thinking: "));
        if (thinkingTag) parts.push(thinkingTag);
      }
      if (bg) parts.push(formatTurns(bg.turnCount, bg.maxTurns));
      if (toolUses > 0) parts.push(`${toolUses} tool use${toolUses === 1 ? "" : "s"}`);
      if (tokenText) parts.push(tokenText);
      if (costText) parts.push(costText);
      parts.push(elapsed);
      const statsText = parts.join(" · ");
      const activity = bg
        ? describeActivity(bg.activeTools, bg.responseText, bg.thinkingText, maxActivityLen)
        : "thinking…";

      return [
        truncate(theme.fg("dim", "├─") + ` ${theme.fg("accent", frame)} ${renderName(true)}${modeTag}  ${theme.fg("muted", a.description)} ${theme.fg("dim", "·")} ${fgPreservingNestedStyles(theme, "dim", statsText)}`),
        truncate(theme.fg("dim", "│  ") + theme.fg("dim", `  ↳  ${activity}`)),
      ];
    }

    if (a.status === "queued") {
      return [
        truncate(theme.fg("dim", "├─") + ` ${theme.fg("muted", "◦")} ${renderName(false)}${modeTag}  ${theme.fg("dim", a.description)}`),
      ];
    }

    // finished
    return [
      truncate(theme.fg("dim", "├─") + " " + this.renderFinishedLine(a, renderName(false), modeTag, theme)),
    ];
  }

  /**
   * Render the widget content. Called from the registered widget's render() callback,
   * reading live state each time instead of capturing it in a closure.
   */
  private renderWidget(tui: any, theme: Theme): string[] {
    // The roster the fleet list navigates: running + lingering-finished agents,
    // earliest-started first. The Main Agent heading is selection index 0; these
    // rows are 1..N. Queued agents are NOT navigable — they have no session to
    // open — so they render as one summary line below the roster, skipped by ↑↓.
    const roster = this.getSelectionRoster();
    const queued = this.widgetAgents().filter(a => a.status === "queued");

    const hasActive = roster.some(a => a.status === "running") || queued.length > 0;

    // Nothing to show — return empty (widget will be unregistered by update()).
    if (roster.length === 0 && queued.length === 0) return [];

    const w = tui.terminal.columns;
    const truncate = (line: string) => truncateToWidth(line, w);
    // The `↳ ` activity line's literal chrome — rail `│  ` + two spaces + arrow —
    // is 8 visible columns. Passing what's left to `describeActivity` lets the
    // streamed tail run out to the right edge instead of stopping at the default
    // 60 chars; `truncateToWidth` still trims the header line, which carries more
    // chrome, so this only ever widens what fits.
    const maxActivityLen = Math.max(0, w - 8);
    const headingColor = hasActive ? "accent" : "dim";
    const headingIcon = hasActive ? "•" : "○";

    // Main Agent heading — selection index 0. Selected = selectedBg highlight.
    const mainSelected = this.selectionActive && this.selectedIndex === 0;
    const mainLabel = mainSelected
      ? highlightSelected(theme, "Main Agent")
      : theme.fg(headingColor, theme.bold("Main Agent"));
    const lines: string[] = [truncate(theme.fg(headingColor, headingIcon) + " " + mainLabel)];

    // Each roster agent's row(s), with its selection index (1..N). A running
    // agent is two lines (header + activity); finished is one.
    const items: string[][] = roster.map((a, i) => this.renderAgentRows(a, i + 1, theme, truncate, maxActivityLen));

    // Queued agents collapse into one non-navigable summary line.
    const queuedLine = queued.length > 0
      ? truncate(theme.fg("dim", "├─") + ` ${theme.fg("muted", "◦")} ${theme.fg("dim", `${queued.length} queued`)}`)
      : undefined;

    // Assemble with overflow cap (heading + overflow indicator = 2 reserved lines).
    const maxBody = MAX_WIDGET_LINES - 1; // heading takes 1 line
    const queuedReserve = queuedLine ? 1 : 0;
    const totalBody = items.reduce((n, it) => n + it.length, 0) + queuedReserve;

    if (totalBody <= maxBody) {
      // Everything fits — add all rows and close the tree on the last branch.
      for (const it of items) lines.push(...it);
      if (queuedLine) lines.push(queuedLine);
      this.closeTree(lines, queuedLine ? undefined : items[items.length - 1]);
    } else {
      // Overflow — the queued summary is reserved (always shown); the roster
      // fills the rest in startedAt order. Reserve 1 line for the overflow
      // indicator. When navigating, the window scrolls to keep the selected row
      // on screen, so the highlight never lands on a row that isn't drawn.
      let budget = maxBody - queuedReserve - 1;
      const selIdx = this.selectionActive && this.selectedIndex > 0
        ? Math.min(this.selectedIndex - 1, items.length - 1)
        : -1;
      // How many rows fit starting at `from`.
      const fitFrom = (from: number): number => {
        let used = 0;
        let count = 0;
        for (let i = from; i < items.length; i++) {
          if (used + items[i].length <= budget) { used += items[i].length; count++; }
          else break;
        }
        return count;
      };
      let start = 0;
      let shown = fitFrom(0);
      if (selIdx >= shown) {
        // The selected row fell below the top-filled window. Anchor upward from
        // the selected row instead: include it first, then pull in as many
        // earlier rows as the budget allows. Mixed row heights (a 2-line running
        // agent vs a 1-line finished one) make a head-based `selIdx - shown + 1`
        // unreliable — it can still land the selected row outside the window.
        let used = 0;
        start = selIdx;
        for (let i = selIdx; i >= 0; i--) {
          if (used + items[i].length <= budget) { used += items[i].length; start = i; }
          else break;
        }
        shown = fitFrom(start);
      }
      for (let i = start; i < start + shown; i++) lines.push(...items[i]);
      if (queuedLine) lines.push(queuedLine);
      this.closeTree(lines, queuedLine ? undefined : items[start + shown - 1]);

      // Overflow summary — count the roster agents that didn't render (above
      // and below the window) by status. Queued is never here: its reserved
      // summary line always renders, so it is never dropped.
      const dropped = roster.filter((_, i) => i < start || i >= start + shown);
      const droppedRunning = dropped.filter(a => a.status === "running").length;
      const droppedFinished = dropped.length - droppedRunning;
      const overflowParts: string[] = [];
      if (droppedRunning > 0) overflowParts.push(`${droppedRunning} running`);
      if (droppedFinished > 0) overflowParts.push(`${droppedFinished} finished`);
      const overflowText = overflowParts.join(", ");
      lines.push(truncate(theme.fg("dim", "╰─") + ` ${theme.fg("dim", `+${dropped.length} more (${overflowText})`)}`));
    }

    return lines;
  }

  /**
   * Close the tree on the last rendered branch: swap its `├─` for `╰─`, and if
   * the branch is a running agent's header + activity, drop the activity line's
   * `│` rail. `lastItem` is undefined when a queued summary line is last — that
   * line is a single row and is closed directly.
   */
  private closeTree(lines: string[], lastItem: string[] | undefined): void {
    if (lines.length < 2) return;
    const last = lines.length - 1;
    if (lastItem && lastItem.length === 2) {
      lines[last - 1] = lines[last - 1].replace("├─", "╰─");
      lines[last] = lines[last].replace("│  ", "   ");
    } else {
      lines[last] = lines[last].replace("├─", "╰─");
    }
  }

  /** Force an immediate widget update. */
  update() {
    if (!this.uiCtx) return;
    const allAgents = this.widgetAgents();

    // Lightweight existence checks — full categorization happens in renderWidget()
    let runningCount = 0;
    let queuedCount = 0;
    let hasFinished = false;
    for (const a of allAgents) {
      if (a.status === "running") { runningCount++; }
      else if (a.status === "queued") { queuedCount++; }
      else if (a.completedAt && this.shouldShowFinished(a.id, a.status)) { hasFinished = true; }
    }
    const hasActive = runningCount > 0 || queuedCount > 0;

    // Nothing to show — clear widget
    if (!hasActive && !hasFinished) {
      if (this.widgetRegistered) {
        this.uiCtx.setWidget("agents", undefined);
        this.widgetRegistered = false;
        this.tui = undefined;
      }
      if (this.lastStatusText !== undefined) {
        this.uiCtx.setStatus("subagents", undefined);
        this.lastStatusText = undefined;
      }
      if (this.widgetInterval) { clearInterval(this.widgetInterval); this.widgetInterval = undefined; }
      // Clean up stale entries
      for (const [id] of this.finishedTurnAge) {
        if (!allAgents.some(a => a.id === id)) this.finishedTurnAge.delete(id);
      }
      return;
    }

    // Status bar — only call setStatus when the text actually changes
    let newStatusText: string | undefined;
    if (hasActive) {
      const statusParts: string[] = [];
      if (runningCount > 0) statusParts.push(`${runningCount} running`);
      if (queuedCount > 0) statusParts.push(`${queuedCount} queued`);
      const total = runningCount + queuedCount;
      newStatusText = `${statusParts.join(", ")} agent${total === 1 ? "" : "s"}`;
    }
    if (newStatusText !== this.lastStatusText) {
      this.uiCtx.setStatus("subagents", newStatusText);
      this.lastStatusText = newStatusText;
    }

    // Spinner frame is time-derived at render (Date.now()/80), not a counter —
    // per-delta update() calls must not spin it at token speed.

    // Register widget callback once; subsequent updates use requestRender()
    // which re-invokes render() without replacing the component (avoids layout thrashing).
    if (!this.widgetRegistered) {
      this.uiCtx.setWidget("agents", (tui, theme) => {
        this.tui = tui;
        return {
          render: () => this.renderWidget(tui, theme),
          invalidate: () => {
            // Theme changed — force re-registration so factory captures fresh theme.
            this.widgetRegistered = false;
            this.tui = undefined;
          },
        };
      }, { placement: "aboveEditor" });
      this.widgetRegistered = true;
    } else {
      // Widget already registered — just request a re-render of existing components.
      this.tui?.requestRender();
    }
  }

  dispose() {
    if (this.widgetInterval) {
      clearInterval(this.widgetInterval);
      this.widgetInterval = undefined;
    }
    if (this.uiCtx) {
      this.uiCtx.setWidget("agents", undefined);
      this.uiCtx.setStatus("subagents", undefined);
    }
    this.widgetRegistered = false;
    this.tui = undefined;
    this.lastStatusText = undefined;
  }
}
