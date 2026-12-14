/**
 * pi-agents — A pi extension providing Claude Code-style autonomous sub-agents.
 *
 * Tools:
 *   Agent             — LLM-callable: spawn a sub-agent
 *   get_subagent_result  — LLM-callable: check background agent status/result
 *   steer_subagent       — LLM-callable: send a steering message to a running agent
 *
 * Commands:
 *   /agents                 — Interactive agent management menu
 */

import { closeSync, type Dirent, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { defineTool, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, getAgentDir, getSettingsListTheme, SessionManager } from "@earendil-works/pi-coding-agent";
import { Container, Key, matchesKey, type SettingItem, SettingsList, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import { abortable } from "./abortable.js";
import { hasAgentBadge, renderAgentName } from "./agent-color.js";
import { buildNewAgentFile, disableInContent, enableInContent, isEmptyStub, locateAgentFile, personalAgentsDir, projectAgentsDir, serializeAgentFile } from "./agent-file-toggle.js";
import { AgentManager, isTopLevelAgent } from "./agent-manager.js";
import { getAgentConversation, getDefaultMaxTurns, getGraceTurns, getRememberAgents, normalizeMaxTurns, resolveEffectiveMaxTurns, SUBAGENT_TOOL_NAMES, setDefaultMaxTurns, setGraceTurns, setRememberAgents, steerAgent } from "./agent-runner.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getAllTypes, getAvailableTypes, getConfig, getFallbackSubagent, isDefaultsDisabled, NO_FALLBACK, registerAgents, resolveSpawnType, resolveType, setDefaultsDisabled, setFallbackSubagent } from "./agent-types.js";
import { persistArchiveConfig } from "./archive-settings.js";
import { deliverAskUserAnswer, isAskUserWaiting } from "./ask-user.js";
import { inChildSessionContext } from "./child-context.js";
import { type RpcHandle, registerRpcHandlers } from "./cross-extension-rpc.js";
import { loadCustomAgents } from "./custom-agents.js";
import { buildEarlyReturnExhaustedNote, buildEmptyTurnExhaustedNote, bumpEarlyReturnSteers, bumpEmptyTurnSteers, EARLY_RETURN_STEER_PROMPT, EMPTY_TURN_CONSECUTIVE_CAP, EMPTY_TURN_TOTAL_CAP, judgeEarlyReturn, resetEmptyTurnStreak } from "./early-return-guard.js";
import { grantGitAllowance } from "./git-guard.js";
import { GroupJoinManager } from "./group-join.js";
import { applyResumeModel, buildResolvedModelAndFallbacks, guardModelLock, isolationParam, resolveAgentInvocationConfig, resolveChainModel } from "./invocation-config.js";
import { resetLoopGuard } from "./loop-guard.js";
import { describeMention, handleBase, isReservedHandle, parseMention, resolveHandleToType, stripAgentPrefix } from "./mention.js";
import { runMentionClone } from "./mention-clone.js";
import { parseModelChain } from "./model-fallback-chain.js";
import { describeModel, type ModelRegistry, resolveModel } from "./model-resolver.js";
import { checkModelScope, isScopeModelsEnabled, setScopeModelsEnabled } from "./model-scope.js";
import { buildTodosHeaderBlock, getUnfinishedTodos, resolveNestedTodoKey } from "./nested-todos.js";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "./nested-tools.js";
import { createOutputFilePath, ensureOutputFile, findOutputFile, getOutputTranscriptDefault, materializeSessionFromOutputFile, sessionTaskDir, setOutputTranscriptDefault, streamToOutputFile, writeInitialEntry } from "./output-file.js";
import { createQuestionComponent, isQuestionNotification } from "./question-box.js";
import { applyResultRange } from "./result-range.js";
import { buildRunningProgressBlock } from "./running-progress.js";
import { SubagentScheduler } from "./schedule.js";
import { resolveStorePath, ScheduleStore } from "./schedule-store.js";
import { ARCHIVE_DIR_NAME, archiveAgeMs, archiveSessions, DEFAULT_ARCHIVE_AGE_HOURS, DEFAULT_ARCHIVE_ENABLED, readArchiveConfig } from "./session-archive.js";
import { readSessionResultFromDisk } from "./session-result.js";
import { applyAndEmitLoaded, getEarlyReturnMaxSteers, isAllowModelFallback, isEarlyReturnDetectionEnabled, isGitProtectionEnabled, isLoopDetectionEnabled, loadSettings, type SubagentsSettings, saveAndEmitChanged, setAllowModelFallback, setEarlyReturnDetectionEnabled, setEarlyReturnMaxSteers, setGitProtectionEnabled, setLoopDetectionEnabled, setSystemOneConfig, type ToolDescriptionMode } from "./settings.js";
import { getStatusNote, partialOutputSuffix } from "./status-note.js";
import { type AgentConfig, type AgentInvocation, type AgentMentionMode, type AgentRecord, type JoinMode, type NotificationDetails, type ResultDisplayMode, type SubagentType, type ViewerMarkdownMode, type WidgetMode } from "./types.js";
import { createMentionProvider, mentionRoster, type TypeInfo } from "./ui/agent-mention.js";
import {
  type AgentActivity,
  type AgentDetails,
  AgentWidget,
  buildInvocationTags,
  fgPreservingNestedStyles,
  formatCost,
  formatDuration,
  formatMs,
  formatTokens,
  formatTurns,
  getDisplayName,
  getPromptModeLabel,
  SPINNER,
  type Theme,
  type UICtx,
} from "./ui/agent-widget.js";
import { FleetList, type FleetUICtx } from "./ui/fleet-list.js";
import { showSchedulesMenu } from "./ui/schedule-menu.js";
import { selectItem } from "./ui/select-item.js";
import { renderWorkflowCard, renderWorkflowEntryCard } from "./ui/workflow-card.js";
import { showWorkflowsMenu, type WorkflowMenuDeps } from "./ui/workflow-menu.js";
import { getLifetimeCost, getLifetimeTotal, getSessionContextPercent, type LifetimeUsage, PendingUsagePool, toReportedUsage } from "./usage.js";
import { decideWorkflowCollision, FOREIGN_WORKFLOW_TOOL_NAMES } from "./workflow/collisions.js";
import { WORKFLOW_ENTRY_TYPE, type WorkflowEntryData, workflowEntryData } from "./workflow/entry.js";
import { createWorkflowHost } from "./workflow/host.js";
import { appendJournal, readJournal, type WorkflowJournalEntry } from "./workflow/journal.js";
import { extractMeta, type WorkflowMeta, workflowCallName } from "./workflow/meta.js";
import { elapsedMs } from "./workflow/progress.js";
import { runWorkflow } from "./workflow/runtime.js";
import { resolveWorkflowScript } from "./workflow/saved.js";
import { completeWorkflowTask, createWorkflowTask, failWorkflowTask, formatWorkflowNotification, resolveResumeTarget, updateWorkflowProgressBatch, type WorkflowTask, workflowResultText, workflowRunId } from "./workflow/task.js";
import { fullWorkflowToolDescription } from "./workflow/tool-description.js";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "./worktree.js";

// ---- Shared helpers ----

/** Tool execute return value for a text response. */
function textResult(msg: string, details?: AgentDetails) {
  return { content: [{ type: "text" as const, text: msg }], details: details as any };
}

export function renderRunningAgentStatus(
  frame: string,
  statsText: string,
  activity: string,
  theme: Pick<Theme, "fg">,
): Container {
  const container = new Container();
  container.addChild(new Text(theme.fg("accent", frame) + (statsText ? " " + statsText : ""), 0, 0));
  container.addChild(new Text(theme.fg("dim", `  ⎿  ${activity}`), 0, 0));
  return container;
}

/** Format an agent's lifetime token total, or "" when zero. */
function formatLifetimeTokens(o: { lifetimeUsage: LifetimeUsage }): string {
  const t = getLifetimeTotal(o.lifetimeUsage);
  return t > 0 ? formatTokens(t) : "";
}

/**
 * Create an AgentActivity state and spawn callbacks for tracking tool usage.
 * Used by both the spawn path and the queue drain to avoid duplication.
 *
 * `onStreamUpdate` is the coalesced repaint hook: each streaming callback
 * invokes it so a registered surface (widget / conversation viewer) can
 * repaint on the delta instead of waiting for the 80ms poll. Callers that
 * pass nothing keep the poll-only behavior (no-op optional call).
 */
export function createActivityTracker(maxTurns?: number, onStreamUpdate?: () => void) {
  const state: AgentActivity = {
    activeTools: new Map(),
    toolUses: 0,
    turnCount: 1,
    maxTurns,
    responseText: "",
    thinkingText: "",
    session: undefined,
  };

  const callbacks = {
    onToolActivity: (activity: { type: "start" | "end"; toolName: string }) => {
      if (activity.type === "start") {
        state.activeTools.set(activity.toolName + "_" + Date.now(), activity.toolName);
        // A tool window supersedes whatever the model was streaming — the live
        // line is now the tool's name. Without clearing, a short response or
        // thinking line from before the call would stay parked in the tracker
        // and (after the tool ends) mask the *next* turn's reasoning stream,
        // which `describeActivity` reads as stale-but-truthy response text.
        state.responseText = "";
        state.thinkingText = "";
      } else {
        for (const [key, name] of state.activeTools) {
          if (name === activity.toolName) { state.activeTools.delete(key); break; }
        }
        state.toolUses++;
      }
      onStreamUpdate?.();
    },
    onTextDelta: (_delta: string, fullText: string) => {
      state.responseText = fullText;
      // Visible text has begun, so the reasoning that preceded it is no longer
      // the live activity — the response line takes over from here.
      state.thinkingText = "";
      onStreamUpdate?.();
    },
    onThinkingDelta: (_delta: string, fullText: string) => {
      state.thinkingText = fullText;
      // Mirror `onTextDelta`: reasoning is the live activity again (typically
      // the next turn, after a tool call cleared both). Clearing here is what
      // lets `describeActivity` drop from a parked `responseText` to the tail
      // of the streaming reasoning instead of showing the old answer forever.
      state.responseText = "";
      onStreamUpdate?.();
    },
    onTurnEnd: (turnCount: number) => {
      state.turnCount = turnCount;
      onStreamUpdate?.();
    },
    onSessionCreated: (session: any) => {
      state.session = session;
    },
    // Spend is accumulated on the AgentRecord (agent-manager), which is what
    // every surface reads; this callback exists here only to repaint on it.
    onAssistantUsage: (_usage: LifetimeUsage) => {
      onStreamUpdate?.();
    },
  };

  return { state, callbacks };
}

/**
 * Advertised thinking levels, ordered to mirror pi-ai's EXTENDED_THINKING_LEVELS
 * (`off` + every `ThinkingLevel`). Single source for the Agent tool description,
 * the generated-agent template, and the `/agents` wizard so these lists can't
 * drift behind pi again (#147). Availability of any level still depends on the
 * host pi version and the selected model — pi clamps unsupported levels down.
 */
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Human-readable status label for agent completion. */
function getStatusLabel(status: string, error?: string): string {
  switch (status) {
    case "error": return `Error: ${error ?? "unknown"}`;
    case "aborted": return "Aborted (max turns exceeded)";
    case "steered": return "Wrapped up (turn limit)";
    case "stopped": return "Stopped";
    default: return "Done";
  }
}

/** Safety net so a runaway giant result (100k+ chars) can't blow up the parent LLM context.
 * Normal reports (a few thousand to tens of thousands of chars) pass through 100% intact;
 * only extreme runaway output gets trimmed. */
const DEFAULT_RESULT_MAX_LEN = 100_000;

/** Format a completion notification the parent model reads.
 *
 * Deliberately NOT XML. A `<task-notification>` block looks like model output,
 * so orchestrators occasionally parrot it back verbatim. A plain system notice
 * reads as host scaffolding, not as a format to echo. It is delivered as a
 * `subagent-notification` custom message, which pi's `convertToLlm` flattens
 * into a `user` turn — a format the model may imitate rather than act on.
 */
function formatTaskNotification(record: AgentRecord, resultMaxLen: number = DEFAULT_RESULT_MAX_LEN, showCost = false): string {
  const status = getStatusLabel(record.status, record.error);
  const durationMs = record.completedAt ? record.completedAt - record.startedAt : 0;
  const totalTokens = getLifetimeTotal(record.lifetimeUsage);
  const contextPercent = getSessionContextPercent(record.session);
  const compactNote = record.compactionCount ? ` · ${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}` : "";
  // Only under `showCost`: this is LLM context, and a figure the orchestrator
  // did not ask for is a figure it may start reporting unprompted.
  const cost = showCost ? getLifetimeCost(record.lifetimeUsage) : 0;
  const costNote = cost > 0 ? ` · ~$${cost.toFixed(4)}` : "";

  const shouldTruncate = resultMaxLen > 0 && (record.result?.length ?? 0) > resultMaxLen;
  // Plain text now, so the result goes through verbatim — no XML escaping, which
  // would mangle a report that itself discusses `<tag>`s.
  const resultText = record.result
    ? shouldTruncate
      ? record.result.slice(0, resultMaxLen) + "\n...(truncated, use get_subagent_result for full output)"
      : record.result
    : "No output.";

  const stats = [
    `${totalTokens} tokens`,
    `${record.toolUses} tool use${record.toolUses === 1 ? "" : "s"}`,
    contextPercent !== null ? `context ${Math.round(contextPercent)}%` : null,
    `${durationMs}ms`,
  ].filter(Boolean).join(" · ");

  const meta = [
    record.outputFile ? `Transcript: ${record.outputFile}` : null,
    record.toolCallId ? `Tool use: ${record.toolCallId}` : null,
  ].filter(Boolean).join("\n");

  return [
    `Agent: ${record.description} (${status})`,
    `ID: ${record.id}`,
    meta ? meta + "\n" : null,
    `Usage: ${stats}${compactNote}${costNote}`,
    "Result:",
    resultText,
  ].filter(v => v !== null && v !== "").join("\n");
}

/** Build notification details for the custom message renderer. */
function buildNotificationDetails(record: AgentRecord, resultMaxLen: number, activity?: AgentActivity): NotificationDetails {
  const totalTokens = getLifetimeTotal(record.lifetimeUsage);

  return {
    id: record.id,
    description: record.description,
    status: record.status,
    toolUses: record.toolUses,
    turnCount: activity?.turnCount ?? 0,
    maxTurns: activity?.maxTurns,
    totalTokens,
    // Carried unconditionally; the renderer gates on the setting. Details are
    // data, and a notification rendered before a mid-session toggle should not
    // be stuck with the old answer.
    totalCost: getLifetimeCost(record.lifetimeUsage),
    durationMs: record.completedAt ? record.completedAt - record.startedAt : 0,
    outputFile: record.outputFile,
    error: record.error,
    resultPreview: record.result
      ? record.result.length > resultMaxLen
        ? record.result.slice(0, resultMaxLen) + "…"
        : record.result
      : "No output.",
  };
}

/**
 * Format an agent's tool scope for the Agent tool description.
 *
 * This suffix describes BUILT-IN scope only — extension tools are resolved when
 * the agent runs (extensions can register asynchronously), so they cannot be
 * enumerated while the description is being built. That is why an agent with
 * `tools: "*, ext:mcp/search"` renders "*" and always has.
 *
 * Two distinctions matter, both of them capability claims the orchestrator acts on:
 *
 * - absent vs empty. `builtinToolNames: undefined` means the agent never narrowed
 *   its tools (the shipped defaults); `[]` is what `tools: none` and an `ext:`-only
 *   `tools:` parse to, and the runtime really does hand those agents no built-ins.
 *   Rendering both "*" tells the orchestrator a tool-less agent can run `bash`.
 * - empty-with-extensions vs empty-without. Zero built-ins does NOT imply zero
 *   tools: `tools: none` alongside `extensions:` still surfaces every extension
 *   tool (see test/fixtures/.pi/agents/tools-none.md, which expects three). Calling
 *   that "none" understates the agent instead of overstating it — better, but still
 *   wrong, and it would route work away from the only agent able to do it. "none"
 *   is therefore reserved for agents that genuinely can call nothing: `isolated`
 *   agents and those with `extensions: false`.
 */
export function formatToolsSuffix(cfg: AgentConfig | undefined): string {
  const tools = cfg?.builtinToolNames;
  if (!tools) return "*";
  if (tools.length === 0) {
    // `isolated` overrides extensions to false in the runner, so both mean the
    // agent has no extension tools either — and then it truly has nothing.
    const noExtensionTools = cfg?.isolated === true || cfg?.extensions === false;
    return noExtensionTools ? "none" : "no built-ins, extension tools only";
  }
  const isFullSet =
    tools.length === BUILTIN_TOOL_NAMES.length
    && BUILTIN_TOOL_NAMES.every((t) => tools.includes(t));
  return isFullSet ? "*" : tools.join(", ");
}

/** CLI flag that runs a workflow script at session start. */
export const WORKFLOW_FILE_FLAG = "subagents-workflow-file";

/**
 * Re-exported from where they now live, because this is where they were
 * defined and a consumer (or a test) that matched a session entry on
 * {@link WORKFLOW_ENTRY_TYPE} imports it from here.
 */
export { FOREIGN_WORKFLOW_TOOL_NAMES, WORKFLOW_ENTRY_TYPE, type WorkflowEntryData, workflowEntryData };

/**
 * Find a session on disk by agent id, prefix, session name (e.g. executor#...), or direct path.
 *
 * The direct-path leg is fenced: `spawnTopLevel` strips caller-sent
 * `resumeSessionFile` so a path from outside can never name a file to open,
 * and this lookup must not become the back door. A raw `.jsonl` path is
 * therefore accepted only when it is inside this extension's own session dir
 * or one of the session files it recorded (live records, passed in via
 * `trust`) — anything else reads as `undefined` (`Agent not found`).
 *
 * Name/id matching collects every hit and returns `undefined` when more than
 * one session answers, mirroring `resolveRecord`'s ambiguous-prefix refusal.
 */
async function findSessionOnDisk(
  cwd: string,
  query: string,
  trust?: { sessionDir?: string; knownFiles?: Set<string> },
): Promise<{ path: string; type: string; name?: string } | undefined> {
  const norm = query.toLowerCase().trim();
  if (!norm) return undefined;

  if (norm.endsWith(".jsonl")) {
    // 相対は cwd 起点で解決し、比較も解決後の絶対パスで行う。
    const abs = resolve(cwd, query);
    if (!existsSync(abs)) return undefined;
    const folded = abs.toLowerCase();
    const inSessionDir = trust?.sessionDir
      ? folded === trust.sessionDir.toLowerCase() || folded.startsWith(trust.sessionDir.toLowerCase() + sep)
      : false;
    let known = false;
    if (trust?.knownFiles) {
      for (const f of trust.knownFiles) {
        if (f.toLowerCase() === folded) { known = true; break; }
      }
    }
    //  fence 外のパスは開かない (Agent not found に寄せる)。
    if (!inSessionDir && !known) return undefined;
    return { path: abs, type: "general-purpose" };
  }

  const matchSession = (s: { name?: string; id?: string; path?: string }) => {
    const sName = (s.name ?? "").toLowerCase();
    const sId = (s.id ?? "").toLowerCase();

    // 1. Exact ID match (UUID)
    if (sId && sId === norm) {
      const type = sName.includes("#") ? sName.split("#")[0] : "general-purpose";
      return { path: s.path!, type, name: s.name };
    }

    // 2. "type#token…" format: the tokens after the type carry the identity a
    //    resume needs once the record is gone — handle, alias, short agent id.
    //    Any of them may be typed, so any of them may match.
    if (sName.includes("#")) {
      const parts = sName.split("#");
      const token = parts.slice(1).find(
        (p) => p && (norm.startsWith(p) || (norm.length >= 4 && p.startsWith(norm))),
      );
      if (token !== undefined) {
        return { path: s.path!, type: parts[0], name: s.name };
      }
    }

    // 3. Exact session name match
    if (sName && sName === norm) {
      const type = sName.includes("#") ? sName.split("#")[0] : sName;
      return { path: s.path!, type, name: s.name };
    }

    // 4. Prefix match on ID (minimum 6 chars to avoid false positives)
    if (norm.length >= 6 && sId && sId.startsWith(norm)) {
      const type = sName.includes("#") ? sName.split("#")[0] : "general-purpose";
      return { path: s.path!, type, name: s.name };
    }

    return undefined;
  };

  // 全 match を収集し、複数なら曖昧として undefined (resolveRecord と同じ規約)。
  // listAll は list(cwd) を含む可能性があるため path で重複排除する。
  const hits: { path: string; type: string; name?: string }[] = [];
  try {
    const local = await SessionManager.list(cwd);
    for (const s of local) {
      const hit = matchSession(s);
      if (hit) hits.push(hit);
    }
  } catch {
    /* ignore */
  }

  try {
    const all = await SessionManager.listAll();
    for (const s of all) {
      const hit = matchSession(s);
      if (hit) hits.push(hit);
    }
  } catch {
    /* ignore */
  }

  // pi 本体の `SessionManager.list` はセッション dir 直下の `.jsonl` しか見ず、
  // しかも**最新の** `session_info` 名しか読まない。二つの穴をここで埋める:
  //
  //   (a) `archive/` には降りない — session-archive が移動した子セッションを拾う。
  //   (b) resume のたびに agent-runner が新しい短縮IDで setSessionName するため、
  //       初回起動時の名前 (`reviewer#f2907f56`) は最新名から消える。
  //
  // 走査は「ミスした時だけ」1回。ヒット済みなら archive のヘッダ id だけを見る
  // 安価なパスに留める（名前の蓄積で別ファイルが新たに「曖昧」になり、既存の
  // 解決が壊れるのを避ける）。`scanSessionDirNames` は live と archive の両方を
  // 1パスで見るので、同じディレクトリを 2 回舐めることはない。
  if (hits.length === 0) {
    for (const dir of sessionDirsFor(trust?.sessionDir, cwd)) {
      for (const hit of scanSessionDirNames(dir, matchSession)) hits.push(hit);
    }
  } else if (trust?.sessionDir) {
    for (const hit of scanArchiveSessions(trust.sessionDir, matchSession, false)) hits.push(hit);
  }

  // Nothing in any session dir. Last source: the agent's `.output` transcript,
  // which for a run whose session was never persisted is the only copy of the
  // conversation left. Rebuilding one from it produces a real pi session, so it
  // is returned exactly like a session found on disk — the caller reopens it
  // the same way. Only on a miss: this walks the transcript root.
  if (hits.length === 0) {
    const transcript = findOutputFile(norm);
    if (transcript) {
      const recovered = materializeSessionFromOutputFile(transcript, cwd, trust?.sessionDir);
      if (recovered) hits.push({ path: recovered, type: "general-purpose" });
    }
  }

  const uniq = hits.filter((h, i) => hits.findIndex(x => x.path === h.path) === i);
  return uniq.length === 1 ? uniq[0] : undefined;
}

/** archive/ 下の1ファイルから {id, name} を読む。読めなければ undefined。 */
function readArchivedSessionIdentity(
  path: string,
  withName: boolean,
): { id?: string; name?: string } | undefined {
  const identity = readSessionIdentity(path, withName ? "latest" : "none");
  if (!identity) return undefined;
  return withName ? identity : { id: identity.id };
}

/** 先頭行（セッションヘッダ）だけを読むためのバッファ上限。 */
const HEADER_READ_BYTES = 64 * 1024;

/**
 * セッションファイル1本から読み取る識別情報。
 *
 * - `none`: ヘッダの id だけ（安価）。
 * - `latest`: pi 本体と同じ「最後の session_info」（明示クリアも反映）。
 * - `all`: 歴代の session_info 名すべて。resume のたびに名前が上書きされる
 *   ため、過去の短縮IDで引くにはこれが要る。
 *
 * ファイル全体を `readFileSync` しない — セッションファイルは会話全文なので
 * 数MB になり得る。ヘッダは先頭 64KB から読み、名前は 64KB ずつ行単位で
 * ストリームする（チャンク境界のマルチバイト文字は `StringDecoder` が持ち越す）。
 * 同期 API なのは呼び出し元（`findSessionOnDisk`）が同期のまま使うため。
 *
 * `onHeader` が true を返したら、その場で打ち切る — ヘッダ id だけで当たった
 * ファイルの本文を読み進めないための早期脱出。呼び出し側は自分の側でヒットを
 * 記録する（戻り値には混ぜない）。
 */
export function readSessionIdentity(
  path: string,
  names: "none" | "latest" | "all",
  onHeader?: (identity: { id?: string; path: string }) => boolean,
): { id?: string; name?: string; names?: string[] } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(HEADER_READ_BYTES);

    // 1) ヘッダ: 先頭行までをバッファで読む（ファイル全体は読まない）。
    //    小さなファイルはこの1回で全部読めるので、残りは `carry` に持ち越して
    //    下の行処理に流す（読み直さない）。
    const read = readSync(fd, buffer, 0, HEADER_READ_BYTES, 0);
    const headText = decoder.write(buffer.subarray(0, read));
    const newline = headText.indexOf("\n");
    if (newline < 0 && read === HEADER_READ_BYTES) return undefined; // ヘッダが長すぎる
    const header = JSON.parse(newline >= 0 ? headText.slice(0, newline) : headText) as { id?: unknown };
    const id = typeof header?.id === "string" ? header.id : undefined;
    if (names === "none") return { id };

    const early = onHeader?.({ id, path });
    if (early) return { id };

    // 2) 名前: 行単位で読み、`session_info` を含む行だけ JSON.parse する。
    const collected: string[] = [];
    let carry = newline >= 0 ? headText.slice(newline + 1) : "";
    let position = read;
    for (;;) {
      // 直前の読みで残った行を先に処理する。
      const lines = carry.split("\n");
      carry = lines.pop() ?? "";
      for (const line of lines) collectSessionInfoName(line, collected);

      const n = readSync(fd, buffer, 0, HEADER_READ_BYTES, position);
      if (n === 0) {
        carry += decoder.end();
        break;
      }
      position += n;
      carry += decoder.write(buffer.subarray(0, n));
    }
    // 改行で終わらない最終行も見る。
    collectSessionInfoName(carry, collected);

    if (names === "all") return { id, names: collected };
    // pi 本体と同様に最新の session_info 名を採用する（explicit clear 含む）。
    return { id, name: collected[collected.length - 1] };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 読み取り済みなので無視 */ }
    }
  }
}

/** `session_info` 行なら name を配列へ追加する。他の行は JSON.parse しない。 */
function collectSessionInfoName(line: string, into: string[]): void {
  if (!line.includes('"session_info"')) return;
  try {
    const entry = JSON.parse(line) as { type?: unknown; name?: unknown };
    if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
      into.push(entry.name.trim());
    }
  } catch {
    /* 1行の破損は無視して次へ */
  }
}

/**
 * `findSessionOnDisk` が名前走査に使うディレクトリ一覧。
 *
 * `trust.sessionDir`（pi が握る実ディレクトリ）を最優先し、無ければ cwd から
 * pi の既定セッションディレクトリを再現する。どちらも `archive/` も含める
 * ため、呼び出し側は平坦なリストとして受け取る。
 */
function sessionDirsFor(sessionDir: string | undefined, cwd: string): string[] {
  const dirs: string[] = [];
  const push = (dir: string | undefined) => {
    if (dir && !dirs.some(d => d.toLowerCase() === dir.toLowerCase())) dirs.push(dir);
  };
  push(sessionDir);
  try {
    push(defaultSessionDirFor(cwd));
  } catch {
    /* cwd から導けない場合は sessionDir だけで走査する */
  }
  return dirs;
}

/** cwd に対応する pi の既定セッションディレクトリ（`sessions/--<encoded>--`）。 */
function defaultSessionDirFor(cwd: string): string | undefined {
  const base = process.env.PI_CODING_AGENT_SESSION_DIR;
  if (base) return base;
  const agentDir = getAgentDir();
  if (!agentDir) return undefined;
  // pi 本体の `getDefaultSessionDirPath` と同じエンコード（先頭セパレータだけ剥がす）。
  const encoded = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(agentDir, "sessions", encoded);
}

/**
 * セッションディレクトリ直下と `archive/` の各 `.jsonl` を 1 パスで走査し、
 * ファイル内に記録された **歴代すべての session_info 名** で照合する。
 *
 * 1ファイルにつき複数の名前を試すため、`match` は名前ごとに呼ばれる。ヒット
 * した最初の名前で確定する（同じファイルを何度も積まない）。
 *
 * 読むのは 64KB ずつ。ヘッダ id だけで当たったファイルは本文を読まずに抜ける
 * （`onHeader` の早期脱出）ので、過去セッションが大量にある miss パスでも
 * 会話全文をメモリに載せない。
 * テスト用に export している。
 */
export function scanSessionDirNames(
  sessionDir: string,
  match: (s: { name?: string; id?: string; path?: string }) => { path: string; type: string; name?: string } | undefined,
): { path: string; type: string; name?: string }[] {
  const hits: { path: string; type: string; name?: string }[] = [];
  for (const dir of [sessionDir, join(sessionDir, ARCHIVE_DIR_NAME)]) {
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const path = join(dir, entry.name);
      // ヘッダ id で当たればその場で確定し、本文のストリームを避ける。
      let hit: { path: string; type: string; name?: string } | undefined;
      const identity = readSessionIdentity(path, "all", ({ id }) => {
        if (!id) return false;
        hit = match({ id, path });
        return hit !== undefined;
      });
      if (!identity) continue;
      if (!hit) {
        // ヘッダ id では当たらなかったので、歴代の名前で照合する。
        for (const name of identity.names ?? []) {
          hit = match({ id: identity.id, name, path });
          if (hit) break;
        }
        // 名前が1つも無いセッションはヘッダ id だけで照合する。
        if (!hit && (identity.names ?? []).length === 0) {
          hit = match({ id: identity.id, path });
        }
      }
      if (hit) hits.push(hit);
    }
  }
  return hits;
}

/**
 * `<sessionDir>/archive/*.jsonl` を直接走査し、matchSession に掛けてヒットを
 * 返す。pi 本体の list が archive/ を見ないためのフォーク側フォールバック。
 * `withName` が false のときはヘッダ id のみで照合する（安価・id/prefix 系のみ
 * 有効）。テスト用に export している。
 */
export function scanArchiveSessions(
  sessionDir: string,
  match: (s: { name?: string; id?: string; path?: string }) => { path: string; type: string; name?: string } | undefined,
  withName: boolean,
): { path: string; type: string; name?: string }[] {
  const hits: { path: string; type: string; name?: string }[] = [];
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(join(sessionDir, ARCHIVE_DIR_NAME), { withFileTypes: true });
  } catch {
    return hits;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const path = join(sessionDir, ARCHIVE_DIR_NAME, entry.name);
    const identity = readArchivedSessionIdentity(path, withName);
    if (!identity) continue;
    const hit = match({ ...identity, path });
    if (hit) hits.push(hit);
  }
  return hits;
}

/**
 * Where a finished agent's conversation can be reopened from. Three sources,
 * in order of fidelity:
 *
 *   1. the recorded pi session file (the conversation exactly as it ran),
 *   2. its `archive/` sibling — `session-archive` moves a stale transcript
 *      there after 24h idle, and the move keeps the basename, so the archived
 *      copy is the same session,
 *   3. a pi session rebuilt from the agent's `.output` transcript, which is
 *      what covers a run whose session was never persisted at all.
 *
 * `type` is only used by the third leg, to name the rebuilt session; it comes
 * from the record, which the caller always has.
 *
 * Returns undefined only when none of the three exists, which is what leaves a
 * resume with nothing to open (`Agent not found`, or a fresh start for a
 * mention).
 */
function resolveSessionFileOnDisk(
  entry: { sessionFile?: string; outputFile?: string; id?: string; type?: string },
  sessionDir?: string,
  cwd?: string,
): string | undefined {
  if (entry.sessionFile && existsSync(entry.sessionFile)) return entry.sessionFile;
  if (sessionDir && entry.sessionFile) {
    const archived = join(sessionDir, ARCHIVE_DIR_NAME, basename(entry.sessionFile));
    if (existsSync(archived)) return archived;
  }
  // The `.output` fallback needs a cwd: pi's session dir is derived from it.
  if (!cwd) return undefined;
  const transcript = entry.outputFile ?? (entry.id ? findOutputFile(entry.id) : undefined);
  if (!transcript) return undefined;
  return materializeSessionFromOutputFile(transcript, cwd, sessionDir, entry.type);
}

export default function (pi: ExtensionAPI) {
  // Child AgentSessions load normal extensions. Re-entering this extension there
  // would create another manager and leak handlers. Nested orchestration is
  // injected as scoped custom tools by the existing manager instead.
  if (inChildSessionContext()) return;

  // ---- Register custom notification renderer ----
  pi.registerMessageRenderer<NotificationDetails>(
    "subagent-notification",
    (message, { expanded }, theme) => {
      const d = message.details;
      if (!d) return undefined;

      // ask_user の質問待機中は、エージェント名を左上に置いた角丸ボックスで見せる。
      // 人間（端末の前のユーザー）が質問を読めないと回答できないため、ここだけ別描画。
      // それ以外（完了通知）はこの下の従来のカードのまま。
      if (isQuestionNotification(message)) {
        const box = createQuestionComponent(message, theme);
        if (box) return box;
      }

      function renderOne(d: NotificationDetails): string {
        const isError = d.status === "error" || d.status === "stopped" || d.status === "aborted";
        const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
        const statusText = isError ? d.status
          : d.status === "steered" ? "completed (steered)"
          : "completed";

        // Line 1: icon + agent description + status
        let line = `${icon} ${theme.bold(d.description)} ${theme.fg("dim", statusText)}`;

        // Line 2: stats
        const parts: string[] = [];
        if (d.turnCount > 0) parts.push(formatTurns(d.turnCount, d.maxTurns));
        if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
        if (d.totalTokens > 0) parts.push(formatTokens(d.totalTokens));
        if (showCost) {
          const costText = formatCost(d.totalCost ?? 0);
          if (costText) parts.push(costText);
        }
        if (d.durationMs > 0) parts.push(formatMs(d.durationMs));
        if (parts.length) {
          line += "\n  " + parts.map(p => theme.fg("dim", p)).join(" " + theme.fg("dim", "·") + " ");
        }

        // Line 3: result preview (collapsed) or full (expanded)
        if (expanded) {
          const lines = d.resultPreview.split("\n").slice(0, 30);
          for (const l of lines) line += "\n" + theme.fg("dim", `  ${l}`);
        } else {
          const preview = d.resultPreview.split("\n")[0]?.slice(0, 80) ?? "";
          line += "\n  " + theme.fg("dim", `⎿  ${preview}`);
        }

        // Line 4: output file link (if present)
        if (d.outputFile) {
          line += "\n  " + theme.fg("muted", `transcript: ${d.outputFile}`);
        }

        return line;
      }

      const all = [d, ...(d.others ?? [])];
      const rendered = all.map(renderOne);
      // A group of agents lands as one notification, and the number a user wants
      // from it is what the batch cost — not four figures to add up by hand.
      // Derived from the per-agent details rather than carried alongside them:
      // one source, so the total can never disagree with the rows above it.
      if (showCost && all.length > 1) {
        const total = formatCost(all.reduce((sum, a) => sum + (a.totalCost ?? 0), 0));
        if (total) {
          const tokens = all.reduce((sum, a) => sum + a.totalTokens, 0);
          rendered.unshift(theme.fg("dim", `${all.length} agents · ${formatTokens(tokens)} · ${total}`));
        }
      }
      return new Text(rendered.join("\n"), 0, 0);
    }
  );

  // ---- Workflow run rendered as a session entry ----
  // A workflow launched from the CLI flag has no tool call to hang its result
  // card on, so it renders here instead — through the SAME layout the tool
  // result uses, not a second one. Custom entries with no registered renderer
  // are silently dropped by the host, which is why this is registered at
  // activation rather than lazily.
  pi.registerEntryRenderer<WorkflowEntryData>(WORKFLOW_ENTRY_TYPE, (entry, _options, theme) =>
    renderWorkflowEntryCard(entry.data, theme));

  // Registered at activation; READ from session_start. The host applies CLI
  // values after every extension factory has run, so `getFlag` here would only
  // ever hand back the registered default (see the read site below).
  pi.registerFlag(WORKFLOW_FILE_FLAG, {
    type: "string",
    description:
      `Run a workflow script at startup: --${WORKFLOW_FILE_FLAG}=<path>. ` +
      "Use the `=` form — the space form consumes the next argument, which would swallow a following prompt.",
  });

  // Read directly rather than waiting for applyAndEmitLoaded below: this decides
  // the initial load, which happens hundreds of lines before settings are applied.
  let strictAgentFiles = loadSettings(process.cwd()).strictAgentFiles === true;

  /** Reload agents from project/global custom agent dirs and merge with defaults (called on init and each Agent invocation). */
  const reloadCustomAgents = (strict = false) => {
    const userAgents = loadCustomAgents(process.cwd(), strict);
    registerAgents(userAgents);
  };

  // Initial load — the only strict one. A bad edit mid-session must not kill the
  // session on the next unrelated spawn, so every later reload keeps warning.
  reloadCustomAgents(strictAgentFiles);

  // ---- Agent activity tracking + widget ----
  const agentActivity = new Map<string, AgentActivity>();

  // ---- Usage reporting (both off by default; see SubagentsSettings) ----
  /** Attach subagent spend to tool results, so the parent session counts it. */
  let reportUsage = false;
  function isReportUsageEnabled(): boolean { return reportUsage; }
  function setReportUsage(b: boolean): void {
    reportUsage = b;
    // Whatever accumulated while it was on is stale the moment it goes off:
    // draining it later would bill the parent for a window the user opted out
    // of, in one lump, on some unrelated later tool call.
    if (!b) pendingUsage.drain();
  }
  /** Show `~$X` next to token counts in the subagent surfaces. */
  let showCost = false;
  function isShowCostEnabled(): boolean { return showCost; }
  function setShowCost(b: boolean): void { showCost = b; widget.update(); fleet.update(); }
  /** Name the model and thinking level on the widget's running rows. */
  let showModel = false;
  function isShowModelEnabled(): boolean { return showModel; }
  function setShowModel(b: boolean): void { showModel = b; widget.update(); }
  /**
   * How much of the conversation viewer renders as Markdown. Read through a
   * getter by the viewer rather than captured like `showCost`, because the
   * viewer's `m` key writes back here while the overlay is on screen.
   */
  let viewerMarkdown: ViewerMarkdownMode = "assistant";
  function getViewerMarkdown(): ViewerMarkdownMode { return viewerMarkdown; }
  function setViewerMarkdown(mode: ViewerMarkdownMode): void { viewerMarkdown = mode; }
  /**
   * The viewer's `m` key, from either entry point: set the mode and persist it,
   * so the key and `/agents → Settings` stay one setting rather than one per
   * entry point. `ctx` carries only the warning a failed write notifies with,
   * and the fleet list may be acting without one.
   */
  function chooseViewerMarkdown(mode: ViewerMarkdownMode, ctx?: ExtensionCommandContext): void {
    setViewerMarkdown(mode);
    persistSettings(ctx, `Viewer markdown set to ${mode}`);
  }
  /** Whether tool-result blocks are shown in the conversation viewer. */
  let resultDisplay: ResultDisplayMode = "full";
  function getResultDisplay(): ResultDisplayMode { return resultDisplay; }
  function setResultDisplay(mode: ResultDisplayMode): void { resultDisplay = mode; }
  function chooseResultDisplay(mode: ResultDisplayMode, ctx?: ExtensionCommandContext): void {
    setResultDisplay(mode);
    persistSettings(ctx, `Viewer results set to ${mode}`);
  }
  /**
   * The Settings screen's view of the `session-archive` section in pi's
   * settings (`.pi/settings.json` / global, project wins). Defaults mirror
   * session-archive.ts: enabled / 24h. Re-synced on every session_start because
   * the values live outside this extension and may change under it.
   */
  let archiveEnabled = DEFAULT_ARCHIVE_ENABLED;
  let archiveAgeHours = DEFAULT_ARCHIVE_AGE_HOURS;
  function getArchiveEnabled(): boolean { return archiveEnabled; }
  function setArchiveEnabled(enabled: boolean): void { archiveEnabled = enabled; }
  function getArchiveAgeHours(): number { return archiveAgeHours; }
  function setArchiveAgeHours(hours: number): void { archiveAgeHours = hours; }
  const pendingUsage = new PendingUsagePool();

  // ---- Cancellable pending notifications ----
  // Holds notifications briefly so get_subagent_result can cancel them
  // before they reach pi.sendMessage (fire-and-forget).
  const pendingNudges = new Map<string, ReturnType<typeof setTimeout>>();
  const NUDGE_HOLD_MS = 200;
  // A queued result wait must observe completion before its held notification
  // can fire, so successful waits can still suppress that redundant nudge.
  const QUEUE_WAIT_POLL_MS = Math.floor(NUDGE_HOLD_MS / 4);
  // 親がラン中（ツールを連続実行中）の間は完了通知を送らず保留する。さもないと
  // ホールド時間（200ms）で followUp キューに入ってしまい、その後 get_subagent_result
  // で結果を読んでも cancelNudge が空振りし、親が idle になった瞬間に古い完了通知が
  // 降ってくる（#nudge-defer）。parentActive は親セッションの agent_start〜agent_settled
  // だけを追跡する — サブエージェントは別 AgentSession で動くので、そのイベントがこの
  // pi.on に届くことはない。
  let parentActive = false;
  const deferredNudges = new Map<string, () => void>();

  /** 親が動かしているか。agent_start の遅延・コンパクション中を ctx.isIdle() で埋める。 */
  function parentBusy(): boolean {
    if (parentActive) return true;
    const ctx = currentCtx;
    return ctx && typeof ctx.isIdle === "function" ? !ctx.isIdle() : false;
  }

  /** A scheduled send. Async — the gate may await a System 1 HTTP round-trip. */
  type NudgeSend = () => void | Promise<void>;

  function scheduleNudge(key: string, send: NudgeSend, delay = NUDGE_HOLD_MS) {
    cancelNudge(key);
    pendingNudges.set(key, setTimeout(() => {
      pendingNudges.delete(key);
      if (parentBusy()) {
        // 親ラン中は送信を保留する。get_subagent_result で cancelNudge されれば
        // 通知は消え、されなければ agent_settled の flush で届く。
        deferredNudges.set(key, send);
        return;
      }
      void runNudgeSend(send);
    }, delay));
  }

  /** Await a (possibly async) send, swallowing stale completion side-effect errors. */
  async function runNudgeSend(send: NudgeSend): Promise<void> {
    try { await send(); } catch { /* ignore stale completion side-effect errors */ }
  }

  function cancelNudge(key: string) {
    const timer = pendingNudges.get(key);
    if (timer != null) {
      clearTimeout(timer);
      pendingNudges.delete(key);
    }
    // すでにホールド時間を過ぎて保留済みの通知も取り消す（未送信のうちに消す）。
    deferredNudges.delete(key);
  }

  /** 親が idle になった瞬間に、保留していた通知を全て送る。 */
  function flushDeferredNudges() {
    const entries = [...deferredNudges.values()];
    deferredNudges.clear();
    for (const send of entries) {
      void runNudgeSend(send);
    }
  }

  // ---- Individual nudge helper (async join mode) ----
  function emitIndividualNudge(record: AgentRecord) {
    if (record.resultConsumed) return;  // re-check at send time
    // 再開（resume）や steer で動き出したエージェントの古いターン終端通知は飛さない。
    if (record.status === "running" || record.status === "queued") return;

    const notification = formatTaskNotification(record, undefined, showCost);
    const footer = record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : '';

    pi.sendMessage<NotificationDetails>({
      customType: "subagent-notification",
      content: notification + footer,
      display: true,
      details: buildNotificationDetails(record, 500, agentActivity.get(record.id)),
    }, { deliverAs: "followUp", triggerTurn: true });
  }

  async function sendIndividualNudge(record: AgentRecord) {
    // 【早帰り判定ゲート】親への完了通知を出す「直前」の門番（仕様図）。
    // 未完遂の早帰りと判定したら、通知を出さず自動 Steer でターンを継続させる。
    // ここより前で markFinished / agentActivity.delete をしてしまうと再開後の
    // 表示が壊れるため、最初に判定する。ゲートが保留した場合は以降の処理を全部飛ばす。
    //
    // 呼び出し側が await / .catch なしで呼ぶ fire-and-forget なので、ここで例外を
    // 全て握り潰す（unhandled rejection で親セッションを巻き込まない）。ゲート内部は
    // fail-open 契約だが、通知後段（widget / fleet）の例外までは保証しないため、この
    // 安全網を最後に一枚張る。
    try {
      if (await holdNudgeIfEarlyReturn(record)) return;

      agentActivity.delete(record.id);
      widget.markFinished(record.id);
      fleet.onAgentFinished(record.id);
      scheduleNudge(record.id, () => emitIndividualNudge(record));
      widget.update();
    } catch (e) {
      console.error("[subagents] individual nudge failed:", e);
    }
  }

  /**
   * 【早帰り判定ゲート】親への完了通知を出す直前に呼ぶ門番。
   *
   * 仕様図:
   *   サブエージェント終わったメッセージ → 親へ通知出す前に
   *        │
   *        ▼
   *   【システムワン判定】これは終わったか？質問・確認か？それとも未完遂の早帰りか？
   *        ├─ 終わった → そのまま通常の通知を親へ告知（戻り値 false → 呼び出し側が通常通知）
   *        ├─ 質問・確認 → 未完遂ではない。自動 Steer をスキップし、親へ通知して回答を待つ
   *        │              （戻り値 false。ask_user 待機中 or System 1 が QUESTION）
   *        └─ 未完遂  → 親通知を保留し、自動で Steer「進めてください」でターンを継続（戻り値 true）
   *
   * 判定はローカルの System 1 分類器（dennou-systemone）に一本化されている — 正規表現
   * ルールは全廃。安全ガード:
   *   - System 1 未設定 / 通信失敗 / タイムアウト → fail-open で親へ通知（ハングさせない）。
   *   - 再送上限 {@link getEarlyReturnMaxSteers}（既定 6 回）を超えたら「早帰り検知（上限到達）」
   *     として通常通知へフォールスルーする（無限ループ防止）。
   *   - ユーザー/親の明示中断（aborted / stopped）は判定せず即停止させる。
   *   - `earlyReturnDetectionEnabled: false` で全体 OFF。
   *   - セッションが無い/既に動いている/resume 出来ない等は何もせず通知させる。
   *
   * 自動続行は `manager.resume(..., { isBackground: true })` で行う。これが新たな
   * `onComplete` を発火させるため、次回ターンでも同しゲートが再度判定する。
   *
   * @returns true なら親への通知は保留された（呼び出し側は何もしない）。false なら通常通知へ進む。
   */
  async function holdNudgeIfEarlyReturn(record: AgentRecord): Promise<boolean> {
    // ユーザー明示停止は判定しない — すぐに停止処理（通知）に回す。
    // status === "error" も同様に判定しない: 実行自体が失敗した（API エラー・終端エラー
    // 等）レコードを System 1 が「未完遂」と見誤って自動 Steer で再送すると、失敗した
    // ランを際限なく焼き直すだけになる。エラーは即座にエラー通知へフォールスルーさせる。
    if (record.status === "aborted" || record.status === "stopped" || record.status === "error") return false;
    if (!isEarlyReturnDetectionEnabled()) return false;
    // セッションが無い＝そもそも resume で続行できない。判定しても Steer 出来ないので通知させる。
    if (!record.session) return false;
    // 既に動いている（自動 Steer で再開した直後等）なら何もしない。
    if (record.status === "running" || record.status === "queued") return false;
    const maxSteers = getEarlyReturnMaxSteers();
    const todoKey = resolveNestedTodoKey(record);
    const unfinished = getUnfinishedTodos(todoKey);
    // 質問・確認判定（ask_user 待機中）も判定に渡す。質問なら未完遂扱いにしない。
    const judgement = await judgeEarlyReturn(
      {
        // 親が渡した完全プロンプトを優先。description（3-5語のUI概要）だけでは
        // 「〜書き直します」の作業途中宣言と完成報告を区別する文脈が足りない。
        instruction: record.prompt || record.description,
        taskDescription: record.description,
        agentType: record.type,
        session: record.session,
        todos: unfinished,
        // 現ターン境界: 直近の run/resume が送った prompt 以降のみを最終 assistant の
        // 探索範囲にする。resume が新たな assistant をコミットせず completed になった
        // 場合でも、前ターンの古い空 assistant を拾って誤 early-return しない。
        startIndex: record.runStartLen ?? 0,
      },
      isAskUserWaiting(todoKey),
    );
    // バケツは 2 つに分かれている:
    //   - empty-final-turn（本文空＋toolCall無し）: 上流の空応答なので意味的な
    //     「投げ出し」ではない。System 1 の 6 回予算を消費させず、独立バケツで
    //     連続 6 回 / 通算 24 回を上限に自動 Steer する。
    //   - system-one INCOMPLETE: 従来どおり earlyReturnMaxSteers（既定 6）で数える。
    const isEmptyTurn = judgement.reason === "empty-final-turn";

    // 「空ターンの連続」は、空ターンでないターンが確定した時点で切れる。
    // System 1 が INCOMPLETE を返したターンは本文あり（または toolCall あり）なので
    // **空ターンではない** — verdict が early-return でもここで連続を切る。
    // ここを verdict で判定すると「空3回 → 本文ありINCOMPLETE → 空1回」で streak=4 に
    // なり、実際には連続していないのに 7 回目で早期打ち切りが発動してしまう。
    // 通算カウンタは保持する（通算 24 回の絶対上限を効かせるため）。
    if (!isEmptyTurn) resetEmptyTurnStreak(record);

    if (judgement.verdict !== "early-return") return false;

    // 先に回数を進めてから上限判定する（このパスで自動 Steer を撃てるかを確定させる）。
    // 「進めた結果が上限以下」のときだけ撃つ。上限を超えるこのパスは自動 Steer せず、
    // 1 度だけ「早帰り検知（上限到達）」を親通知に載せてフォールスルーする（無限ループ防止）。
    let count: number;
    let cap: number;
    let streak: number | undefined;
    if (isEmptyTurn) {
      const budget = bumpEmptyTurnSteers(record);
      count = budget.count;
      cap = budget.cap;
      streak = budget.streak;
      if (!budget.allowed) {
        record.emptyTurnSteers = EMPTY_TURN_TOTAL_CAP;
        if (!record.emptyTurnExhaustedNoted) {
          record.emptyTurnExhaustedNoted = true;
          record.result = (record.result ? record.result + "\n\n" : "") +
            buildEmptyTurnExhaustedNote(count, streak, judgement.detail);
        }
        return false;
      }
    } else {
      count = bumpEarlyReturnSteers(record);
      cap = maxSteers;
      if (count > cap) {
        record.earlyReturnSteers = cap;
        if (!record.earlyReturnExhaustedNoted) {
          record.earlyReturnExhaustedNoted = true;
          record.result = (record.result ? record.result + "\n\n" : "") +
            buildEarlyReturnExhaustedNote(cap, judgement.detail);
        }
        return false;
      }
    }

    // 未完遂確定：自動 Steer でターンを継続させる（resume 詳細は共通ヘルパー）。
    resumeEarlyReturnRecord(record, judgement, count, cap, streak);
    if (currentCtx?.hasUI) {
      widget.ensureTimer();
      fleet.ensureTimer();
      fleet.update();
    }
    widget.update();
    return true;
  }

  /**
   * 未完遂と判定した子に自動 Steer を送り、ターンを継続させる（共通コア）。
   *
   * 個別通知経路（{@link holdNudgeIfEarlyReturn}）とグループ通知経路（GroupJoinManager の
   * 送信コールバック）の両方から呼ぶ。cancelNudge / Steer 回数カウント / result 注記 /
   * resume 発火をここに集約する。
   *
   * 先に resume を呼ぶ。manager.resume は「既に動いている（running/queued）」と見なすと
   * undefined を返して何もしないため、resume を呼ぶ**前**に status を running に
   * 書き換えてはいけない。completedAt / error / status の書き換えは resume の結果を見てから行う。
   */
  function resumeEarlyReturnRecord(
    record: AgentRecord,
    judgement: { detail: string },
    count: number,
    cap: number,
    streak?: number,
  ): void {
    cancelNudge(record.id);
    // 空ターンバケツは上限が 2 軸（連続 6 / 通算 24）なので、通算回数を連続上限で
    // 割った紛らわしい表示にしない。システムワン側は従来どおり count/cap。
    const progress = streak === undefined
      ? `自動続行 ${count}/${cap} 回目`
      : `自動続行 連続 ${streak}/${EMPTY_TURN_CONSECUTIVE_CAP} ・通算 ${count}/${EMPTY_TURN_TOTAL_CAP} 回目`;
    record.result = (record.result ? record.result + "\n\n" : "") +
      `【早帰り検知】${judgement.detail}（${progress}）`;

    // グループ参加中の子が resume で再開した場合、group join の保留/部分通知は
    // emitIndividualNudge の status チェック（running/queued は飛さない）と、
    // 再開後の onAgentComplete による再登録で自然に収束する。

    // resume が新たな onComplete を発火させる → 次回ターンで同じゲートが再判定する。
    // resume が即座に失敗した（reject、または undefined = 既に動いている）ときは
    // 子はもう resume できないので、完了として親へ通知させる。ターミナル状態になった時だけ通知する。
    // 注意: manager.resume は親起点/ゲート起点を区別せず resetEarlyReturnGate を呼ぶため
    // カウンタが 0 に戻ってしまう。resume 後に復元しないと上限が効かず無限ループになる。
    //
    // 復元は **5 フィールド全部を丸ごとスナップショットで戻す**（KISS）。
    // 以前は「空ターンなら streak を戻す / system-one なら戻さない」という非対称で、
    // その非対称が暗黙に「空ターンの連続を切る」副作用を持っていた。今は連続を切る
    // 判断は holdNudgeIfEarlyReturn の resetEmptyTurnStreak が唯一の意味オーナーなので、
    // ここは「自動 Steer は親起点の全リセットを取り消す」だけに徹する。
    const countersBefore = {
      earlyReturnSteers: record.earlyReturnSteers,
      earlyReturnExhaustedNoted: record.earlyReturnExhaustedNoted,
      emptyTurnSteers: record.emptyTurnSteers,
      emptyTurnStreak: record.emptyTurnStreak,
      emptyTurnExhaustedNoted: record.emptyTurnExhaustedNoted,
    };
    const restoreCounters = () => {
      record.earlyReturnSteers = countersBefore.earlyReturnSteers;
      record.earlyReturnExhaustedNoted = countersBefore.earlyReturnExhaustedNoted;
      record.emptyTurnSteers = countersBefore.emptyTurnSteers;
      record.emptyTurnStreak = countersBefore.emptyTurnStreak;
      record.emptyTurnExhaustedNoted = countersBefore.emptyTurnExhaustedNoted;
    };
    void manager.resume(record.id, EARLY_RETURN_STEER_PROMPT, undefined, { isBackground: true, preservePrompt: true })
      .then((resumed) => {
        restoreCounters();
        if (resumed) return;
        if (record.status === "completed" || record.status === "error" || record.status === "aborted" || record.status === "stopped") {
          record.completedAt ??= Date.now();
          sendIndividualNudge(record);
        }
      })
      .catch(() => {
        restoreCounters();
        if (record.status === "running" || record.status === "queued") return;
        // resume 自体が失敗した場合は完了として扱う（resume が
        // record.status = "error" を立てた場合を尊重する）。
        if (record.status !== "error") record.status = "completed";
        record.completedAt ??= Date.now();
        sendIndividualNudge(record);
      });
    if (currentCtx?.hasUI) {
      widget.ensureTimer();
      fleet.ensureTimer();
      fleet.update();
    }
    widget.update();
  }
  // ---- Group join manager ----
  const groupJoin = new GroupJoinManager(
    (records, partial) => {
      const groupKey = `group:${records.map(r => r.id).join(",")}`;
      scheduleNudge(groupKey, async () => {
        // Re-check at send time
        const unconsumed = records.filter(
          (r) => !r.resultConsumed && r.status !== "running" && r.status !== "queued",
        );
        // 【早帰り判定ゲート】グループ通知経路でも各レコードに門番を通す。
        // 未完遂（early-return）と判定された子はグループ通知から除外し，自動 Steer で
        // 継続させる。全件が未完遂ならグループ通知自体を保留する（送信せず終わる）。
        // 判定は非同期（System 1 への HTTP 問い合わせ）なので順に await する。
        const heldIds = new Set<string>();
        const deliverable: AgentRecord[] = [];
        for (const r of unconsumed) {
          if (await holdNudgeIfEarlyReturn(r)) heldIds.add(r.id);
          else deliverable.push(r);
        }
        // 通知本文を組む前に activity を読む（後片付けの agentActivity.delete で
        // turnCount が消えないよう、delete は details 組み立てより後に回す）。
        const notifications = deliverable.map(r => formatTaskNotification(r, undefined, showCost)).join('\n\n');
        const label = partial
          ? `${deliverable.length} agent(s) finished (partial — others still running)`
          : `${deliverable.length} agent(s) finished`;

        const [first, ...rest] = deliverable;
        const details = buildNotificationDetails(first, 300, agentActivity.get(first.id));
        if (rest.length > 0) {
          details.others = rest.map(r => buildNotificationDetails(r, 300, agentActivity.get(r.id)));
        }

        // 後片付けは「held（自動 Steer 保留中）以外の全レコード」に及ぶ。旧実装は
        // deliverable に限定していたため、親がすでに get_subagent_result で読んだ
        // 未消費外レコード（resultConsumed === true）の完了行がセッション終了まで
        // widget / fleet / activity に残留するリークになっていた。held は resume で
        // 再開するので掃除しない（markFinished すると再開後の表示が壊れる）。
        for (const r of records) {
          if (heldIds.has(r.id)) continue;
          agentActivity.delete(r.id);
          widget.markFinished(r.id);
          fleet.onAgentFinished(r.id);
        }

        if (deliverable.length === 0) {
          // 全件未完遂 → グループ通知は送らない（held の resume が onComplete を発火させ，
          // そこで個別通知へ回る）。ただし partial でまだ走っている子がいるなら，それらの
          // 完了を待つ意味で何もしない（groupJoin は一度きりなので，残りは個別経路に乗る）。
          widget.update();
          return;
        }

        pi.sendMessage<NotificationDetails>({
          customType: "subagent-notification",
          content: `Background agent group completed: ${label}\n\n${notifications}`,
          display: true,
          details,
        }, { deliverAs: "followUp", triggerTurn: true });
      });
      widget.update();
    },
    30_000,
  );

  /** Helper: build event data for lifecycle events from an AgentRecord. */
  function buildEventData(record: AgentRecord) {
    const durationMs = record.completedAt ? record.completedAt - record.startedAt : Date.now() - record.startedAt;
    // All three fields are lifetime-accumulated (Σ over every assistant message_end),
    // so they survive compaction together — input + output ≤ total always.
    // tokens is omitted when nothing was ever produced (e.g. agent errored before
    // any message_end fired), preserving prior payload shape.
    const u = record.lifetimeUsage;
    const total = getLifetimeTotal(u);
    const tokens = total > 0
      ? { input: u.input, output: u.output, total }
      : undefined;
    // The whole run's spend as a pi `Usage` — pi's convention for handing spend
    // to a consumer, so `usage.cost.total` and `usage.cacheRead` are where a
    // listener already expects them and anything pi adds to `Usage` arrives
    // without a change here. Omitted when nothing was spent, so "spent nothing"
    // and "never ran" stay distinguishable. Ungated by `showCost`: that setting
    // governs what a human is shown, not what the event carries.
    //
    // `tokens` above is the other convention, kept as it shipped: a flat view
    // model like pi's own `SessionStats`, carrying the DISPLAY total, which
    // excludes cacheRead (#38). The two answer different questions and neither
    // derives from the other.
    const usage = toReportedUsage(u);
    return {
      id: record.id,
      type: record.type,
      description: record.description,
      result: record.result,
      error: record.error,
      status: record.status,
      toolUses: record.toolUses,
      durationMs,
      tokens,
      usage,
    };
  }

  // Background completion: route through group join or send individual nudge
  const manager = new AgentManager((record) => {
    // Owned children — nested, or a workflow's — report only through their
    // owner: the parent's scoped tools, or the workflow's card, notification
    // and dialog. Keep them out of top-level lifecycle, transcript,
    // notification, and UI channels.
    if (!isTopLevelAgent(record)) return;

    // The run just wrote its final transcript, so this is the moment a child
    // session file can be judged stale. Throttled: a batch of completions is
    // one scan, not four.
    if (currentCtx) sweepArchiveThrottled(currentCtx);

    // Emit lifecycle event based on terminal status
    const isError = record.status === "error" || record.status === "stopped" || record.status === "aborted";
    const eventData = buildEventData(record);
    if (isError) {
      pi.events.emit("subagents:failed", eventData);
    } else {
      pi.events.emit("subagents:completed", eventData);
    }

    // Persist final record for cross-extension history reconstruction
    pi.appendEntry("subagents:record", {
      id: record.id, type: record.type, description: record.description,
      status: record.status, result: record.result, error: record.error,
      startedAt: record.startedAt, completedAt: record.completedAt,
    });

    // Skip notification if result was already consumed via get_subagent_result
    // (or delivered synchronously by the stop tool — both set resultConsumed).
    if (record.resultConsumed) {
      agentActivity.delete(record.id);
      widget.markFinished(record.id);
      fleet.onAgentFinished(record.id);
      widget.update();
      return;
    }

    // If this agent is pending batch finalization (debounce window still open),
    // don't send an individual nudge — finalizeBatch will pick it up retroactively.
    if (currentBatchAgents.some(a => a.id === record.id)) {
      widget.update();
      return;
    }

    const result = groupJoin.onAgentComplete(record);
    if (result === 'pass') {
      sendIndividualNudge(record);
    }
    // 'held' → do nothing, group will fire later
    // 'delivered' → group callback already fired
    widget.update();
  }, undefined, (record) => {
    if (!isTopLevelAgent(record)) return;
    // Agent-tool spawns refresh these surfaces in their tool handler, but RPC
    // and scheduler spawns enter through the manager directly.
    if (currentCtx?.hasUI) {
      widget.ensureTimer();
      widget.update();
      fleet.ensureTimer();
      fleet.update();
    }
    // Emit started event when agent transitions to running (including from queue)
    pi.events.emit("subagents:started", {
      id: record.id,
      type: record.type,
      description: record.description,
    });
  }, (record, info) => {
    if (!isTopLevelAgent(record)) return;
    // Emit compacted event when agent's session compacts (preserves count on record).
    pi.events.emit("subagents:compacted", {
      id: record.id,
      type: record.type,
      description: record.description,
      reason: info.reason,
      tokensBefore: info.tokensBefore,
      compactionCount: record.compactionCount,
    });
  }, (_record, usage) => {
    // Every assistant message from every agent — nested included, exactly once.
    // Parked here until a tool result can carry it back to the parent session;
    // see `PendingUsagePool`. Skipped entirely when the feature is off, so no
    // pool grows in a session that will never drain it.
    if (reportUsage) pendingUsage.add(usage);
  });

  // NOTE: nothing is mirrored to a side store. A finished agent's
  // conversation already lives on disk — the pi session file, its `archive/`
  // sibling after 24h idle, and the `.output` transcript — and every resume
  // path reopens one of those. A second index of the same facts (the old
  // tombstone store) was one more thing to keep in sync for no capability.

  // Expose manager via Symbol.for() global registry for cross-package access.
  // Standard Node.js pattern for cross-package singletons (used by OpenTelemetry, etc.).
  // Documented for callers in docs/rpc.md ("The manager registry").
  //
  // Claim the slot only if it's free: subagent sessions re-activate this
  // extension in the same process (session.bindExtensions in agent-runner.ts),
  // and unconditionally overwriting would point the registry at a short-lived
  // child manager — and the child's shutdown would then delete the root
  // session's entry. The first activation (the root session) wins; child
  // activations leave it alone.
  const MANAGER_KEY = Symbol.for("pi-subagents:manager");
  // Process-external callers may supply arbitrary options. Nested ownership and
  // config-root metadata are internal capabilities issued only by scoped tools.
  /**
   * Resolve the agent type and spawn. Trusts its options — every caller must
   * either be in-process or have gone through `spawnTopLevel` first.
   */
  const spawnResolved = (piRef: any, ctxRef: any, type: string, prompt: string, options: any) => {
    // Cross-extension callers get the same dispatch contract as the LLM (#183).
    // The RPC layer already throws for an unresolvable model rather than falling
    // back silently; a bad agent type should not be quieter. Throws become error
    // envelopes at the RPC boundary. Reload first so an agent file added mid
    // session is spawnable here too, not only through the Agent tool.
    reloadCustomAgents();
    const dispatch = resolveSpawnType(type);
    if (!dispatch.ok) throw new Error(dispatch.message);
    // Every programmatic spawn lands here — cross-extension RPC, both `@handle`
    // mention paths, and the `Symbol.for("pi-subagents:manager")` registry — and
    // none came through the Agent tool, which is where the UI activity tracker is
    // otherwise created. Without one the widget and FleetView have no tool name
    // and no turn count, so the row reads `thinking…` for the agent's whole life
    // while the header's tool-use count climbs beside it (#181). Double-tracking
    // is not possible: the Agent tool calls `manager.spawn` directly. The tracker
    // callbacks are the funnel's own — a caller's are not honoured, since a
    // half-wired tracker renders worse than none.
    //
    // The turn limit is resolved rather than read off `options`, which a mention
    // spawn deliberately omits so the agent's own config can decide: a tracker
    // built with `undefined` renders `↻3` where the Agent tool renders `↻3≤20`.
    // Like the tool's own, it is a prediction — editing the agent file mid-run
    // leaves the displayed ceiling stale.
    const { state, callbacks } = createActivityTracker(resolveEffectiveMaxTurns(dispatch.type, options?.maxTurns), () => {
      // Widget only: the fleet bar renders a fixed hint and reads none of the
      // streamed activity, so repainting it per delta would be an O(roster)
      // scan for nothing. Its own 80ms timer keeps the elapsed tick alive.
      widget.update();
    });
    // Repaints are left to the manager's `onStart` callback, which already starts
    // the widget/fleet timers for agents that enter this way.
    const id = manager.spawn(piRef, ctxRef, dispatch.type, prompt, { ...options, ...callbacks });
    agentActivity.set(id, state);
    return id;
  };

  const spawnTopLevel = (piRef: any, ctxRef: any, type: string, prompt: string, options: any) => {
    const safeOptions = { ...(options ?? {}) };
    delete safeOptions.parentAgentId;
    // Internal too: a forged value would hide an RPC-spawned agent inside
    // someone else's workflow, and take it out of the concurrency pool with it.
    delete safeOptions.workflowId;
    delete safeOptions.depth;
    delete safeOptions.maxSubagentDepth;
    delete safeOptions.configCwd;
    // Also internal: it names a transcript directory, so a forged value would
    // be a path-traversal primitive.
    delete safeOptions.rootSessionId;
    // Worse than rootSessionId: this one names a file to OPEN and replay as a
    // conversation. Only the mention dispatcher may set it, and only from a
    // path this extension itself recorded — never from anything a caller sent.
    delete safeOptions.resumeSessionFile;
    // Bypasses handle allocation, so a forged value would duplicate a live
    // agent's name and make `@handle` ambiguous. Same rule: dispatcher only.
    delete safeOptions.reclaim;
    // Every spawn through here is DETACHED — the caller gets an id back and
    // awaits nothing.
    delete safeOptions.blocking;
    return spawnResolved(piRef, ctxRef, type, prompt, safeOptions);
  };

  /**
   * Resolve a tool's `agent_id` as an id OR a handle, so the model addresses
   * agents by the same names the user types. Ids are tried first, keeping the
   * existing behaviour exact — a handle is only consulted when the string is
   * not an id at all. Only live records: a finished one has nothing to steer
   * and no result to read. Callers still enforce the nested-ownership rejection.
   */
  const resolveAgentRef = (ref: string): AgentRecord | undefined => {
    const byId = manager.getRecord(ref);
    if (byId) return byId;
    const resolved = manager.resolveMention(ref);
    return resolved?.kind === "live" ? resolved.record : undefined;
  };

  const registryEntry = {
    waitForAll: () => manager.waitForAll(),
    hasRunning: () => manager.hasRunning(),
    spawn: spawnTopLevel,
    getRecord: (id: string) => {
      const record = manager.getRecord(id);
      return record !== undefined && isTopLevelAgent(record) ? record : undefined;
    },
    // Exposed for extensions: resolve an agent by id/prefix/name and stop it.
    resolveAgentRef,
    abort: (id: string) => manager.abort(id),
  };
  const ownsManagerRegistry = (globalThis as any)[MANAGER_KEY] === undefined;
  if (ownsManagerRegistry) {
    (globalThis as any)[MANAGER_KEY] = registryEntry;
  }

  // --- Cross-extension RPC via pi.events ---
  let currentCtx: ExtensionContext | undefined;
  // RPC handlers + the `subagents:ready` broadcast are wired on `session_start`
  // (a bound lifecycle event), not at factory time. pi runs every extension
  // factory before the `extensions:` filter and only fires lifecycle events for
  // survivors, so a child session that filtered pi-subagents out never reaches
  // session_start — and must not advertise or answer RPC it can't service
  // (currentCtx would stay undefined → spawn always "No active session"). Gating
  // here makes a filtered session behave like an absent one (#142).
  let rpcHandle: RpcHandle | undefined;
  /** Whether the `@handle` autocomplete wrapper has been stacked on pi's provider. */
  let mentionProviderRegistered = false;

  // ---- Subagent scheduler ----
  // Session-scoped: store is constructed inside session_start once sessionId
  // is available. Mirrors pi-chonky-tasks's session-scoped task store —
  // schedules reset on /new, restore on /resume.
  const scheduler = new SubagentScheduler();

  function startScheduler(ctx: ExtensionContext) {
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId) return;  // sessionId not yet available — try again on next event
      const path = resolveStorePath(ctx.cwd, sessionId);
      const store = new ScheduleStore(path);
      scheduler.start(pi, ctx, manager, store);
      pi.events.emit("subagents:scheduler_ready", { sessionId, jobCount: store.list().length });
    } catch (err) {
      // Scheduling is non-essential — log and move on so the rest of the
      // extension keeps working if e.g. .pi/ is unwritable.
      console.warn("[pi-subagents] Failed to start scheduler:", err);
    }
  }

  /**
   * Session archive (see README → Session archive): move stale subagent
   * session transcripts into `<sessionDir>/archive/`. On by default (24h idle
   * window, `session-archive.enabled: false` to opt out), and run from the main
   * session only — a child session carries its parent in the header and must
   * not sweep on its own account, or every subagent would race the same
   * archive/ dir at spawn. Best-effort by design: anything that can fail here
   * is a notify, never an exception, so startup cannot be taken down by
   * housekeeping.
   *
   * Archiving does not make a session unreachable: `findSessionOnDisk` scans
   * `archive/` directly and `resolveSessionFileOnDisk` falls back to the
   * archived sibling, so a resume keeps working after the move.
   */
  function archiveStaleSessions(ctx: ExtensionContext): void {
    try {
      const config = readArchiveConfig(ctx.cwd);
      if (!config.enabled) return;
      const sessionDir = ctx.sessionManager?.getSessionDir?.();
      if (!sessionDir) return;
      if (ctx.sessionManager?.getHeader?.()?.parentSession) return;  // subagent session
      const result = archiveSessions(sessionDir, archiveAgeMs(config.maxAgeHours));
      if (result.archived.length === 0) return;  // nothing moved, nothing to say
      const skipped = result.skipped.length > 0 ? ` · ${result.skipped.length} skipped` : "";
      ctx.ui.notify(
        `Archived ${result.archived.length} stale subagent session` +
          `${result.archived.length === 1 ? "" : "s"}${skipped}`,
        "info",
      );
    } catch (err) {
      try {
        ctx.ui.notify(`Session archive failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      } catch { /* notify itself failed — nothing left to do */ }
    }
  }

  /**
   * Periodic sweep, so a session left open for days still archives child
   * transcripts that cross the 24h window while it runs. Cheap: it re-reads the
   * config and scans one directory, on a timer, never per message.
   */
  const ARCHIVE_SWEEP_INTERVAL_MS = 30 * 60_000;
  /** Minimum gap between two sweeps, so a burst of completions costs one scan. */
  const ARCHIVE_SWEEP_MIN_GAP_MS = 5 * 60_000;
  let archiveSweepTimer: ReturnType<typeof setInterval> | undefined;
  let lastArchiveSweepAt = 0;

  function sweepArchive(ctx: ExtensionContext): void {
    lastArchiveSweepAt = Date.now();
    archiveStaleSessions(ctx);
  }

  /**
   * Sweep now, unless one ran within the last few minutes. Agent completions
   * can bunch up (a batch of four finishing together), and the 24h idle window
   * means nothing is lost by skipping the duplicate scans.
   */
  function sweepArchiveThrottled(ctx: ExtensionContext): void {
    if (Date.now() - lastArchiveSweepAt < ARCHIVE_SWEEP_MIN_GAP_MS) return;
    sweepArchive(ctx);
  }

  function startArchiveSweep(ctx: ExtensionContext): void {
    stopArchiveSweep();
    // unref: a housekeeping timer must never be what keeps the process alive.
    archiveSweepTimer = setInterval(() => sweepArchive(ctx), ARCHIVE_SWEEP_INTERVAL_MS);
    archiveSweepTimer.unref?.();
  }

  function stopArchiveSweep(): void {
    if (archiveSweepTimer === undefined) return;
    clearInterval(archiveSweepTimer);
    archiveSweepTimer = undefined;
  }

  // Capture ctx from session_start for RPC spawn handler + start the scheduler.
  // This also wires the RPC handlers and broadcasts readiness — on the first
  // bound session_start, so a filtered-out activation never advertises (#142).
  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    // 新しいセッションでは親は idle で始まる。前セッションの保留通知を持ち越さない。
    parentActive = false;
    deferredNudges.clear();
    if (ctx.hasUI) {
      widget.setUICtx(ctx.ui);
      fleet.setUICtx(ctx.ui as any);
    }
    manager.clearCompleted(true);
    // Keep the Settings screen's Session archive items in sync with pi's
    // settings. archiveStaleSessions re-reads the files itself, so this only
    // drives the UI.
    const archiveCfg = readArchiveConfig(ctx.cwd);
    archiveEnabled = archiveCfg.enabled;
    archiveAgeHours = archiveCfg.maxAgeHours;
    // Best-effort housekeeping: stale subagent transcripts move to archive/ (on
    // by default). The periodic sweep covers the ones that go stale later —
    // session_start only ever sees what was already old at launch.
    sweepArchive(ctx);
    startArchiveSweep(ctx);
    // Guard mirrors the `!scheduler.isActive()` pattern below: session_start
    // fires once per activation, but a double-bind must not leak listeners.
    if (!rpcHandle) {
      rpcHandle = registerRpcHandlers({
        events: pi.events,
        pi,
        getCtx: () => currentCtx,
        manager: {
          spawn: spawnTopLevel,
          awaitStartup: (id) => manager.awaitStartup(id),
          getRecord: (id) => manager.getRecord(id),
          // Unguarded on purpose: the stop handler now runs the top-level check
          // itself off `getRecord`, and reports the refusal instead of the
          // "Agent not found" a false from here used to be read as.
          abort: (id) => manager.abort(id),
          consumeResult: (id) => {
            const record = resolveAgentRef(id);
            // Same guard as get_subagent_result: a running agent has no result
            // to consume, and its notification is still the caller's only
            // signal that it finished.
            if (!record || record.parentAgentId) return false;
            if (record.status === "running" || record.status === "queued") return false;
            record.resultConsumed = true;
            cancelNudge(record.id);
            return true;
          },
        },
      });
      // Broadcast readiness so extensions loaded alongside us can discover us.
      // Emitting after all factories have run (rather than at factory time)
      // also avoids the race where a consumer loaded after us misses the event.
      pi.events.emit("subagents:ready", {});
    }
    if (isSchedulingEnabled() && !scheduler.isActive()) startScheduler(ctx);
    // Stack `@handle` suggestions on pi's built-in autocomplete. Registered at
    // most once per activation: pi appends wrappers to a list it never prunes,
    // so a second call would layer a duplicate provider on the first. TUI only
    // — print mode has no such method, and RPC mode's is a no-op.
    if (ctx.mode === "tui" && !mentionProviderRegistered) {
      mentionProviderRegistered = true;
      ctx.ui.addAutocompleteProvider(current =>
        createMentionProvider(
          current,
          // Plain text, not renderAgentName: the same label FleetView and the
          // widget show, but the autocomplete description cannot carry ANSI.
          () => mentionRoster(manager, mentionTypes(), type => getConfig(type).displayName),
          isAgentMentionsEnabled,
        ),
      );
    }
    // Last, and only here: CLI flag values are applied by the host AFTER every
    // extension factory has run, so this is the earliest point the real value
    // exists. Detached inside — a workflow must not hold up session startup.
    resolveWorkflowCollisions(ctx);
    runWorkflowFlag(ctx);
  });

  /** Agent types `@` can start, in the shape the roster wants. */
  const mentionTypes = (): TypeInfo[] =>
    getAvailableTypes().map(name => ({ name, description: getAgentConfig(name)?.description ?? name }));

  /**
   * `@handle message` typed at the prompt addresses that agent instead of the
   * main model — Claude Code's prompt mention, same grammar (see mention.ts).
   *
   * The handle names the *agent*, not one process, so one syntax covers its
   * whole lifecycle: message it while it runs, resume it once it has finished,
   * start it if it never ran. Everything that isn't an agent mention falls
   * through untouched, which is what keeps `@src/foo.ts summarize this`, a bare
   * `@handle`, and ordinary prose working. A delivered mention costs no
   * main-model turn; the answer arrives through the ordinary completion
   * notification either way.
   */
  pi.on("input", async (event, ctx) => {
    // Never hijack text the extension layer itself submitted (pi.sendMessage,
    // scheduled prompts) — only something a person typed can be a mention.
    if (event.source === "extension" || !isAgentMentionsEnabled()) return { action: "continue" };
    // Claiming the turn is TUI only, matching the `@` completion that teaches
    // the syntax. Pi defaults `session.prompt()` to source "interactive", so a
    // headless `pi -p "@explore …"` reaches here too — and claiming it would
    // answer with silence, which the background hold cannot fix: `handled`
    // returns from prompt() before any turn starts, so the loop that patch wraps
    // never runs (it holds subagents spawned by the Agent tool MID-turn, a
    // different path). The agent would detach, `ctx.ui.notify` is a no-op
    // outside the TUI, and print mode would exit having printed nothing.
    //
    // `model` mode has none of that problem: it queues a reminder and lets the
    // turn run, so the answer is the model's own, printed as usual. It is the
    // only branch allowed to act headlessly; everything else falls through to
    // the main model exactly as it did before mentions existed.
    const canDispatchDirectly = ctx.mode === "tui";
    if (!canDispatchDirectly && getAgentMentionMode() !== "model") return { action: "continue" };

    const mention = parseMention(event.text);
    if (!mention) return { action: "continue" };

    // `@main` addresses the main conversation, never a subagent — the one name
    // `assignHandle` refuses to allocate. An explicit escape hatch for text
    // that would otherwise read as a mention, so the prefix is dropped and the
    // rest goes to the model with its attachments intact.
    if (isReservedHandle(mention.handle)) {
      return { action: "transform", text: mention.message, ...(event.images && { images: event.images }) };
    }

    // As typed first, so an agent actually called `agent-foo` wins over Claude
    // Code's `@agent-` + `foo` spelling rather than being shadowed by it.
    const alias = stripAgentPrefix(mention.handle);
    const resolved = manager.resolveMention(mention.handle)
      ?? (alias ? manager.resolveMention(alias) : undefined);

    // Steering and resuming are direct in every mode, so headless they are not
    // available at all. Falling through here rather than dropping to the start
    // path below matters: the handle names an agent that already exists, and
    // asking the model to start another one is not what was typed.
    if (resolved && !canDispatchDirectly) return { action: "continue" };

    if (resolved?.kind === "live") {
      const record = resolved.record;
      const target = `@${record.alias ?? record.handle ?? mention.handle}`;

      if (record.status === "running" || record.status === "queued") {
        // Steering interrupts after the current tool call, exactly like the
        // steer_subagent tool. Un-consume the result so the agent's reply to
        // this message is still relayed even if the LLM read its last answer.
        record.resultConsumed = false;
        manager.steer(record.id, mention.message);
        pi.events.emit("subagents:steered", { id: record.id, message: mention.message });
        ctx.ui.notify(`Sent to ${target}`, "info");
        return { action: "handled" };
      }

      if (record.session) {
        // Both derived from the record's OWN type: a mention names an existing
        // agent, so its frontmatter is what governs — `output_transcript: false`
        // must keep holding, since record.outputFile is the sole gate every
        // downstream consumer keys off and a resume must not re-open it.
        const config = getAgentConfig(record.type);
        // 前回の一時 override が残っていれば frontmatter に戻す（失敗は握る）。
        await applyResumeModel({
          modelRegistry: ctx.modelRegistry,
          parentModel: ctx.model,
          cwd: ctx.cwd,
          notifyWarning: (msg) => ctx.ui.notify(msg, "warning"),
          frontmatterModel: config?.model,
          session: record.session,
          invocation: record.invocation,
          agentLabel: record.type,
        });
        const resumedRecord = await startBackgroundResume(ctx, record, mention.message, {
          outputTranscript: config?.outputTranscript ?? getOutputTranscriptDefault(),
          maxTurns: normalizeMaxTurns(config?.maxTurns ?? getDefaultMaxTurns()),
        });
        ctx.ui.notify(
          resumedRecord ? `Resuming ${target}` : `Could not resume ${target} — it is still running.`,
          resumedRecord ? "info" : "warning",
        );
        return { action: "handled" };
      }

      // Finished, and the 10-minute sweep already released its live session.
      // The conversation is on disk, so reopen it rather than starting a
      // second one from scratch: the record still names the file (and its
      // `.output` transcript as a last resort), and `reclaim` hands back the
      // names it is holding.
      const diskFile = resolveSessionFileOnDisk(record, ctx.sessionManager?.getSessionDir?.(), ctx.cwd);
      if (diskFile) {
        const failure = await reopenFromDisk(ctx, record, diskFile, mention.message);
        ctx.ui.notify(
          failure ? `Could not resume ${target} — ${failure}` : `Resuming ${target}`,
          failure ? "warning" : "info",
        );
        return { action: "handled" };
      }
      if (record.sessionFile || record.outputFile) {
        // The record says there WAS a conversation and it is no longer on disk
        // (a `/new` in another window, a manual delete). Starting a brand-new
        // agent instead would quietly answer a follow-up about work this agent
        // did, so say what happened and let the user decide.
        ctx.ui.notify(`Could not resume ${target} — its session is gone.`, "warning");
        return { action: "handled" };
      }
      // Nothing on disk either — like a record that never got far enough to
      // continue. Falls through to the start-fresh path below (Claude Code's
      // `no_transcript`).
    }

    // No agent under that handle — but the name may still be an agent type, in
    // which case the mention starts one.
    const typeHandle = mention.handle;
    const type = resolveHandleToType(typeHandle, getAvailableTypes())
      ?? (alias ? resolveHandleToType(alias, getAvailableTypes()) : undefined);
    if (!type) return { action: "continue" };

    // Claude Code never starts the agent itself: `@agent-<type>` becomes an
    // attachment asking the main model to do it, and the model writes the
    // agent's prompt from the conversation rather than forwarding the typed
    // text. That buys a real `Agent` tool call — transcript, per-tool widget
    // detail, tool-use-id correlation, join grouping — and a prompt with the
    // context a cold spawn lacks.
    //
    // It also costs a visible turn, spent narrating a decision the user already
    // made by typing the handle. So the turn is taken by a clone of this
    // conversation instead (mention-clone.ts): same messages, same system
    // prompt, off-screen, holding only the `Agent` tool. Nothing reaches the
    // chat, and what it starts is an ordinary top-level agent.
    if (getAgentMentionMode() === "model") {
      const label = `@${handleBase(type)}`;
      // "Prompting", not "Starting": in this mode nothing starts until the
      // off-screen clone has taken a whole model turn writing the agent's
      // prompt, and that wait is the one thing the chat cannot show. `direct`
      // says "Started" because by then it has. The distinction tells the user
      // which of the two they are waiting on.
      ctx.ui.notify(`Prompting ${label}…`, "info");
      // Not awaited: the clone runs a full model turn, and prompt() is blocked
      // until this hook returns. The user gets their prompt back immediately
      // and the agent appears in the widget when it starts.
      void runMentionClone({ ctx, type, message: mention.message, agentTool: registeredAgentTool })
        .then(async (result) => {
          if (result.spawned) return;
          // A clone that could not run must not swallow the mention: start the
          // agent the direct way rather than leaving the user with a toast and
          // nothing running.
          try {
            const id = spawnTopLevel(pi, ctx, type, mention.message, {
              description: describeMention(mention.message),
              isBackground: true,
            });
            // Same reason as the direct path below: the agent may still be
            // starting, and a failure there must reach this catch.
            await manager.awaitStartup(id);
            ctx.ui.notify(`Started ${label} directly — ${result.error}`, "warning");
          } catch (err) {
            ctx.ui.notify(
              `Could not start ${label}: ${err instanceof Error ? err.message : String(err)}`,
              "error",
            );
          }
        });
      return { action: "handled" };
    }

    try {
      // Nothing else to pass: runAgent resolves model, thinking and max turns
      // from the agent's own config when the spawn omits them, and the
      // manager's onStart/onComplete callbacks own the widget, the fleet list
      // and the completion notification — the same contract the scheduler and
      // cross-extension RPC spawns run under.
      const id = spawnTopLevel(pi, ctx, type, mention.message, {
        description: describeMention(mention.message),
        isBackground: true,
      });
      // The agent may still be starting (a worktree copy is an awaited git
      // call) — report a failure that lands there as a failed start, not as a
      // "Started" toast for an agent that never ran.
      await manager.awaitStartup(id);
      ctx.ui.notify(`Started @${handleBase(type)}`, "info");
    } catch (err) {
      ctx.ui.notify(`Could not start @${handleBase(type)}: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
    return { action: "handled" };
  });

  // 親ランの活性状態を追跡し、ラン中の完了通知を保留する（#nudge-defer）。
  // agent_settled（親が idle になった瞬間）で保留していた通知を全て送る。
  pi.on("agent_start", () => { parentActive = true; });
  pi.on("agent_settled", () => { parentActive = false; flushDeferredNudges(); });

  pi.on("session_before_switch", () => {
    manager.clearCompleted(true);
    scheduler.stop();
    stopArchiveSweep();
  });

  // On shutdown, abort all agents immediately and clean up.
  // If the session is going down, there's nothing left to consume agent results.
  pi.on("session_shutdown", async () => {
    rpcHandle?.unsubSpawn();
    rpcHandle?.unsubStop();
    rpcHandle?.unsubPing();
    rpcHandle?.unsubConsume();
    rpcHandle = undefined;
    currentCtx = undefined;
    // Only release the global slot if this activation claimed it — a child
    // session's shutdown must not delete the root session's registry entry.
    if (ownsManagerRegistry && (globalThis as any)[MANAGER_KEY] === registryEntry) {
      delete (globalThis as any)[MANAGER_KEY];
    }
    scheduler.stop();
    stopArchiveSweep();
    // Before abortAll, and not folded into it: a workflow owns a worker thread
    // as well as its children, and only its own signal terminates that.
    for (const task of workflowTasks.values()) task.abortController.abort();
    workflowTasks.clear();
    manager.abortAll();
    for (const timer of pendingNudges.values()) clearTimeout(timer);
    pendingNudges.clear();
    parentActive = false;
    deferredNudges.clear();
    fleet.dispose();
    // Awaited: it emits `session_shutdown` into every retained child session so
    // extensions bound there can release what they armed in `session_start` (#242).
    // pi awaits this handler, and the process exits right after — unawaited, those
    // handlers would never run. Internally bounded, so a hung one can't strand quit.
    await manager.dispose(pi);
  });

  // Live widget: show running agents above editor.
  // widgetMode (default "background") selects what the widget shows: "all" =
  // every agent; "background" = hide the ones a caller is awaiting inline (they
  // already render as that caller's own tool result, so showing them here too is
  // a duplicate, #118), keep everything else; "off" = hide the widget entirely.
  // Read live at render time.
  let widgetMode: WidgetMode = "background";
  function getWidgetMode(): WidgetMode { return widgetMode; }
  const widget = new AgentWidget(manager, agentActivity, getWidgetMode, isShowCostEnabled, isShowModelEnabled);
  function setWidgetMode(m: WidgetMode): void { widgetMode = m; widget.update(); }

  // Claude Code-style FleetView: navigable list of main + subagents below the editor.
  // The last two arguments keep a conversation overlay opened here identical to
  // one opened from `/agents`: same setting on the way in, same persist out.
  const fleet = new FleetList(manager, agentActivity, isShowCostEnabled, getViewerMarkdown,
    (mode) => chooseViewerMarkdown(mode, currentCtx as unknown as ExtensionCommandContext | undefined),
    getResultDisplay,
    (mode) => chooseResultDisplay(mode, currentCtx as unknown as ExtensionCommandContext | undefined));
  let fleetViewEnabled = true;
  function isFleetViewEnabled(): boolean { return fleetViewEnabled; }
  function setFleetViewEnabled(b: boolean): void { fleetViewEnabled = b; fleet.setEnabled(b); }

  // Claude Code-style `@handle message` prompt mentions. Read live by both the
  // `input` hook and the stacked autocomplete provider, so the toggle applies
  // immediately — the provider itself can never be unregistered (pi's wrapper
  // list is append-only), it just delegates everything when this is off.
  let agentMentionMode: AgentMentionMode = "model";
  function getAgentMentionMode(): AgentMentionMode { return agentMentionMode; }
  function setAgentMentionMode(mode: AgentMentionMode): void { agentMentionMode = mode; }
  // `model` and `direct` differ only in who starts a not-yet-running agent, so
  // everything that just asks "are mentions live at all" — the suggestion list,
  // the steer and resume branches — reads this instead of the mode.
  function isAgentMentionsEnabled(): boolean { return agentMentionMode !== "off"; }

  // Project/global default for writing the subagent .output transcript lives in
  // output-file.ts (both spawn paths read it). A custom agent's
  // `output_transcript` frontmatter overrides it per spawn; when the frontmatter
  // is silent, this default applies. Read live at spawn time.

  // ---- Join mode configuration ----
  let defaultJoinMode: JoinMode = 'smart';
  function getDefaultJoinMode(): JoinMode { return defaultJoinMode; }
  function setDefaultJoinMode(mode: JoinMode) { defaultJoinMode = mode; }

  // Master switch for the schedule subagent feature. Defaults to enabled.
  // Read once at extension init (before tool registration) so the Agent tool's
  // param schema reflects the persisted setting. Runtime toggles via /agents
  // → Settings short-circuit the menu entry + the execute-time addJob path
  // immediately, but the schema-level removal only takes effect on next
  // extension load (next pi session). Documented in CHANGELOG/README.
  let schedulingEnabled = true;
  function isSchedulingEnabled(): boolean { return schedulingEnabled; }
  function setSchedulingEnabled(b: boolean) { schedulingEnabled = b; }

  // Master switch for scripted workflows. Defaults to ON. Off means the
  // `SubagentWorkflow` tool is never registered: the model is not told the
  // feature exists (zero context cost) and has nothing to call. The
  // `/agents → Workflows` view and `--subagents-workflow-file` are refused too, so
  // there is no second door into the same machinery.
  //
  // `workflowsPinned` records that the answer came from the user — a boolean in
  // subagents.json, or the settings toggle — rather than from this default. It
  // is what `resolveWorkflowCollisions` checks before yielding to another
  // extension's workflow tool: a default may be overridden by what else is
  // loaded, an explicit choice may not.
  let workflowsEnabled = true;
  let workflowsPinned = false;
  function isWorkflowsEnabled(): boolean { return workflowsEnabled; }
  function isWorkflowsPinned(): boolean { return workflowsPinned; }
  function setWorkflowsEnabled(b: boolean) {
    workflowsEnabled = b;
    workflowsPinned = true;
  }

  // ---- Disable default agents configuration ----
  // When enabled, the three hardcoded default agents (general-purpose, Explore,
  // Plan) are not registered. User-defined agents from project/global custom
  // agent dirs are completely unaffected — only DEFAULT_AGENTS are suppressed.
  // Defaults to false; opt-in via `/agents → Settings` or subagents.json.
  // State lives in agent-types.ts (isDefaultsDisabled) because registerAgents
  // needs it; this wrapper just re-registers after flipping it.
  function setDisableDefaultAgents(b: boolean): void {
    setDefaultsDisabled(b);
    reloadCustomAgents(); // re-register with new setting
  }

  // ---- Agent tool description mode ----
  // "full" (default) keeps the rich Claude Code-style description; "compact"
  // swaps in a ~75% smaller one for small/local models (#91). Read once at
  // tool registration — flipping it applies on the next pi session.
  let toolDescriptionMode: ToolDescriptionMode = "full";
  function getToolDescriptionMode(): ToolDescriptionMode { return toolDescriptionMode; }
  function setToolDescriptionMode(mode: ToolDescriptionMode): void { toolDescriptionMode = mode; }

  // ---- Batch tracking for smart join mode ----
  // Collects background agent IDs spawned in the current turn for smart grouping.
  // Uses a debounced timer: each new agent resets the 100ms window so that all
  // parallel tool calls (which may be dispatched across multiple microtasks by the
  // framework) are captured in the same batch.
  let currentBatchAgents: { id: string; joinMode: JoinMode }[] = [];
  let batchFinalizeTimer: ReturnType<typeof setTimeout> | undefined;
  let batchCounter = 0;

  /** Finalize the current batch: if 2+ smart-mode agents, register as a group. */
  function finalizeBatch() {
    batchFinalizeTimer = undefined;
    const batchAgents = [...currentBatchAgents];
    currentBatchAgents = [];

    const smartAgents = batchAgents.filter(a => a.joinMode === 'smart' || a.joinMode === 'group');
    if (smartAgents.length >= 2) {
      const groupId = `batch-${++batchCounter}`;
      const ids = smartAgents.map(a => a.id);
      groupJoin.registerGroup(groupId, ids);
      // Retroactively process agents that already completed during the debounce window.
      // Their onComplete fired but was deferred (agent was in currentBatchAgents),
      // so we feed them into the group now.
      for (const id of ids) {
        const record = manager.getRecord(id);
        if (!record) continue;
        record.groupId = groupId;
        if (record.completedAt != null && !record.resultConsumed) {
          groupJoin.onAgentComplete(record);
        }
      }
    } else {
      // No group formed — send individual nudges for any agents that completed
      // during the debounce window and had their notification deferred.
      for (const { id } of batchAgents) {
        const record = manager.getRecord(id);
        if (record?.completedAt != null && !record.resultConsumed) {
          sendIndividualNudge(record);
        }
      }
    }
  }

  /**
   * Reopen a finished agent's conversation from its file on disk.
   *
   * An ordinary spawn carrying a session file — so the new record picks up the
   * widget, fleet row, transcript and completion notification unchanged — with
   * `reclaim` handing it back the names and id the finished agent held, so a
   * conversation keeps a stable identity across reopens.
   *
   * `spawnResolved`, not `spawnTopLevel`: the latter strips `resumeSessionFile`
   * and `reclaim` as untrusted, and both here come from a session file this
   * extension either wrote or located inside its own session dir.
   *
   * Returns `undefined` on success and a failure reason otherwise — the two
   * callers (the `@handle` mention and the Agent tool's resume) report it in
   * their own words. The type is resolved from the agent's own definition and
   * the generic fallback is REFUSED: reopening a conversation under another
   * agent's prompt and tools is not continuing it.
   */
  async function reopenFromDisk(
    ctx: ExtensionContext,
    agent: { id: string; type: SubagentType; handle?: string; alias?: string; description: string },
    sessionFile: string,
    prompt: string,
  ): Promise<string | undefined> {
    reloadCustomAgents();
    const dispatch = resolveSpawnType(agent.type);
    if (!dispatch.ok || dispatch.fellBackFrom !== undefined) {
      // Re-enabling the agent makes the resume work again; a failure here must
      // not discard the record that still holds the conversation.
      return `the ${agent.type} agent is no longer available`;
    }
    try {
      const id = spawnResolved(pi, ctx, dispatch.type, prompt, {
        description: agent.description,
        reclaim: { handle: agent.handle, alias: agent.alias, id: agent.id },
        resumeSessionFile: sessionFile,
        isBackground: true,
      });
      // Wait, so a startup failure (a strict worktree error, an unusable cwd)
      // is reported as one instead of being announced as a resume.
      await manager.awaitStartup(id);
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * Launch a detached resume of an existing agent and wire everything a
   * re-running agent needs: transcript anchoring, activity tracking, join-mode
   * batching, the widget/fleet refresh, and the `subagents:created` event.
   *
   * Shared by the Agent tool's `resume` branch and the `@handle message` prompt
   * mention — they differ only in how they report the outcome. Returns the
   * record, or undefined when the manager refused because the agent is still
   * running (see AgentManager.resume).
   *
   * Callers must have already established that the record has a session.
   */
  async function startBackgroundResume(
    ctx: ExtensionContext,
    existing: AgentRecord,
    prompt: string,
    opts: { outputTranscript: boolean; maxTurns?: number; toolCallId?: string; allowGit?: boolean },
  ): Promise<AgentRecord | undefined> {
    const id = existing.id;
    // 再開前のターン終了通知は古い。保留中の完了 nudge があれば先に消す。ここで
    // 消すことで Agent ツール経由と @handle mention 経由のどちらも同じようになる。
    cancelNudge(id);
    const joinMode = defaultJoinMode;
    // Assigned unconditionally: the completion notification carries this as
    // `<tool-use-id>`, so a mention-resume (which passes none) has to CLEAR the
    // id left by the spawn that created the record. Keeping it would point the
    // orchestrator's new result at a tool call that was answered runs ago.
    existing.toolCallId = opts.toolCallId;
    if (joinMode) existing.joinMode = joinMode;
    // Reuse the agent's transcript rather than starting a fresh one: the
    // path is deterministic per agent+session, so writing an initial entry
    // would truncate the previous run's turns (see ensureOutputFile).
    if (opts.outputTranscript) {
      existing.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
      ensureOutputFile(existing.outputFile);
    }
    // Anchor streaming past the turns already on disk, captured BEFORE the
    // run starts. The resumed prompt lands as an ordinary user message at
    // this index, so it is written exactly once.
    const transcriptAnchor = existing.session?.messages.length ?? 0;
    // A resumed run keeps the same AgentSession instance, so a loop streak
    // accumulated before the pause would block its first call. The model is
    // choosing afresh, not mid-loop — clear the guard so it starts clean.
    if (existing.session) {
      resetLoopGuard(existing.session);
      // The git guard lives on the session, so it outlives the pause. Re-open it
      // for one call when the caller asked (allowGit: true).
      grantGitAllowance(existing.session, opts.allowGit);
    }

    const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(opts.maxTurns, () => {
      widget.update();
    });
    // resumeAgent has no onSessionCreated — the session predates this run —
    // so seed it directly, or the widget shows no context % for the agent.
    bgState.session = existing.session;

    // No `signal`: a background spawn deliberately omits it, and a detached
    // resume must behave the same. Passing it would abort this agent when
    // the parent turn is interrupted (user Esc), while agents started in
    // that same turn keep going.
    const record = await manager.resume(id, prompt, undefined, {
      isBackground: true,
      onToolActivity: bgCallbacks.onToolActivity,
      onThinkingDelta: bgCallbacks.onThinkingDelta,
      onTextDelta: bgCallbacks.onTextDelta,
      onAssistantUsage: bgCallbacks.onAssistantUsage,
      // Fires when the run actually starts — immediately, or on queue
      // drain. Wiring it here (rather than after resume() returns) means a
      // resume stopped while still queued never started streaming, so
      // there is no subscription left behind for a later run to trip over.
      onStarted: () => {
        const rec = manager.getRecord(id);
        if (rec?.session && rec.outputFile) {
          rec.outputCleanup = streamToOutputFile(rec.session, rec.outputFile, id, ctx.cwd, transcriptAnchor);
        }
      },
    });
    if (!record) return undefined;

    if (joinMode != null && joinMode !== 'async') {
      currentBatchAgents.push({ id, joinMode });
      if (batchFinalizeTimer) clearTimeout(batchFinalizeTimer);
      batchFinalizeTimer = setTimeout(finalizeBatch, 100);
    }

    agentActivity.set(id, bgState);
    // This agent already finished once, so the widget holds a finished-age
    // for it that is past the linger limit — without clearing it, the
    // resumed run's ✓/✗ line never renders and the agent just vanishes.
    widget.markRunning(id);
    widget.ensureTimer();
    widget.update();
    fleet.ensureTimer();
    fleet.update();

    // Resume ignores subagent_type (the record keeps the type it was
    // spawned with), so report the record's own identity — a "created"
    // event carrying the caller's type would re-register the agent under
    // the wrong one in cross-extension mirrors keyed by id.
    pi.events.emit("subagents:created", {
      id,
      type: existing.type,
      description: existing.description,
      isBackground: true,
    });

    return record;
  }

  // Grab UI context from first tool execution + clear lingering widget on new turn
  pi.on("tool_execution_start", async (_event, ctx) => {
    widget.setUICtx(ctx.ui as UICtx);
    fleet.setUICtx(ctx.ui as unknown as FleetUICtx);
    widget.onTurnStart();
  });

  /** Build the full type list text dynamically from available agents only. */
  const buildTypeListText = () => {
    const available = getAvailableTypes();

    return available.map((name) => {
      const cfg = getAgentConfig(name);
      const modelSuffix = cfg?.model ? ` (${getModelLabelFromConfig(cfg.model)})` : "";
      const toolsSuffix = ` (Tools: ${formatToolsSuffix(cfg)})`;
      return `- ${name}: ${cfg?.description ?? name}${modelSuffix}${toolsSuffix}`;
    }).join("\n");
  };

  /** First sentence of an agent description — for the compact type list. */
  const firstSentence = (text: string): string => {
    const match = text.match(/^.*?[.!?](?=\s|$)/s);
    return (match ? match[0] : text).replace(/\s+/g, " ").trim();
  };

  /** Compact type list: one line per agent, first sentence only. */
  const buildCompactTypeListText = () =>
    getAvailableTypes().map((name) => {
      const cfg = getAgentConfig(name);
      return `- ${name}: ${firstSentence(cfg?.description ?? name)} (Tools: ${formatToolsSuffix(cfg)})`;
    }).join("\n");

  /** Derive a short model label from a model string. */
  function getModelLabelFromConfig(model: string): string {
    // チェーン指定時は先頭（プライマリ）のラベルを表示する。
    const head = parseModelChain(model)[0] ?? model;
    // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" → "claude-sonnet-4-6")
    const name = head.includes("/") ? head.split("/").pop()! : head;
    // Strip trailing date suffix (e.g. "claude-haiku-4-5-20251001" → "claude-haiku-4-5")
    return name.replace(/-\d{8}$/, "");
  }

  // Apply persisted settings on startup and emit `subagents:settings_loaded`.
  // Global + project merged; missing → defaults; corrupt file emits a warning
  // to stderr and falls back to defaults.
  applyAndEmitLoaded(
    {
      setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
      setDefaultMaxTurns,
      setGraceTurns,
      setDefaultJoinMode,
      setSchedulingEnabled,
      setScopeModels: setScopeModelsEnabled,
      setStrictAgentFiles: (b) => { strictAgentFiles = b; },
      setDisableDefaultAgents: setDisableDefaultAgents,
      setToolDescriptionMode: setToolDescriptionMode,
      setFleetView: setFleetViewEnabled,
      setAgentMentions: setAgentMentionMode,
      setRememberAgents,
      setWidgetMode: setWidgetMode,
      setOutputTranscript: setOutputTranscriptDefault,
      setWorktreeIsolation: setWorktreeIsolationEnabled,
      setWorkflowsEnabled: setWorkflowsEnabled,
      setMaxSubagentDepth: setMaxSubagentDepth,
      setFallbackSubagent: setFallbackSubagent,
      setReportUsage,
      setShowCost,
      setShowModel,
      setViewerMarkdown,
      setResultDisplay,
      setLoopDetectionEnabled,
      setGitProtectionEnabled,
      setAllowModelFallback,
      setEarlyReturnDetectionEnabled,
      setEarlyReturnMaxSteers,
      setSystemOneConfig,
    },
    (event, payload) => pi.events.emit(event, payload),
  );

  // ---- Agent tool ----

  // Schedule param + its guideline are gated on `schedulingEnabled` (read once
  // at registration; flipping the setting later requires next pi session for
  // the schema to update). Defining the shape once and spreading it via Partial
  // preserves Type.Object's inference when present and produces a
  // `schedule`-free schema when absent — zero LLM-context cost in disabled mode.
  const scheduleParamShape = {
    schedule: Type.Optional(
      Type.String({
        description:
          'Opt-in only — fire later instead of now. Omit to run immediately (the default, almost always correct). ' +
          'Formats: 6-field cron ("0 0 9 * * 1" = 9am Mon), interval ("5m"/"1h"), one-shot ("+10m" or ISO). ' +
          'Forces background; incompatible with inherit_context and resume. Returns job ID.',
      }),
    ),
  };
  const scheduleParam: Partial<typeof scheduleParamShape> =
    isSchedulingEnabled() ? scheduleParamShape : {};

  const scheduleGuideline = isSchedulingEnabled()
    ? `\n- Use \`schedule\` only when the user explicitly asked for scheduled / recurring / delayed execution (e.g. "every Monday", "in an hour"). Don't auto-schedule from vague intent like "monitor X" — run once now or ask.`
    : "";

  // Same trade as scheduleParam/scheduleGuideline above: `isolationParam` drops
  // the field from the schema when the project set `worktreeIsolation: false`,
  // so the prose has to go with it. Left in, it would teach the model to pass a
  // parameter that isn't declared — accepted (TypeBox sets no
  // `additionalProperties: false`) and then silently dropped by the resolver.
  // With no per-result note by design, the model would have every reason to go
  // on reporting a `pi-agent-*` branch that was never created.
  const isolationGuideline = isWorktreeIsolationEnabled()
    ? `\n- Use isolation: "worktree" to give the agent its own git worktree (safe parallel file modifications); leave it unset, or pass "off", for none. The worktree is removed when the agent finishes; if it made changes, they are committed to a branch and the branch is named in the result.`
    : "";

  const isolationCompactGuideline = isWorktreeIsolationEnabled()
    ? `\n- isolation: "worktree" gives the agent its own git worktree (removed on completion); changes land on a branch named in the result.`
    : "";

  // Compact Agent tool description (#91, `toolDescriptionMode: "compact"`) —
  // the same load-bearing facts as the full version at ~75% fewer tokens, for
  // small/local models. Per-option details live in the param descriptions.
  const compactAgentToolDescription = `Launch an autonomous agent for complex, multi-step tasks. Agent types:
${buildCompactTypeListText()}

Custom agents: .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global).

Notes:
- description: 3-5 words (shown in UI). Prompts must be self-contained — the agent has not seen this conversation.
- Parallel work: one message, multiple Agent calls — they run concurrently.
- Subagents always run in the background: the call returns an agent ID immediately and you are notified when one completes. Never fabricate or predict a pending agent's results — if the user asks before the notification arrives, say it's still running.
- The result is not shown to the user — summarize it for them. Verify an agent's claimed code changes before reporting work done.
- resume continues a previous agent by ID; steer_subagent interrupts a running one mid-run, or resumes a finished one with your message as its next instruction.${isolationCompactGuideline}`;

  const fullAgentToolDescription = `Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${buildTypeListText()}

Custom agents can be defined in .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.

When using the Agent tool, specify a subagent_type parameter to select which agent type to use.

## When not to use

If the target is already known, use a direct tool — \`read\` for a known path, \`grep\`/\`find\` for a specific symbol or string. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.

## Usage notes

- Always include a short (3-5 word) description summarizing what the agent will do (shown in UI).
- When you launch multiple agents for independent work, send them in a single message with multiple tool uses so they run concurrently. If the user specifies that they want you to run agents "in parallel", you MUST send a single message with multiple Agent tool use content blocks.
- When the agent is done, it returns a single message back to you. The result is not visible to the user — to show the user, send a text message with a concise summary.
- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting the work as done.
- Agents run in the background. The call returns an agent ID immediately and you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- **Don't race**: after launching an agent, you know nothing about its results. Never fabricate or predict them in any format — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the agent is still running — give status, not a guess.
- Use resume with an agent ID to continue a previous agent's work. A new (non-resume) Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
- Use steer_subagent to send a message to a background agent: on a running one it interrupts after the current tool execution, on a finished one (completed/stopped/errored) it resumes the agent in the background with your message as its next instruction.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, etc.), since it is not aware of the user's intent.
- If an agent's description says it should be used proactively, try to use it without the user having to ask for it first.
- Use model to specify a different model (as "provider/modelId", or fuzzy e.g. "haiku", "sonnet").
- Use thinking to control extended thinking level.
- Use inherit_context if the agent needs the parent conversation history.${isolationGuideline}${scheduleGuideline}

## Writing the prompt

Brief the agent like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why.
- Describe what you've already learned or ruled out.
- Give enough context about the surrounding problem that the agent can make judgment calls rather than just following a narrow instruction.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

Terse command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Those phrases push synthesis onto the agent instead of doing it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change.`;

  // `toolDescriptionMode: "custom"` — user-authored description with live
  // dynamic parts. Project file wins over global; missing/empty falls back to
  // "full" (a stale fallback beats a blank tool description). Only the prose
  // is customizable — the parameter schema stays code-owned.
  const renderToolDescriptionTemplate = (template: string): string => {
    const vars: Record<string, () => string> = {
      typeList: buildTypeListText,
      compactTypeList: buildCompactTypeListText,
      agentDir: getAgentDir,
      isolationGuideline: () => isolationGuideline,
      scheduleGuideline: () => scheduleGuideline,
    };
    // Replacement callback (not a string) — agent descriptions may contain `$&` etc.
    return template.replace(/\{\{(\w+)\}\}/g, (raw, name: string) => {
      if (vars[name]) return vars[name]();
      console.warn(`[pi-subagents] agent-tool-description.md: unknown placeholder ${raw} left as-is`);
      return raw;
    });
  };

  const loadCustomToolDescription = (): string | undefined => {
    for (const path of [
      join(process.cwd(), ".pi", "agent-tool-description.md"),
      join(getAgentDir(), "agent-tool-description.md"),
    ]) {
      try {
        if (!existsSync(path)) continue;
        const text = readFileSync(path, "utf-8").trim();
        if (text) return renderToolDescriptionTemplate(text);
        console.warn(`[pi-subagents] ${path} is empty — ignoring`);
      } catch (err) {
        console.warn(`[pi-subagents] failed to read ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return undefined;
  };

  const agentToolDescription = (() => {
    const mode = getToolDescriptionMode();
    if (mode === "compact") return compactAgentToolDescription;
    if (mode === "custom") {
      const custom = loadCustomToolDescription();
      if (custom) return custom;
      console.warn('[pi-subagents] toolDescriptionMode is "custom" but no agent-tool-description.md found — using "full"');
    }
    return fullAgentToolDescription;
  })();

  // Held rather than registered inline: the mention clone reuses this exact
  // definition, so the agent it starts is an ordinary top-level spawn instead
  // of a second implementation that has to be kept in step with this one.
  const agentTool = defineTool({
    name: SUBAGENT_TOOL_NAMES.AGENT,
    label: "Agent",
    description: agentToolDescription,
    promptSnippet: "Launch autonomous sub-agents for complex multi-step tasks",
    promptGuidelines: [
      "Use Agent with specialized agents when the task matches an agent type's description. Subagents are valuable for parallelizing independent queries or for protecting the main context window from excessive results, but should not be used excessively when not needed. Importantly, avoid duplicating work that subagents are already doing — if you delegate research to a subagent, do not also perform the same searches yourself.",
      "For broad codebase exploration or research, spawn Agent with an appropriate subagent_type (e.g. Explore). Otherwise use direct tools (read, grep, find) when the target is already known.",
      "When an agent runs in the background, you will be notified on completion — do not poll or sleep waiting for it. Continue with other work instead.",
      "Trust but verify: an agent's summary describes intent, not outcome. When an agent writes or edits code, check the actual changes before reporting work as done.",
    ],
    parameters: Type.Object({
      prompt: Type.String({
        description: "The task for the agent to perform.",
      }),
      description: Type.String({
        description: "A short (3-5 word) description of the task (shown in UI).",
      }),
      name: Type.Optional(
        Type.String({
          description:
            'Optional memorable name for this agent, e.g. "auth-audit", so it can be addressed as `@name` at the prompt and by steer_subagent / get_subagent_result. Letters, digits, `_` and `-`. Worth setting when several agents of the same type run at once; omit for one-off work. The agent stays reachable by its type either way.',
        }),
      ),
      subagent_type: Type.String({
        description: `The type of specialized agent to use. Available types: ${getAvailableTypes().join(", ")}. Custom agents from .pi/agents/*.md (project) or ${getAgentDir()}/agents/*.md (global) are also available.`,
      }),
      model: Type.Optional(
        Type.String({
          description:
            'Optional model override. Accepts "provider/modelId" or fuzzy name (e.g. "haiku", "sonnet"). Comma-separated list (e.g. "provider/modelA, provider/modelB") falls back to the next model on usage-limit errors (429/quota). Omit to use the agent type\'s default.',
        }),
      ),
      thinking: Type.Optional(
        Type.String({
          description: `Thinking level: ${THINKING_LEVELS.join(", ")}. Overrides agent default.`,
        }),
      ),
      max_turns: Type.Optional(
        Type.Number({
          description: "Maximum number of agentic turns before stopping. Omit for unlimited (default).",
          minimum: 1,
        }),
      ),
      resume: Type.Optional(
        Type.String({
          description: "Optional agent ID to resume from. Continues from previous context. Detached like any other spawn — you are notified on completion. An agent can only be resumed once its current run has finished — use steer_subagent to reach one mid-run.",
        }),
      ),
      isolated: Type.Optional(
        Type.Boolean({
          description: "If true, agent gets no extension/MCP tools — only built-in tools.",
        }),
      ),
      allowGit: Type.Optional(
        Type.Boolean({
          description:
            "If true, allow the subagent to run git write/destroy commands that are otherwise blocked " +
            "(commit, checkout, stash, reset, …). Optional, defaults to false.",
        }),
      ),
      inherit_context: Type.Optional(
        Type.Boolean({
          description: "If true, fork parent conversation into the agent. Default: false (fresh context).",
        }),
      ),
      ...isolationParam(isWorktreeIsolationEnabled()),
      ...scheduleParam,
    }),

    // ---- Custom rendering: Claude Code style ----

    renderCall(args, theme, context) {
      // A badge closes its own background, which would clear the tool block's row tint
      // for the rest of the line, so the badge restores it. The tint is opened here too:
      // the TUI's Box paints it, but HTML export takes it from CSS, and restoring a
      // background the line never opened is what banded the export before. The line is
      // deliberately left open — Box.applyBackgroundToLine pads to width and *then*
      // wraps, so closing here would leave that padding untinted, and HTML export closes
      // any open span per line anyway. No badge means no tint, so an uncolored agent
      // renders exactly the line it always did.
      const rowBackground = hasAgentBadge(args.subagent_type)
        ? theme.getBgAnsi(context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg")
        : "";
      const desc = args.description ?? "";
      const name = renderAgentName(args.subagent_type, theme, {
        fallbackColor: "toolTitle",
        restoreBackground: rowBackground,
        bold: true,
      });
      return new Text(rowBackground + "▸ " + name + (desc ? "  " + theme.fg("muted", desc) : ""), 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, renderContext) {
      const details = result.details as AgentDetails | undefined;
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      // Pi reports pre-execution failures (extension block, abort, argument
      // validation) as `{ content: [reason], details: {} }` with isError set —
      // no status to render, so show the reason instead of inventing one (#199).
      if (renderContext.isError || !details?.status) {
        return new Text(text, 0, 0);
      }

      // Helper: build "haiku · thinking: high · ↻5≤30 · 3 tool uses · 33.8k tokens" stats string
      const stats = (d: AgentDetails) => {
        const parts: string[] = [];
        if (d.modelName) parts.push(d.modelName);
        if (d.tags) parts.push(...d.tags);
        if (d.turnCount != null && d.turnCount > 0) {
          parts.push(formatTurns(d.turnCount, d.maxTurns));
        }
        if (d.toolUses > 0) parts.push(`${d.toolUses} tool use${d.toolUses === 1 ? "" : "s"}`);
        if (d.tokens) parts.push(d.tokens);
        if (showCost) {
          const costText = formatCost(d.cost ?? 0);
          if (costText) parts.push(costText);
        }
        return parts.map(p => fgPreservingNestedStyles(theme, "dim", p)).join(" " + theme.fg("dim", "·") + " ");
      };

      // ---- While running (streaming) ----
      if (isPartial || details.status === "running") {
        const frame = SPINNER[details.spinnerFrame ?? 0];
        const s = stats(details);
        return renderRunningAgentStatus(frame, s, details.activity ?? "thinking…", theme);
      }

      // ---- Background agent launched ----
      if (details.status === "background") {
        return new Text(theme.fg("dim", `  ⎿  Running in background (ID: ${details.agentId})`), 0, 0);
      }

      // ---- Completed / Steered ----
      if (details.status === "completed" || details.status === "steered") {
        const duration = formatMs(details.durationMs);
        const isSteered = details.status === "steered";
        const icon = isSteered ? theme.fg("warning", "✓") : theme.fg("success", "✓");
        const s = stats(details);
        let line = icon + (s ? " " + s : "");
        line += " " + theme.fg("dim", "·") + " " + theme.fg("dim", duration);

        if (expanded) {
          const resultText = result.content[0]?.type === "text" ? result.content[0].text : "";
          if (resultText) {
            const lines = resultText.split("\n").slice(0, 50);
            for (const l of lines) {
              line += "\n" + theme.fg("dim", `  ${l}`);
            }
            if (resultText.split("\n").length > 50) {
              line += "\n" + theme.fg("muted", "  ... (use get_subagent_result with verbose for full output)");
            }
          }
        } else {
          const doneText = isSteered ? "Wrapped up (turn limit)" : "Done";
          line += "\n" + theme.fg("dim", `  ⎿  ${doneText}`);
        }
        return new Text(line, 0, 0);
      }

      // ---- Stopped (user-initiated abort) ----
      if (details.status === "stopped") {
        const s = stats(details);
        let line = theme.fg("dim", "■") + (s ? " " + s : "");
        line += "\n" + theme.fg("dim", "  ⎿  Stopped");
        return new Text(line, 0, 0);
      }

      // Anything left ("queued", or a status added later) has no rendering of
      // its own — the turn-limit wording below must not be the catch-all.
      if (details.status !== "error" && details.status !== "aborted") {
        return new Text(text, 0, 0);
      }

      // ---- Error / Aborted (hard max_turns) ----
      const s = stats(details);
      let line = theme.fg("error", "✗") + (s ? " " + s : "");

      if (details.status === "error") {
        line += "\n" + theme.fg("error", `  ⎿  Error: ${details.error ?? "unknown"}`);
      } else {
        line += "\n" + theme.fg("warning", "  ⎿  Aborted (max turns exceeded)");
      }

      return new Text(line, 0, 0);
    },

    // ---- Execute ----

    execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
      // Ensure we have UI context for widget rendering
      widget.setUICtx(ctx.ui as UICtx);

      // Reload custom agents so new project/global .md files are picked up without restart
      reloadCustomAgents();

      const rawType = params.subagent_type as SubagentType;
      // Single decision point for dispatch (#183): unknown, disabled and
      // case-ambiguous types are refused here, BEFORE anything spawns, so a
      // background or scheduled call can't start running the wrong agent while
      // the caller is still unaware. `fallbackSubagent` decides whether an
      // unresolvable type falls back or fails closed.
      const dispatch = resolveSpawnType(rawType);
      // `resume` replays a stored session and ignores `subagent_type` entirely,
      // but the parameter is required by the schema — so gating it here would
      // make a live agent unresumable the moment its type is deleted, disabled,
      // or gains a case-clashing sibling. Only a real spawn is gated.
      if (!dispatch.ok && !params.resume) return textResult(dispatch.message);
      const subagentType = dispatch.ok ? dispatch.type : rawType;
      // What the caller actually asked for, named once: `fellBackFrom` is "" for
      // a blank request, so reading it inline invites the `??`-vs-`||` slip that
      // once persisted an empty type into a scheduled job.
      const requestedType = (dispatch.ok && dispatch.fellBackFrom) || subagentType;
      // Computed at resolution rather than after the run, so every branch carries
      // it. Resume deliberately doesn't: it replays the stored
      // session and ignores `subagent_type` entirely, so a note about type
      // substitution would be describing something that didn't happen.
      const fallbackNote = dispatch.ok && dispatch.fellBackFrom !== undefined
        ? `Note: Unknown agent type "${dispatch.fellBackFrom}" — using ${resolveType(subagentType) ? subagentType : "the fallback agent config"}.\n\n`
        : "";

      const displayName = getDisplayName(subagentType);

      // Get agent config (if any)
      const customConfig = getAgentConfig(subagentType);

      const resolvedConfig = resolveAgentInvocationConfig(customConfig, params, {
        worktreeAllowed: isWorktreeIsolationEnabled(),
      });

      // Caller parameters win over the agent file's frontmatter
      // (resolveAgentInvocationConfig), so resolve the effective input here.
      // カンマ連鎖の指定時は先頭のみここで解決し、残りはフォールバック先として
      // spawn 経由で runAgent へ渡す（切替時に遅延解決される）。
      let model = ctx.model;
      let modelFallbacks: string[] | undefined;
      if (resolvedConfig.modelInput) {
        // 連鎖（カンマ区切り）を先頭から順に解決し、最初に登録済みのモデルを採用
        // する。先頭（params.model / frontmatter 第1モデル）が未登録でも連鎖内の
        // 後続モデルが登録済みならそれを使う（Model not found での即死を避ける）。
        // 連鎖全体が失敗した場合のみ、親モデルへの黙ったフォールバックではなく
        // 明示エラーを返す（#2564 の素通り防止は残す）。
        const chainResolved = resolveChainModel(resolvedConfig.modelInput, ctx.modelRegistry);
        if (chainResolved === undefined) {
          const chainHead = parseModelChain(resolvedConfig.modelInput)[0] ?? resolvedConfig.modelInput;
          return textResult(resolveModel(chainHead, ctx.modelRegistry));
        }
        model = chainResolved.resolved;
        // 採用モデルより後ろの全候補 ＋ frontmatter 連鎖（重複排除）をフォールバック先に。
        const built = buildResolvedModelAndFallbacks(
          chainResolved,
          resolvedConfig.modelInput,
          customConfig?.model,
        );
        modelFallbacks = built.fallbacks;
      }

      // allowModelFallback === false で frontmatter がモデルを固定しているなら、
      // 別モデルへの明示指定を拒否する（spawn 経路のハードロック）。同一モデル
      // なら guardModelLock は素通りするため、frontmatter 由来・親継承には無害。
      const lockMsg = guardModelLock({
        allowFallback: isAllowModelFallback(),
        modelRegistry: ctx.modelRegistry,
        frontmatterModel: customConfig?.model,
        requestedModel: model,
        agentLabel: customConfig?.displayName ?? subagentType,
      });
      if (lockMsg) return textResult(lockMsg);

      // Scope validation: the effective resolved model is checked against the
      // user's enabledModels list. Policy (hard error vs warn-and-proceed) lives
      // in model-scope.ts so the nested delegation tools apply the same rule.
      const scopeVerdict = checkModelScope({
        model,
        cwd: ctx.cwd,
        modelRegistry: ctx.modelRegistry,
        callerSupplied: resolvedConfig.modelFromParams,
        agentLabel: customConfig?.displayName ?? subagentType,
        modelInput: resolvedConfig.modelInput,
      });
      if (scopeVerdict.kind === "error") return textResult(scopeVerdict.message);
      if (scopeVerdict.kind === "warn") ctx.ui.notify(scopeVerdict.message, "warning");

      const thinking = resolvedConfig.thinking;
      const inheritContext = resolvedConfig.inheritContext;
      const isolated = resolvedConfig.isolated;
      const isolation = resolvedConfig.isolation;
      // Whether this spawn writes its .output transcript. Per-agent
      // frontmatter (`output_transcript`) wins; otherwise the project/global
      // default applies. `attachTranscript` below is the SOLE gate — every
      // downstream consumer keys off record.outputFile being set, so no spawn
      // path can re-enable the transcript by accident.
      const outputTranscript = customConfig?.outputTranscript ?? getOutputTranscriptDefault();
      const attachTranscript = (rec: AgentRecord | undefined, agentId: string): void => {
        if (!rec || !outputTranscript) return;
        rec.outputFile = createOutputFilePath(ctx.cwd, agentId, ctx.sessionManager.getSessionId());
        writeInitialEntry(rec.outputFile, agentId, params.prompt, ctx.cwd);
      };

      // Unconditional, not "only when it differs from the parent": a thinking
      // level reads as a property of a model, and an agent that inherited the
      // parent's model used to show the level with nothing to attach it to.
      // This is the pre-session snapshot — agent-manager overwrites it with the
      // effective values the moment a session reports them.
      const { modelName, modelId } = model ? describeModel(model) : { modelName: undefined, modelId: undefined };
      // Note: requested* は省略。resolveAgentInvocationConfig の overridden は常時
      // undefined のため、設定しても buildInvocationTags には何も届かない。
      const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurns());
      const agentInvocation: AgentInvocation = {
        modelName,
        modelId,
        thinking,
        // Explicit value only — the default fallback would just add noise.
        // Normalize so `0` (unlimited) doesn't surface as a misleading "max turns: 0".
        maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
        isolated,
        inheritContext,
        isolation,
      };
      // Tool-result render shows the mode label too; viewer's header already does.
      const modeLabel = getPromptModeLabel(subagentType);
      const { tags: invocationTags } = buildInvocationTags(agentInvocation);
      const agentTags = modeLabel ? [modeLabel, ...invocationTags] : invocationTags;
      const detailBase = {
        displayName,
        description: params.description,
        subagentType,
        modelName,
        tags: agentTags.length > 0 ? agentTags : undefined,
      };

      /**
       * `detailBase` for a record that exists, which outranks it: the base is a
       * snapshot of what this call REQUESTED, and pi may have resolved a
       * different model or clamped the thinking level (agent-manager writes the
       * effective values back when the session reports them). A resume applies
       * the call's model/thinking onto the live session via setModel /
       * setThinkingLevel and writes them back to the invocation, so rendering
       * the base there shows the settings the resumed run actually uses.
       *
       * The mode label is rebuilt rather than carried over: it hangs off the
       * agent TYPE, not the invocation, so tags taken straight from
       * buildInvocationTags would silently drop `twin`.
       */
      const detailBaseFor = (rec: AgentRecord | undefined): typeof detailBase => {
        if (!rec?.invocation) return detailBase;
        const type = rec.type;
        const { modelName: recModelName, tags } = buildInvocationTags(rec.invocation);
        const recModeLabel = getPromptModeLabel(type);
        const recTags = recModeLabel ? [recModeLabel, ...tags] : tags;
        return {
          displayName: getDisplayName(type),
          description: rec.description,
          subagentType: type,
          modelName: recModelName,
          tags: recTags.length > 0 ? recTags : undefined,
        };
      };

      // ---- Schedule: register a job, don't spawn now ----
      if (params.schedule) {
        if (!isSchedulingEnabled()) {
          return textResult("Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.");
        }
        if (params.resume) {
          return textResult("Cannot combine `schedule` with `resume` — schedules create fresh agents.");
        }
        if (params.inherit_context) {
          return textResult("Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.");
        }
        if (!scheduler.isActive()) {
          return textResult("Scheduler is not active in this session yet. Try again after the session has fully started.");
        }
        try {
          const job = scheduler.addJob({
            name: params.description as string,
            description: params.description as string,
            schedule: params.schedule as string,
            // The caller's own name, not the substitute — the scheduler re-resolves
            // at fire time, and the original is what a user edits.
            subagent_type: requestedType,
            prompt: params.prompt as string,
            model: params.model as string | undefined,
            thinking: thinking,
            max_turns: effectiveMaxTurns,
            isolated: isolated,
            isolation: isolation,
          });
          const next = scheduler.getNextRun(job.id);
          return textResult(
            `${fallbackNote}Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}). ` +
            `Next run: ${next ?? "(unknown)"}. ` +
            `Manage via /agents → Scheduled jobs.`,
          );
        } catch (err) {
          return textResult(err instanceof Error ? err.message : String(err));
        }
      }

      /**
       * Spawn a detached reopen of a conversation found on disk and render the
       * tool's answer. Shared by the two disk lookups below, so both report the
       * same shape. A spawn-time failure (a strict worktree error, an unusable
       * cwd) is a start failure, not "Agent not found".
       */
      const openFromDisk = (
        type: string,
        sessionFile: string,
        description: string,
        reclaim?: { handle?: string; alias?: string; id?: string },
      ) => {
        let spawnedId: string;
        try {
          spawnedId = spawnResolved(pi, ctx, type, params.prompt, {
            description,
            resumeSessionFile: sessionFile,
            reclaim,
            isBackground: true,
            model,
            thinkingLevel: thinking,
            maxTurns: effectiveMaxTurns,
            isolated,
            isolation,
          });
        } catch (err) {
          return textResult(`Agent failed to start from disk: "${params.resume}". ${err instanceof Error ? err.message : String(err)}`);
        }
        const rec = manager.getRecord(spawnedId);
        const isQueued = rec?.status === "queued";
        return textResult(
          `Agent ${isQueued ? "queued" : "resumed"} from disk in background.\n` +
          `Agent ID: ${spawnedId}\n` +
          `Type: ${type}\n` +
          (rec?.outputFile ? `Output file: ${rec.outputFile}\n` : "") +
          (isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
          `\nYou will be notified when this agent completes.\n` +
          `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.`,
          rec ? { ...detailBaseFor(rec), toolUses: rec.toolUses, tokens: "", durationMs: 0, status: "background" as const, agentId: spawnedId } : undefined,
        );
      };

      // Resume existing agent. Two lookup stages, in order of fidelity:
      //   (1) memory — resolveRecord handles id, handle/alias and a unique id
      //       prefix. A record whose live session the sweep already released is
      //       still a memory hit: it names the conversation's file, so the
      //       resume reopens that instead of answering "no active session".
      //   (2) disk — findSessionOnDisk covers the session dir, archive/ and a
      //       session rebuilt from a `.output` transcript, which is what keeps
      //       an agent reachable after its record is gone (24h retention, a
      //       session switch, or a fresh process).
      if (params.resume) {
        const existing = manager.resolveRecord(params.resume);
        if (!existing || !isTopLevelAgent(existing)) {
          // raw パス受付の fence 用: この拡張が把握済みのセッションファイル
          // 集合（live レコードの分）のみ信頼する。
          const knownSessionFiles = new Set<string>();
          for (const rec of manager.listAgents()) {
            if (rec.sessionFile) knownSessionFiles.add(rec.sessionFile);
          }
          const diskMatch = await findSessionOnDisk(ctx.cwd, params.resume, {
            sessionDir: ctx.sessionManager?.getSessionDir?.(),
            knownFiles: knownSessionFiles,
          });
          if (diskMatch && existsSync(diskMatch.path)) {
            reloadCustomAgents();
            const dispatch = resolveSpawnType(diskMatch.type);
            // The Agent tool deliberately falls back to general-purpose for an
            // unresolvable type (#183). A resume must not inherit that:
            // reopening under a different agent's prompt and tools is not
            // continuing the conversation, so it falls to `Agent not found`.
            if (dispatch.ok && dispatch.fellBackFrom === undefined) {
              return openFromDisk(
                dispatch.type,
                diskMatch.path,
                params.description ?? diskMatch.name ?? `Resumed ${dispatch.type}`,
              );
            }
          }
          return textResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
        }

        // Steering only. `manager.resume` refuses a running/queued record too,
        // but the rejection has to happen BEFORE any setModel — a model change
        // appends a model_change entry to the transcript and breaks the prompt
        // cache of the run that is still going.
        if (existing.status === "running" || existing.status === "queued") {
          return textResult(
            `Agent "${params.resume}" is still ${existing.status} — it can only be resumed once its current run finishes.\n` +
            `Use steer_subagent to send it a message mid-run, or get_subagent_result to wait for it.`,
          );
        }

        // Finished, and its live session was released by the sweep. The
        // conversation is on disk (session file, archive/ sibling, or a session
        // rebuilt from the `.output` transcript), so reopen it there.
        if (!existing.session) {
          const diskFile = resolveSessionFileOnDisk(
            existing,
            ctx.sessionManager?.getSessionDir?.(),
            ctx.cwd,
          );
          if (!diskFile) {
            return textResult(`Agent "${params.resume}" has no session to resume.`);
          }
          reloadCustomAgents();
          const dispatch = resolveSpawnType(existing.type);
          if (!dispatch.ok || dispatch.fellBackFrom !== undefined) {
            return textResult(`Agent "${params.resume}" can no longer be resumed: the ${existing.type} agent is not available.`);
          }
          return openFromDisk(
            dispatch.type,
            diskFile,
            // eslint-disable-next-line
            params.description ?? existing.description,
            { handle: existing.handle, alias: existing.alias, id: existing.id },
          );
        }
        const resumeModelError = await applyResumeModel({
          modelRegistry: ctx.modelRegistry,
          parentModel: ctx.model,
          cwd: ctx.cwd,
          notifyWarning: (msg) => ctx.ui.notify(msg, "warning"),
          modelInput: params.model as string | undefined,
          frontmatterModel: getAgentConfig(existing.type)?.model,
          session: existing.session,
          invocation: existing.invocation,
          agentLabel: existing.type,
        });
        if (resumeModelError) return textResult(resumeModelError);
        if (thinking) {
          try {
            existing.session.setThinkingLevel(thinking);
            if (existing.invocation) {
              existing.invocation.thinking = thinking;
            }
          } catch {
            /* ignore clamping errors */
          }
        }

        // Resume is always detached: the run notifies on completion, mirroring a
        // background spawn, so the main loop is never blocked waiting on it.
        {
          const id = existing.id;

          const record = await startBackgroundResume(ctx, existing, params.prompt, {
            outputTranscript,
            maxTurns: effectiveMaxTurns,
            toolCallId,
            allowGit: params.allowGit === true,
          });
          if (!record) {
            return textResult(`Failed to resume agent "${params.resume}".`);
          }

          const isQueued = record.status === "queued";
          return textResult(
            `Agent ${isQueued ? "queued" : "resumed"} in background.\n` +
            `Agent ID: ${id}\n` +
            `Type: ${existing.type}\n` +
            (record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
            (isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
            `\nYou will be notified when this agent completes.\n` +
            `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.`,
            { ...detailBaseFor(record), toolUses: record.toolUses, tokens: "", durationMs: 0, status: "background" as const, agentId: id },
          );
        }
      }
      // Background execution — the only one: every spawn is detached.
      {
        const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(effectiveMaxTurns, () => {
          widget.update();
        });

        // Wrap onSessionCreated to wire output file streaming.
        // The callback lazily reads record.outputFile (set right after spawn)
        // rather than closing over a value that doesn't exist yet.
        let id: string;
        const origBgOnSession = bgCallbacks.onSessionCreated;
        bgCallbacks.onSessionCreated = (session: any) => {
          origBgOnSession(session);
          const rec = manager.getRecord(id);
          if (rec?.outputFile) {
            rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, ctx.cwd);
          }
        };

        // A throw here means the agent never started. Let it out: pi marks a
        // tool call failed only when execute throws, and a returned message
        // reads to the model as a subagent that ran and reported this (#179).
        id = manager.spawn(pi, ctx, subagentType, params.prompt, {
          description: params.description,
          name: params.name as string | undefined,
          model,
          modelFallbacks,
          maxTurns: effectiveMaxTurns,
          isolated,
          inheritContext,
          thinkingLevel: thinking,
          isBackground: true,
          isolation,
          invocation: agentInvocation,
          rootSessionId: ctx.sessionManager.getSessionId(),
          allowGitOnce: params.allowGit === true,
          ...bgCallbacks,
        });

        // Set output file + join mode synchronously after spawn, before the
        // event loop yields — onSessionCreated is async so this is safe.
        const joinMode = defaultJoinMode;
        const record = manager.getRecord(id);
        if (record) {
          record.joinMode = joinMode;
          record.toolCallId = toolCallId;
          attachTranscript(record, id);
        }

        // With isolation: "worktree" the agent isn't running yet — the repo
        // copy is an awaited git call. Wait for it here, after the synchronous
        // wiring above, so a strict-isolation failure still fails THIS tool
        // call instead of being reported as a subagent that ran (#179).
        await manager.awaitStartup(id);

        if (joinMode === 'async') {
          // Explicit async — not part of any batch
        } else {
          // smart or group — add to current batch
          currentBatchAgents.push({ id, joinMode });
          // Debounce: reset timer on each new agent so parallel tool calls
          // dispatched across multiple event loop ticks are captured together
          if (batchFinalizeTimer) clearTimeout(batchFinalizeTimer);
          batchFinalizeTimer = setTimeout(finalizeBatch, 100);
        }

        agentActivity.set(id, bgState);
        widget.ensureTimer();
        widget.update();
        fleet.ensureTimer();
        fleet.update();

        // Emit created event
        pi.events.emit("subagents:created", {
          id,
          type: subagentType,
          description: params.description,
          isBackground: true,
        });

        const isQueued = record?.status === "queued";
        return textResult(
          `${fallbackNote}Agent ${isQueued ? "queued" : "started"} in background.\n` +
          `Agent ID: ${id}\n` +
          `Type: ${displayName}\n` +
          `Description: ${params.description}\n` +
          (record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
          (isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
          `\nYou will be notified when this agent completes.\n` +
          `Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.\n` +
          `Do not duplicate this agent's work.`,
          { ...detailBaseFor(record), toolUses: 0, tokens: "", durationMs: 0, status: "background" as const, agentId: id },
        );
      }

    },
  });
  /**
   * Wrap a tool so its results carry back whatever subagent spend the parent
   * session has not been told about yet (see `PendingUsagePool`).
   *
   * Pi copies `AgentToolResult.usage` onto the persisted tool-result message and
   * folds it into `getSessionStats()`, which is what the footer, the statusline
   * and `/cost` read — so this is the whole of "report usage to the parent".
   *
   * Nothing is attached to a call with no tool-call id. That is the `@handle`
   * mention path (`mention-clone.ts`), which invokes this tool from a fork of the
   * conversation that is discarded moments later: the result never becomes a
   * message in the real session, so usage hung on it would be spend the user paid
   * for and nobody counted. Skipping leaves it pending for the next real result.
   */
  function withUsageReporting<T extends { execute: (...args: any[]) => any }>(tool: T): T {
    return {
      ...tool,
      execute: async (toolCallId: string | undefined, ...rest: any[]) => {
        const result = await tool.execute(toolCallId, ...rest);
        if (!reportUsage || !toolCallId) return result;
        const usage = pendingUsage.drain();
        return usage ? { ...result, usage } : result;
      },
    };
  }
  function registerToolReportingUsage(tool: any): void {
    pi.registerTool(withUsageReporting(tool));
  }

  // The mention path is handed THIS object, not the bare `agentTool` — see the
  // mention-clone header on why the clone must call the registered tool.
  const registeredAgentTool = withUsageReporting(agentTool);
  pi.registerTool(registeredAgentTool);

  // ---- Workflow tool ----

  /**
   * Live runs, by task id. The tool returns before the run finishes, so its
   * result card looks the task up here on every render rather than freezing a
   * snapshot into `details` — that is what makes the inline card follow a
   * background run.
   */
  const workflowTasks = new Map<string, WorkflowTask>();

  /**
   * Run a task to completion against the real manager, settling the record
   * either way. Never rejects: a run that cannot start (bad `meta`, oversized
   * source, non-JSON `args`) is a failed workflow, and both callers here are
   * detached — a rejection would surface as an unhandled one.
   */
  async function runWorkflowTask(ctx: ExtensionContext, task: WorkflowTask): Promise<void> {
    try {
      const result = await runWorkflow({
        script: task.script,
        args: task.args,
        signal: task.abortController.signal,
        host: createWorkflowHost({
          pi,
          ctx,
          manager,
          signal: task.abortController.signal,
          rootSessionId: ctx.sessionManager.getSessionId(),
          workflowId: task.id,
        }),
        onProgress: entries => updateWorkflowProgressBatch(task, entries),
        // The dialog's pause / skip / retry keys run through this; it is dropped
        // again when the task settles.
        onControl: control => { task.control = control; },
        journal: {
          ...(task.replay !== undefined ? { entries: task.replay } : {}),
          ...(task.journalPath !== undefined
            ? { append: (entry: WorkflowJournalEntry) => appendJournal(task.journalPath!, entry) }
            : {}),
        },
      });
      completeWorkflowTask(task, result);
    } catch (err) {
      failWorkflowTask(task, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Hand a finished run back to the model through the SAME channel a background
   * agent uses — held briefly by `scheduleNudge`, delivered as a follow-up that
   * triggers a turn, rendered by the existing `subagent-notification` renderer.
   */
  function notifyWorkflowFinished(task: WorkflowTask) {
    widget.update();
    fleet.update();
    const result = workflowResultText(task);
    scheduleNudge(task.id, () => {
      pi.sendMessage<NotificationDetails>({
        customType: "subagent-notification",
        content: formatWorkflowNotification(task),
        display: true,
        details: {
          id: task.id,
          description: `Workflow ${task.workflowName ?? task.id}`,
          status: task.status === "completed" ? "completed" : task.status === "killed" ? "stopped" : "error",
          toolUses: task.totalToolCalls,
          // A workflow has agents, not turns; rendering "↻0" would be noise.
          turnCount: 0,
          totalTokens: task.totalTokens,
          durationMs: elapsedMs(task, Date.now()),
          error: task.error,
          resultPreview: result.length > 500 ? `${result.slice(0, 500)}…` : result,
        },
      }, { deliverAs: "followUp", triggerTurn: true });
    });
  }

  // Defined unconditionally, registered only when the feature is on — the same
  // shape the Agent tool uses. Keeping the definition out of the `if` means the
  // switch changes exactly one thing: whether pi is ever told about the tool.
  const workflowTool = defineTool({
    name: SUBAGENT_TOOL_NAMES.WORKFLOW,
    label: "SubagentWorkflow",
    description: renderToolDescriptionTemplate(fullWorkflowToolDescription),
    promptSnippet: "Run a deterministic script that orchestrates many subagents",
    promptGuidelines: [
      "Use SubagentWorkflow when the number of agents depends on something discovered at runtime, when work flows through stages, or when findings should be independently verified. Use Agent for one delegated task or a handful you can name up front.",
      "Prefer `pipeline` over `parallel` — a barrier costs wall-clock whenever the stages are unevenly sized.",
      "A workflow runs in the background and notifies you when it finishes — do not poll or sleep waiting for it.",
    ],
    parameters: Type.Object({
      script: Type.Optional(
        Type.String({
          maxLength: 524288,
          description: "Inline workflow source. Must begin with `export const meta = { name, description }`.",
        }),
      ),
      scriptPath: Type.Optional(
        Type.String({
          description:
            "Path to a workflow script file, absolute or relative to the project. Takes precedence over `script` — this is how you re-run an edited workflow.",
        }),
      ),
      name: Type.Optional(
        Type.String({
          description:
            "Name of a saved workflow — `<name>.js` in .pi/workflows/, .agents/workflows/ or the user's agent dir. Lowest precedence: `scriptPath` and `script` both win over it.",
        }),
      ),
      args: Type.Optional(
        Type.Any({
          description: "Exposed to the script as the global `args`, verbatim. Must be JSON-shaped.",
        }),
      ),
      resumeFromRunId: Type.Optional(
        Type.String({
          pattern: "^wf_[a-z0-9-]{6,}$",
          description:
            "Run id of an earlier workflow in this session. Its unchanged leading agent() calls return their recorded results instantly; the first changed or failed call, and everything after it, runs live. Same script and args means nothing re-runs.",
        }),
      ),
      // Accepted and ignored, as in Claude Code. Models reach for them because
      // every other tool has them, and a hard schema rejection would cost a
      // whole turn to re-emit a script that was already correct. The `meta`
      // block is the one place a workflow is named.
      title: Type.Optional(
        Type.String({ description: "Ignored — set the workflow title in the script's `meta` block." }),
      ),
      description: Type.Optional(
        Type.String({ description: "Ignored — set the workflow description in the script's `meta` block." }),
      ),
    }),

    renderCall(args, theme) {
      return new Text(
        `${theme.fg("toolTitle", "▸ ")}${theme.bold(theme.fg("toolTitle", "SubagentWorkflow"))}  ${theme.fg("muted", workflowCallName(args))}`,
        0,
        0,
      );
    },

    renderResult(result, _options, theme, renderContext) {
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      const taskId = (result.details as { taskId?: string } | undefined)?.taskId;
      const task = taskId !== undefined ? workflowTasks.get(taskId) : undefined;
      // No task means the run predates this session (a reloaded transcript) or
      // the call never started one — show what `execute` said instead.
      if (renderContext.isError || !task) return new Text(text, 0, 0);
      return renderWorkflowCard(
        {
          progress: task.workflowProgress,
          task: {
            status: task.status,
            workflowName: task.workflowName,
            startTime: task.startTime,
            endTime: task.endTime,
            totalPausedMs: task.totalPausedMs,
          },
          meta: task.meta,
          agentCount: task.agentCount,
          totalTokens: task.totalTokens,
        },
        theme,
      );
    },

    execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
      const resumeFrom = resolveResumeTarget(params.resumeFromRunId, workflowTasks);
      if (resumeFrom !== undefined && !resumeFrom.ok) return textResult(resumeFrom.message);

      // A resume with no source of its own re-runs what that run ran. The
      // common case is an edited script, but "run that again, cheaply" should
      // not require repeating a path the run already knows.
      const resolved = resolveWorkflowScript(
        params.script === undefined && params.scriptPath === undefined && params.name === undefined
          && resumeFrom !== undefined
          ? { scriptPath: resumeFrom.scriptPath }
          : params,
        ctx.cwd,
      );
      if (!resolved.ok) return textResult(resolved.message);

      // Parsed before anything is scheduled: a bad `meta` is an authoring error
      // the model can fix immediately, and reporting it as a background run
      // that failed a second later would just cost a turn.
      let meta: WorkflowMeta;
      try {
        meta = extractMeta(resolved.script).meta;
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err));
      }

      const runId = workflowRunId();
      // Every invocation lands on disk next to the agent transcripts, so
      // iterating is edit-the-file-then-rerun-with-scriptPath rather than
      // re-emitting the whole source. The journal sits beside it under the same
      // id, which is what makes a run id enough to resume from.
      let savedPath: string | undefined;
      let journalPath: string | undefined;
      try {
        const dir = sessionTaskDir(ctx.cwd, ctx.sessionManager.getSessionId());
        savedPath = join(dir, `${runId}.workflow.js`);
        writeFileSync(savedPath, resolved.script, "utf-8");
        journalPath = join(dir, `${runId}.workflow.jsonl`);
      } catch (err) {
        savedPath = undefined;
        journalPath = undefined;
        console.warn(`[pi-subagents] could not persist workflow script: ${err instanceof Error ? err.message : String(err)}`);
      }

      const replay = resumeFrom !== undefined ? readJournal(resumeFrom.journalPath) : undefined;

      const task = createWorkflowTask({
        id: runId,
        script: resolved.script,
        scriptPath: resolved.scriptPath ?? savedPath,
        args: params.args,
        meta,
        toolCallId,
        ...(journalPath !== undefined ? { journalPath } : {}),
        ...(replay !== undefined && replay.length > 0 ? { replay, resumedFrom: resumeFrom!.runId } : {}),
      });
      workflowTasks.set(runId, task);
      // The run's own row has to appear now, not when it settles. Its agents
      // are owned by it, so their lifecycle callbacks no longer refresh these
      // surfaces — nothing else would register the widget for a run whose
      // first agent has not started yet.
      widget.update();
      fleet.update();

      // Background, like Claude Code: the id comes back now and the run keeps
      // going without the tool call.
      void runWorkflowTask(ctx, task).then(() => notifyWorkflowFinished(task));

      return {
        content: [{
          type: "text" as const,
          text:
            `Workflow "${meta.name}" started in the background.\n` +
            `Task ID: ${runId}\n` +
            (task.scriptPath ? `Script: ${task.scriptPath}\n` : "") +
            (task.resumedFrom !== undefined
              ? `Resuming ${task.resumedFrom}: ${task.replay?.length ?? 0} recorded call(s) available to replay.\n`
              : params.resumeFromRunId !== undefined
                ? `Nothing to replay from ${params.resumeFromRunId} — every agent runs live.\n`
                : "") +
            `\nYou will be notified when it finishes — do NOT poll or sleep waiting for it.\n` +
            `To iterate, edit the script file and call SubagentWorkflow again with scriptPath.`,
        }],
        details: { taskId: runId },
      };
    },
  });

  if (isWorkflowsEnabled()) pi.registerTool(workflowTool);

  /**
   * Act on {@link decideWorkflowCollision} — the half that needs the host.
   *
   * The policy (what counts as a conflict, what a pin changes, whether there is
   * anything left to withdraw) lives in `workflow/collisions.ts`; this is the
   * host-facing shell around it: read the registry, warn, and take our tool out
   * of the active set.
   *
   * ## Why this can only happen at session_start
   *
   * `getAllTools` throws during extension loading ("Action methods cannot be
   * called during extension loading"), and load order means a check at
   * registration time could not see an extension that has not loaded yet. So
   * the decision cannot gate `registerTool`; it has to undo it. `setActiveTools`
   * is what makes that real rather than cosmetic — pi rebuilds the system
   * prompt from the new set, and `session_start` runs before any turn, so the
   * model never sees a spec we withdrew. A later `_refreshToolRegistry` keeps
   * the active set it had and only adds names new to the registry, so ours does
   * not creep back.
   *
   * Best-effort and swallowed. A diagnostic that took the session down would be
   * worse than the collision it reports.
   */
  let collisionsChecked = false;
  function resolveWorkflowCollisions(ctx: ExtensionContext): void {
    if (collisionsChecked) return;
    collisionsChecked = true;

    const warn = (message: string) => {
      if (ctx.hasUI) ctx.ui.notify(message, "warning");
      else console.warn(`[pi-subagents] ${message}`);
    };

    try {
      if (!isWorkflowsEnabled()) return;

      const verdict = decideWorkflowCollision({
        tools: pi.getAllTools(),
        // Identifies our own registration: this extension does not know its
        // install path, and the description is the one field certainly ours.
        ownDescription: workflowTool.description,
        pinned: isWorkflowsPinned(),
      });
      if (verdict.kind === "none") return;
      if (verdict.kind === "report") {
        warn(verdict.message);
        return;
      }

      workflowsEnabled = false; // not setWorkflowsEnabled: this is not the user pinning it
      widget.update();
      fleet.update();
      warn(verdict.message);

      if (!verdict.withdraw) return;
      const active = pi.getActiveTools();
      if (active.includes(SUBAGENT_TOOL_NAMES.WORKFLOW)) {
        pi.setActiveTools(active.filter(name => name !== SUBAGENT_TOOL_NAMES.WORKFLOW));
      }
    } catch {
      // getAllTools/setActiveTools are unavailable in some hosts (print mode,
      // RPC). Not being able to check is not a reason to fail the session.
    }
  }

  /**
   * `--subagents-workflow-file=<path>` — run a script at startup, with no LLM
   * round-trip deciding whether to call the tool.
   *
   * Read here rather than at activation because that is the only place the real
   * value exists: the host activates extensions first and applies collected CLI
   * flags second, so `getFlag` during activation returns the registered default
   * and nothing else. `examples/extensions/ssh.ts` reads its flag from
   * session_start for exactly this reason.
   */
  let workflowFlagHandled = false;
  function runWorkflowFlag(ctx: ExtensionContext): void {
    if (workflowFlagHandled) return;
    const flag = pi.getFlag(WORKFLOW_FILE_FLAG);
    if (flag === undefined || flag === false) return;
    workflowFlagHandled = true;

    const report = (message: string, level: "info" | "warning") => {
      if (ctx.hasUI) ctx.ui.notify(message, level);
      else console.warn(`[pi-subagents] ${message}`);
    };

    // The flag is the same machinery by another door, so the master switch has
    // to close it too — silently ignoring a flag the user typed would be worse
    // than saying why nothing ran.
    if (!isWorkflowsEnabled()) {
      report(
        `--${WORKFLOW_FILE_FLAG} ignored: workflows are off. Turn them on in /agents → Settings → Workflows, ` +
          'or set `"workflowsEnabled": true` in .pi/subagents.json.',
        "warning",
      );
      return;
    }

    // A bare `--subagents-workflow-file` parses to boolean `true`. Say what was
    // missing rather than reading a file called "true".
    if (typeof flag !== "string" || flag.trim() === "") {
      report(`--${WORKFLOW_FILE_FLAG} needs a path: --${WORKFLOW_FILE_FLAG}=<path>`, "warning");
      return;
    }

    const path = isAbsolute(flag.trim()) ? flag.trim() : join(ctx.cwd, flag.trim());
    let script: string;
    try {
      script = readFileSync(path, "utf-8");
    } catch (err) {
      report(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`, "warning");
      return;
    }

    let meta: WorkflowMeta | undefined;
    try {
      meta = extractMeta(script).meta;
    } catch (err) {
      report(err instanceof Error ? err.message : String(err), "warning");
      return;
    }

    const task = createWorkflowTask({ id: workflowRunId(), script, scriptPath: path, meta });
    workflowTasks.set(task.id, task);
    widget.update();
    fleet.update();
    report(`Running workflow ${meta.name}…`, "info");

    // Detached: session_start is awaited by the host, and a workflow can run for
    // minutes — blocking here would hold the whole session's startup.
    void runWorkflowTask(ctx, task).then(() => {
      // No tool call to attach a result card to, so the card becomes a session
      // entry (same layout), and the outcome is handed to the model as context
      // for its next turn rather than forcing one.
      pi.appendEntry<WorkflowEntryData>(WORKFLOW_ENTRY_TYPE, workflowEntryData(task));
      pi.sendMessage({
        customType: "workflow-result",
        content: formatWorkflowNotification(task),
        display: false,
      }, { deliverAs: "nextTurn" });
      widget.update();
      fleet.update();
    });
  }

  // ---- get_subagent_result tool ----

  /**
   * メモリにレコードが無いときの disk フォールバック。
   *
   * 再起動・セッション切替・24h のスイープでレコードは消えるが、会話ファイル
   * (`<sessionDir>/<file>.jsonl`) は残る。`get_subagent_result` がここで
   * `Agent not found` を返していたのが「ディスクにあるのに取れない」バグの本体。
   *
   * ファイルが見つからなければ undefined を返し、呼び出し側は従来どおり
   * `Agent not found` に落ちる（振る舞いの後退は無い）。
   */
  async function buildResultFromDisk(
    cwd: string,
    agentId: string,
    params: { offset?: number; limit?: number; verbose?: boolean },
    toolCtx: ExtensionContext | undefined,
  ): Promise<ReturnType<typeof textResult> | undefined> {
    const knownSessionFiles = new Set<string>();
    for (const rec of manager.listAgents()) {
      if (rec.sessionFile) knownSessionFiles.add(rec.sessionFile);
    }
    const diskMatch = await findSessionOnDisk(cwd, agentId, {
      sessionDir: toolCtx?.sessionManager?.getSessionDir?.() ?? currentCtx?.sessionManager?.getSessionDir?.(),
      knownFiles: knownSessionFiles,
    });
    if (!diskMatch || !existsSync(diskMatch.path)) return undefined;

    const restored = readSessionResultFromDisk(diskMatch.path);
    if (!restored) return undefined;

    const displayName = getDisplayName(restored.type);
    const statsParts = [`Tool uses: ${restored.toolUses}`];
    if (restored.tokens > 0) statsParts.push(formatTokens(restored.tokens));
    if (showCost) {
      const costText = formatCost(restored.cost);
      if (costText) statsParts.push(`Cost: ${costText}`);
    }
    if (restored.durationMs > 0) statsParts.push(`Duration: ${formatMs(restored.durationMs)}`);

    let output =
      `Agent: ${agentId}\n` +
      `Type: ${displayName} | Status: ${restored.status}${getStatusNote(restored.status)} | ${statsParts.join(" | ")}\n` +
      `Description: ${restored.description ?? restored.name ?? "(recovered from disk)"}\n` +
      `Source: recovered from session file ${basename(diskMatch.path)}\n\n`;

    // セッション内に残った最後の subagent_todo 結果をヘッダー直後に添える。
    if (restored.todos) output += `--- Subagent Todos ---\n${restored.todos}\n\n`;

    if (restored.status === "error") {
      output += `Error: ${restored.error ?? "unknown error"}`;
      if (restored.result) output += `\n\nPartial output before the failure:\n${restored.result}`;
    } else {
      output += applyResultRange(restored.result || "No output.", {
        offset: params.offset,
        limit: params.limit,
      });
    }

    if (params.verbose) {
      try {
        const reopened = SessionManager.open(diskMatch.path);
        const conversation = getAgentConversation(
          { messages: reopened.buildSessionContext().messages },
          getResultDisplay(),
        );
        if (conversation) output += `\n\n--- Agent Conversation ---\n${conversation}`;
      } catch {
        /* 会話の復元は best-effort（本体の結果は既に出ている） */
      }
    }

    return textResult(output);
  }

  registerToolReportingUsage(defineTool({
    name: SUBAGENT_TOOL_NAMES.GET_RESULT,
    label: "Get Agent Result",
    description:
      "Check status and retrieve a background agent's full result — its completion notification carries only a preview. Use the agent ID returned by Agent.",
    promptSnippet: "Check status and retrieve results from a background agent",
    parameters: Type.Object({
      agent_id: Type.String({
        description: "The agent ID to check. The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
      }),
      wait: Type.Optional(
        Type.Boolean({
          description: "If true, wait for the agent to complete before returning. Default: false.",
        }),
      ),
      verbose: Type.Optional(
        Type.Boolean({
          description: "If true, include the agent's full conversation (messages + tool calls). Default: false.",
        }),
      ),
      limit: Type.Optional(Type.Integer({
        minimum: 1,
        description: "Maximum number of result lines to return. Counted backwards from the latest line.",
      })),
      offset: Type.Optional(Type.Integer({
        minimum: 1,
        description: "Skip this many latest lines before taking limit lines (1-indexed: 1 = start from the very latest line). Default: 1.",
      })),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, toolCtx) => {
      const record = resolveAgentRef(params.agent_id);
      // A live record that belongs to someone else (nested, or a workflow's) is
      // hidden from this surface outright — falling through to disk would undo
      // that, so the ownership check refuses before the fallback.
      if (record && !isTopLevelAgent(record)) {
        return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
      }
      if (!record) {
        // Memory に無い = 再起動 / セッション切替 / 24h 経過でレコードが消えた。
        // 会話ファイルはディスクに残っているので、そこから結果を組み立てる。
        const fromDisk = await buildResultFromDisk(
          toolCtx?.cwd ?? currentCtx?.cwd ?? process.cwd(),
          params.agent_id,
          params,
          toolCtx,
        );
        if (fromDisk) return fromDisk;
        return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
      }

      // Wait for completion if requested. Cancellation stops only this tool
      // call; the background agent keeps running and remains unconsumed so its
      // completion notification can still be delivered.
      // Queued agents have no promise yet (it's created when the queue starts
      // them), so poll until they leave the queue, then await like a running one.
      if (params.wait && (record.status === "running" || record.status === "queued")) {
        while (record.status === "queued") {
          await abortable(
            new Promise<void>((resolve) => setTimeout(resolve, QUEUE_WAIT_POLL_MS)),
            signal,
          );
        }
        if (record.promise) await abortable(record.promise, signal);
      }

      const displayName = getDisplayName(record.type);
      const duration = formatDuration(record.startedAt, record.completedAt);
      const tokens = formatLifetimeTokens(record);
      const contextPercent = getSessionContextPercent(record.session);
      const statsParts = [`Tool uses: ${record.toolUses}`];
      if (tokens) statsParts.push(tokens);
      if (showCost) {
        const costText = formatCost(getLifetimeCost(record.lifetimeUsage));
        if (costText) statsParts.push(`Cost: ${costText}`);
      }
      if (contextPercent !== null) statsParts.push(`Context: ${Math.round(contextPercent)}%`);
      if (record.compactionCount) statsParts.push(`Compactions: ${record.compactionCount}`);
      statsParts.push(`Duration: ${duration}`);

      let output =
        `Agent: ${record.id}\n` +
        `Type: ${displayName} | Status: ${record.status}${getStatusNote(record.status)} | ${statsParts.join(" | ")}\n` +
        `Description: ${record.description}\n\n`;

      // 対象エージェントが subagent_todo を使っていた場合、ステータスヘッダー直後に
      // ToDo 一覧を自動で添える（未使用なら従来どおり）。
      const todosBlock = buildTodosHeaderBlock(record);
      if (todosBlock) output += `${todosBlock}\n\n`;

      if (record.status === "running") {
        // running 中でも tail 進捗（最新の発言・実行中ツールの入力）を返す。
        // result 本文はまだ無いので、offset/limit はこの進捗テキストに窓を掛ける。
        const progress = buildRunningProgressBlock(record, {
          offset: params.offset,
          limit: params.limit,
        });
        output += progress
          ? `${progress}\n\n(Agent is still running. Use wait: true or check back later.)`
          : "Agent is still running. Use wait: true or check back later.";
      } else if (record.status === "error") {
        output += `Error: ${record.error}${partialOutputSuffix(record)}`;
      } else {
        output += applyResultRange(record.result?.trim() || "No output.", {
          offset: params.offset,
          limit: params.limit,
        });
      }

      // Mark result as consumed — suppresses the completion notification
      if (record.status !== "running" && record.status !== "queued") {
        record.resultConsumed = true;
        // record.id（UUID）で取消す。params.agent_id は名前で指定されうるため、
        // scheduleNudge が使ったキー（record.id）と一致させないと空振りする。
        cancelNudge(record.id);
      }

      // Verbose: include full conversation
      if (params.verbose && record.session) {
        const conversation = getAgentConversation(record.session, getResultDisplay());
        if (conversation) {
          output += `\n\n--- Agent Conversation ---\n${conversation}`;
        }
      }

      return textResult(output);
    },
  }));

  // ---- steer_subagent tool ----

  registerToolReportingUsage(defineTool({
    name: SUBAGENT_TOOL_NAMES.STEER,
    label: "Steer Agent",
    description:
      "Send a steering message to an agent. On a running agent the message interrupts it after its current tool execution " +
      "and is injected into its conversation, redirecting its work mid-run. On a finished agent (completed, stopped, or errored) " +
      "the message becomes its next instruction: the agent resumes in the background and you are notified on completion. " +
      "If the agent is waiting for an answer to an ask_user question, this message is delivered as the answer and the agent resumes.",
    promptSnippet: "Send a steering message to redirect a running background agent",
    parameters: Type.Object({
      agent_id: Type.String({
        description: "The agent ID to steer. The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
      }),
      message: Type.String({
        description: "The steering message to send. This will appear as a user message in the agent's conversation.",
      }),
      allowGit: Type.Optional(
        Type.Boolean({
          description:
            "If true, allow the agent to run the git write/destroy command that was previously blocked. " +
            "Optional, defaults to false; the allowance covers one tool call.",
        }),
      ),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
      const record = resolveAgentRef(params.agent_id);
      if (!record || !isTopLevelAgent(record)) {
        return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
      }
      if (record.status === "queued") {
        return textResult(`Agent "${params.agent_id}" is currently queued and waiting to run. Cannot steer a queued agent.`);
      }
      // Set the git allowance for every path out of this tool (running steer,
      // ask_user answer, pending-steer queue, and the resume below): the caller
      // states its intent once, here. Set semantics — omitting `allowGit`
      // clears anything the previous run left unconsumed.
      // The allowance is applied now when the session exists; when it does not,
      // it rides along with the queued steer (see pendingAllowGit below).
      if (record.session) grantGitAllowance(record.session, params.allowGit);
      if (record.status !== "running") {
        // 終了済み（completed / stopped / error / aborted）の子にはエラーで弾かず、
        // 届いたメッセージを新しいターンの指示として背景 resume する。ユーザーは
        // 動いている子・終わった子を区別せず steer_subagent で追加指示を送れる。
        if (!record.session) {
          return textResult(
            `Agent "${params.agent_id}" is ${record.status} and its session is no longer held, so it cannot be resumed with steer_subagent. ` +
            `Use the Agent tool with resume: "${record.id}" to reopen it from disk.`,
          );
        }
        cancelNudge(record.id);
        const resumed = await startBackgroundResume(_ctx, record, params.message, {
          outputTranscript: false,
          allowGit: params.allowGit === true,
        });
        if (!resumed) {
          return textResult(`Failed to resume agent "${params.agent_id}" to deliver the steering message.`);
        }
        pi.events.emit("subagents:steered", { id: record.id, message: params.message });
        return textResult(
          `Steering message sent to agent ${record.id}. The agent has resumed work.` +
          (resumed.status === "queued" ? " It is queued (concurrency limit) and will start when a slot frees." : ""),
        );
      }
      // 質問待機中（ask_user）のエージェントへは steer ではなく「回答」として届ける。
      // 待機 Promise を解決して次ターンのプロンプトとして再開させる（session.steer は
      // 使わない — 割り込む先のツール実行が無いためキューに積まるだけになる）。
      // エントリが消えていた（abort で解放済み等）場合は通常の steer にフォールバック。
      {
        const todoKey = resolveNestedTodoKey(record);
        if (isAskUserWaiting(todoKey) && deliverAskUserAnswer(todoKey, params.message)) {
          // 回答で再開される = 直前のターン終端は古い。settle との競合に備えて
          // 保留中の完了通知があれば取り消す（stop ツールと同じ保険）。
          cancelNudge(record.id);
          pi.events.emit("subagents:steered", { id: record.id, message: params.message });
          return textResult(
            `Steering message sent to agent ${record.id} as answer to its pending question. The agent is resuming work.`,
          );
        }
      }
      if (!record.session) {
        // Session not ready yet — queue the steer for delivery once initialized.
        // The git allowance waits with it: the guard lives on the session, which
        // does not exist yet, so the flush applies it.
        if (!record.pendingSteers) record.pendingSteers = [];
        record.pendingSteers.push(params.message);
        record.pendingAllowGit = params.allowGit === true;
        cancelNudge(record.id);
        pi.events.emit("subagents:steered", { id: record.id, message: params.message });
        return textResult(`Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`);
      }

      try {
        // await 中に自然 settle した正当な新しい完了通知を消さないため、
        // await 前に stale nudge を取り消す（catch 経路でも残さない）。
        cancelNudge(record.id);
        await steerAgent(record.session, params.message);
        pi.events.emit("subagents:steered", { id: record.id, message: params.message });
        const tokens = formatLifetimeTokens(record);
        const contextPercent = getSessionContextPercent(record.session);
        const stateParts: string[] = [];
        if (tokens) stateParts.push(tokens);
        if (showCost) {
          const costText = formatCost(getLifetimeCost(record.lifetimeUsage));
          if (costText) stateParts.push(costText);
        }
        stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`);
        if (contextPercent !== null) stateParts.push(`context ${Math.round(contextPercent)}% full`);
        if (record.compactionCount) stateParts.push(`${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`);
        return textResult(
          `Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
          `Current state: ${stateParts.join(" · ")}`,
        );
      } catch (err) {
        return textResult(`Failed to steer agent: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  }));

  registerToolReportingUsage(defineTool({
    name: SUBAGENT_TOOL_NAMES.STOP,
    label: "Stop Subagent",
    description:
      "Stop a running subagent by ID. Use when the user asks to cancel or stop a background agent. Accepts full ID or short prefix (first 8+ chars).",
    promptSnippet: "Stop a running background agent by ID",
    parameters: Type.Object({
      agent_id: Type.String({
        description: "The agent ID to stop (full UUID or short prefix like 'abc12345'). The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
      }),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
      // resume 分岐と同様に resolveRecord＋top-level ガードで短 prefix を受ける。
      const record = manager.resolveRecord(params.agent_id);
      if (!record || !isTopLevelAgent(record)) {
        return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
      }
      if (record.status !== "running" && record.status !== "queued") {
        return textResult(`Agent "${params.agent_id}" is not running (status: ${record.status}). Cannot stop a non-running agent.`);
      }
      const stopped = manager.abort(record.id);
      if (!stopped) {
        return textResult(`Failed to stop agent "${params.agent_id}"`);
      }
      // 停止結果はこの場で同期的に返すため、settle 時の遅延完了通知は重複ノイズになる。
      // resultConsumed を立てると onComplete 側の既存ガードが通知だけを抑止する
      // （lifecycle イベント・履歴追記・widget/fleet 更新は従来通り）。
      // cancelNudge は保険（この時点では未スケジュールのはずだが settle との競合に備える）。
      record.resultConsumed = true;
      cancelNudge(record.id);
      return textResult(`✅ Stopped agent ${record.id.slice(0, 8)}... (${record.status} → stopped)`);
    },
  }));

  // ---- /agents interactive menu ----

  // Directory resolution and the frontmatter edits live in agent-file-toggle.ts
  // so they are reachable from tests — this command handler is only registered
  // through `registerCommand`, which every test mocks.

  function getModelLabel(type: string, registry?: ModelRegistry): string {
    const cfg = getAgentConfig(type);
    if (!cfg?.model) return "inherit"; // no model configured → really inherits parent
    const label = getModelLabelFromConfig(cfg.model);
    if (!registry) return label;
    // チェーン指定時は先頭（プライマリ）で解決可否を見る。
    const resolved = resolveModel(parseModelChain(cfg.model)[0] ?? cfg.model, registry);
    // Configured but unresolvable: the runtime silently falls back to the parent
    // model, so flag it (and the fallback) rather than hiding the config.
    if (typeof resolved === "string") return `${label} (unavailable, fallback: inherit)`;
    // Surface what it actually resolved to when that differs from the config —
    // e.g. a provider fallback or a looser version pin. Cosmetic separator/date
    // differences are normalized away so an effectively-identical match stays quiet.
    const resolvedFull = `${resolved.provider}/${resolved.id}`;
    const norm = (s: string) => s.toLowerCase().replace(/\./g, "-").replace(/-\d{8}$/, "");
    if (norm(cfg.model) === norm(resolvedFull)) return label;
    return `${label} (→ ${resolvedFull.replace(/-\d{8}$/, "")})`;
  }

  async function showAgentsMenu(ctx: ExtensionCommandContext) {
    reloadCustomAgents();
    const allNames = getAllTypes();

    // Build select options
    const options: string[] = [];

    // Running agents entry (only if there are active agents)
    const agents = manager.listAgents().filter(isTopLevelAgent);
    if (agents.length > 0) {
      const running = agents.filter(a => a.status === "running" || a.status === "queued").length;
      const done = agents.filter(a => a.status === "completed" || a.status === "steered").length;
      options.push(`Running agents (${agents.length}) — ${running} running, ${done} done`);
    }

    // Agent types list
    if (allNames.length > 0) {
      options.push(`Agent types (${allNames.length})`);
    }

    // Scheduled jobs entry (always present when scheduler is active)
    if (scheduler.isActive()) {
      const jobCount = scheduler.list().length;
      options.push(`Scheduled jobs (${jobCount})`);
    }

    // Workflow runs, on the same terms as scheduled jobs: shown only when the
    // feature is on, so the menu never advertises something switched off.
    if (isWorkflowsEnabled()) {
      options.push(`Workflows (${workflowTasks.size})`);
    }

    // Actions
    options.push("Create new agent");
    options.push("Settings");

    const noAgentsMsg = allNames.length === 0 && agents.length === 0
      ? "No agents found. Create specialized subagents that can be delegated to.\n\n" +
        "Each subagent has its own context window, custom system prompt, and specific tools.\n\n" +
        "Try creating: Code Reviewer, Security Auditor, Test Writer, or Documentation Writer.\n\n"
      : "";

    if (noAgentsMsg) {
      ctx.ui.notify(noAgentsMsg, "info");
    }

    const choice = await ctx.ui.select("Agents", options);
    if (!choice) return;

    if (choice.startsWith("Running agents (")) {
      await showRunningAgents(ctx);
      await showAgentsMenu(ctx);
    } else if (choice.startsWith("Agent types (")) {
      await showAllAgentsList(ctx);
      await showAgentsMenu(ctx);
    } else if (choice.startsWith("Scheduled jobs (")) {
      await showSchedulesMenu(ctx, scheduler);
      await showAgentsMenu(ctx);
    } else if (choice.startsWith("Workflows (")) {
      await showWorkflowsMenu(ctx, workflowMenuDeps);
      await showAgentsMenu(ctx);
    } else if (choice === "Create new agent") {
      await showCreateWizard(ctx);
    } else if (choice === "Settings") {
      await showSettings(ctx);
      await showAgentsMenu(ctx);
    }
  }

  async function showAllAgentsList(ctx: ExtensionCommandContext) {
    const allNames = getAllTypes();
    if (allNames.length === 0) {
      ctx.ui.notify("No agents.", "info");
      return;
    }

    // Source indicators: defaults unmarked, custom agents get • (project) or ◦ (global)
    // Disabled agents get ✕ prefix
    const sourceIndicator = (cfg: AgentConfig | undefined) => {
      const disabled = cfg?.enabled === false;
      if (cfg?.source === "project") return disabled ? "✕• " : "•  ";
      if (cfg?.source === "global") return disabled ? "✕◦ " : "◦  ";
      if (disabled) return "✕  ";
      return "   ";
    };

    // One row per agent (name in the left column, model on the right); the
    // full description renders below the highlighted row via SettingsList,
    // exactly like the Settings menu — so long descriptions never wrap the list.
    const items: SettingItem[] = allNames.map(name => {
      const cfg = getAgentConfig(name);
      const disabled = cfg?.enabled === false;
      const model = getModelLabel(name, ctx.modelRegistry);
      return {
        id: name,
        label: `${sourceIndicator(cfg)}${name}`,
        currentValue: model,
        description: disabled ? "(disabled)" : (cfg?.description ?? name),
        // Single-value list so Enter "activates" the row (fires onChange with the
        // agent's id) without offering anything to actually cycle.
        values: [model],
      };
    });

    const hasCustom = allNames.some(n => { const c = getAgentConfig(n); return c && !c.isDefault && c.enabled !== false; });
    const hasDisabled = allNames.some(n => getAgentConfig(n)?.enabled === false);
    const legendParts: string[] = [];
    if (hasCustom) legendParts.push("• = project  ◦ = global");
    if (hasDisabled) legendParts.push("✕ = disabled");

    const selected = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
      const slTheme = getSettingsListTheme();
      const list = new SettingsList(
        items,
        Math.min(items.length, 12),
        slTheme,
        id => done(id), // Enter/Space on a row → return that agent's name
        () => done(undefined), // Esc → cancel
      );
      const container = new Container();
      container.addChild(new Text("Agent types", 0, 0));
      if (legendParts.length) container.addChild(new Text(slTheme.hint(legendParts.join("  ")), 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(list);
      return {
        render: (w: number) => container.render(w),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => list.handleInput?.(data),
      };
    });

    if (selected && getAgentConfig(selected)) {
      await showAgentDetail(ctx, selected);
      await showAllAgentsList(ctx);
    }
  }

  async function showRunningAgents(ctx: ExtensionCommandContext) {
    const agents = manager.listAgents().filter(isTopLevelAgent);
    if (agents.length === 0) {
      ctx.ui.notify("No agents.", "info");
      return;
    }

    // Numbered + item-paired. Two same-type agents spawned together with the
    // same description render identically here, and resolving the choice by
    // string match would open whichever came first.
    const record = await selectItem(ctx.ui, "Running agents", agents, a => {
      const dn = getDisplayName(a.type);
      const dur = formatDuration(a.startedAt, a.completedAt);
      return `${dn} (${a.description}) · ${a.toolUses} tools · ${a.status} · ${dur}`;
    });
    if (!record) return;

    await viewAgentConversation(ctx, record);
    // Back-navigation: re-show the list
    await showRunningAgents(ctx);
  }

  async function viewAgentConversation(ctx: ExtensionCommandContext, record: AgentRecord) {
    if (!record.session) {
      ctx.ui.notify(`Agent is ${record.status === "queued" ? "queued" : "expired"} — no session available.`, "info");
      return;
    }

    const { ConversationViewer, VIEWPORT_HEIGHT_PCT } = await import("./ui/conversation-viewer.js");
    const session = record.session;
    const activity = agentActivity.get(record.id);

    await ctx.ui.custom<undefined>(
      (tui, theme, keybindings, done) => {
        return new ConversationViewer(tui, session, record, activity, theme, done, () => {
          if (manager.abort(record.id)) {
            ctx.ui.notify(`Stopped "${record.description}".`, "info");
          }
        }, keybindings, (message: string) => manager.steer(record.id, message), showCost, getViewerMarkdown, (mode) => chooseViewerMarkdown(mode, ctx), getResultDisplay, (mode) => chooseResultDisplay(mode, ctx));
      },
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "90%", maxHeight: `${VIEWPORT_HEIGHT_PCT}%` },
      },
    );
  }

  async function showAgentDetail(ctx: ExtensionCommandContext, name: string) {
    const cfg = getAgentConfig(name);
    if (!cfg) {
      ctx.ui.notify(`Agent config not found for "${name}".`, "warning");
      return;
    }

    const file = locateAgentFile(name, cfg.sourcePath);
    const isDefault = cfg.isDefault === true;
    const disabled = cfg.enabled === false;

    let menuOptions: string[];
    if (disabled && file) {
      // Disabled agent with a file — offer Enable
      menuOptions = isDefault
        ? ["Enable", "Edit", "Reset to default", "Delete", "Back"]
        : ["Enable", "Edit", "Delete", "Back"];
    } else if (isDefault && !file) {
      // Default agent with no .md override
      menuOptions = ["Eject (export as .md)", "Disable", "Back"];
    } else if (isDefault && file) {
      // Default agent with .md override (ejected)
      menuOptions = ["Edit", "Disable", "Reset to default", "Delete", "Back"];
    } else {
      // User-defined agent
      menuOptions = ["Edit", "Disable", "Delete", "Back"];
    }

    const choice = await ctx.ui.select(name, menuOptions);
    if (!choice || choice === "Back") return;

    if (choice === "Edit" && file) {
      const content = readFileSync(file.path, "utf-8");
      const edited = await ctx.ui.editor(`Edit ${name}`, content);
      if (edited !== undefined && edited !== content) {
        const { writeFileSync } = await import("node:fs");
        writeFileSync(file.path, edited, "utf-8");
        reloadCustomAgents();
        ctx.ui.notify(`Updated ${file.path}`, "info");
      }
    } else if (choice === "Delete") {
      if (file) {
        const confirmed = await ctx.ui.confirm("Delete agent", `Delete ${name} from ${file.location} (${file.path})?`);
        if (confirmed) {
          unlinkSync(file.path);
          reloadCustomAgents();
          ctx.ui.notify(`Deleted ${file.path}`, "info");
        }
      }
    } else if (choice === "Reset to default" && file) {
      const confirmed = await ctx.ui.confirm("Reset to default", `Delete override ${file.path} and restore embedded default?`);
      if (confirmed) {
        unlinkSync(file.path);
        reloadCustomAgents();
        ctx.ui.notify(`Restored default ${name}`, "info");
      }
    } else if (choice.startsWith("Eject")) {
      await ejectAgent(ctx, name, cfg);
    } else if (choice === "Disable") {
      await disableAgent(ctx, name);
    } else if (choice === "Enable") {
      await enableAgent(ctx, name);
    }
  }

  /** Eject a default agent: write its embedded config as a .md file. */
  async function ejectAgent(ctx: ExtensionCommandContext, name: string, cfg: AgentConfig) {
    const location = await ctx.ui.select("Choose location", [
      "Project (.pi/agents/)",
      `Personal (${personalAgentsDir()})`,
    ]);
    if (!location) return;

    const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();
    mkdirSync(targetDir, { recursive: true });

    const targetPath = join(targetDir, `${name}.md`);
    if (existsSync(targetPath)) {
      const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`);
      if (!overwrite) return;
    }

    const content = serializeAgentFile(cfg);

    const { writeFileSync } = await import("node:fs");
    writeFileSync(targetPath, content, "utf-8");
    reloadCustomAgents();
    ctx.ui.notify(`Ejected ${name} to ${targetPath}`, "info");
  }

  /** Disable an agent: set enabled: false in its .md file, or create a stub for built-in defaults. */
  async function disableAgent(ctx: ExtensionCommandContext, name: string) {
    const file = locateAgentFile(name, getAgentConfig(name)?.sourcePath);
    if (file) {
      // Existing file — set enabled: false in frontmatter (idempotent)
      const content = readFileSync(file.path, "utf-8");
      const { content: updated, outcome } = disableInContent(content);
      if (outcome === "already-disabled") {
        ctx.ui.notify(`${name} is already disabled.`, "info");
        return;
      }
      if (outcome === "no-frontmatter") {
        // Nothing to edit — say so rather than rewriting the file unchanged and
        // reporting success for a change that never happened.
        ctx.ui.notify(`Cannot disable ${name}: ${file.path} has no frontmatter block.`, "error");
        return;
      }
      const { writeFileSync } = await import("node:fs");
      writeFileSync(file.path, updated, "utf-8");
      reloadCustomAgents();
      ctx.ui.notify(`Disabled ${name} (${file.path})`, "info");
      return;
    }

    // No file (built-in default) — create a stub
    const location = await ctx.ui.select("Choose location", [
      "Project (.pi/agents/)",
      `Personal (${personalAgentsDir()})`,
    ]);
    if (!location) return;

    const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();
    mkdirSync(targetDir, { recursive: true });

    const targetPath = join(targetDir, `${name}.md`);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(targetPath, "---\nenabled: false\n---\n", "utf-8");
    reloadCustomAgents();
    ctx.ui.notify(`Disabled ${name} (${targetPath})`, "info");
  }

  /** Enable a disabled agent by removing enabled: false from its frontmatter. */
  async function enableAgent(ctx: ExtensionCommandContext, name: string) {
    const file = locateAgentFile(name, getAgentConfig(name)?.sourcePath);
    if (!file) return;

    const content = readFileSync(file.path, "utf-8");
    const { content: updated, changed } = enableInContent(content);
    if (!changed && !isEmptyStub(updated)) {
      // The file carries no `enabled: false` to remove, so it was never disabled
      // by us — reporting success here would hide a no-op.
      ctx.ui.notify(`${name} is not disabled in ${file.path}.`, "info");
      return;
    }
    const { writeFileSync } = await import("node:fs");

    // If the file was just a stub ("---\n---\n"), delete it to restore the built-in default
    if (isEmptyStub(updated)) {
      unlinkSync(file.path);
      reloadCustomAgents();
      ctx.ui.notify(`Enabled ${name} (removed ${file.path})`, "info");
    } else {
      writeFileSync(file.path, updated, "utf-8");
      reloadCustomAgents();
      ctx.ui.notify(`Enabled ${name} (${file.path})`, "info");
    }
  }

  async function showCreateWizard(ctx: ExtensionCommandContext) {
    const location = await ctx.ui.select("Choose location", [
      "Project (.pi/agents/)",
      `Personal (${personalAgentsDir()})`,
    ]);
    if (!location) return;

    const targetDir = location.startsWith("Project") ? projectAgentsDir() : personalAgentsDir();

    const method = await ctx.ui.select("Creation method", [
      "Generate with Claude (recommended)",
      "Manual configuration",
    ]);
    if (!method) return;

    if (method.startsWith("Generate")) {
      await showGenerateWizard(ctx, targetDir);
    } else {
      await showManualWizard(ctx, targetDir);
    }
  }

  async function showGenerateWizard(ctx: ExtensionCommandContext, targetDir: string) {
    const description = await ctx.ui.input("Describe what this agent should do");
    if (!description) return;

    const name = await ctx.ui.input("Agent name (filename, no spaces)");
    if (!name) return;

    mkdirSync(targetDir, { recursive: true });

    const targetPath = join(targetDir, `${name}.md`);
    if (existsSync(targetPath)) {
      const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`);
      if (!overwrite) return;
    }

    ctx.ui.notify("Generating agent definition...", "info");

    const generatePrompt = `Create a custom pi sub-agent definition file based on this description: "${description}"

Write a markdown file to: ${targetPath}

The file format is a markdown file with YAML frontmatter and a system prompt body:

\`\`\`markdown
---
description: <one-line description shown in UI>
color: <optional agent name badge color: red, blue, green, yellow, purple, orange, pink, cyan, an Agency Agents alias, or quoted "#RRGGBB">
tools: <comma-separated built-in tools: read, bash, edit, write, grep, find, ls. Use "none" for no tools. Omit for all tools>
model: <optional model as "provider/modelId", e.g. "anthropic/claude-haiku-4-5". Omit to inherit parent model>
thinking: <optional thinking level: ${THINKING_LEVELS.join(", ")}. Omit to inherit>
max_turns: <optional max agentic turns. 0 or omit for unlimited (default)>
prompt_mode: <"replace" (body IS the full system prompt) or "append" (body is appended to default prompt). Default: replace>
extensions: <true (inherit all MCP/extension tools), false (none), or comma-separated names. Default: true>
skills: <true (inherit all), false (none), or comma-separated skill names to preload into prompt. Default: true>
disallowed_tools: <comma-separated tool names to block, even if otherwise available. Omit for none>
inherit_context: <true to fork parent conversation into agent so it sees chat history. Default: false>
output_transcript: <false to write no transcript file or path for this agent. Independent of persist_session. Default: true>
isolated: <true for no extension/MCP tools, only built-in tools. Default: false>
memory: <"user" (global), "project" (per-project), or "local" (gitignored per-project) for persistent memory. Omit for none>${
      // Offering the field on a project that turned worktrees off would bake a
      // request that is refused at spawn time into a file that outlives the
      // session — the #231 pathology (models fill the fields they are shown)
      // one layer up. Built per invocation, so this read is live.
      isWorktreeIsolationEnabled()
        ? `\nisolation: <"worktree" to run in isolated git worktree; "off" to refuse one even when the caller asks. Omit for normal>`
        : ""
    }
---

<system prompt body — instructions for the agent>
\`\`\`

Guidelines for choosing settings:
- For read-only tasks (review, analysis): tools: read, bash, grep, find, ls
- For code modification tasks: include edit, write
- Use prompt_mode: append if the agent should keep the default system prompt and add specialization on top
- Use prompt_mode: replace for fully custom agents with their own personality/instructions
- Set inherit_context: true if the agent needs to know what was discussed in the parent conversation
- Set isolated: true if the agent should NOT have access to MCP servers or other extensions
- Set output_transcript: false to skip writing this agent's transcript; this alone doesn't keep the run off disk (persist_session, isolation: worktree commits, and memory still write) — set those too if that's the goal
- Only include frontmatter fields that differ from defaults — omit fields where the default is fine

Write the file using the write tool. Only write the file, nothing else.`;

    const { record } = await manager.spawnAndWait(pi, ctx, "general-purpose", generatePrompt, {
      description: `Generate ${name} agent`,
      maxTurns: 5,
      // Belt and braces: this spawn is not a detached top-level one, so it is
      // never queued behind `maxConcurrent` anyway (see `occupiesPoolSlot`).
      bypassQueue: true,
    });

    if (record.status === "error") {
      ctx.ui.notify(`Generation failed: ${record.error}`, "warning");
      return;
    }

    reloadCustomAgents();

    if (existsSync(targetPath)) {
      ctx.ui.notify(`Created ${targetPath}`, "info");
    } else {
      ctx.ui.notify("Agent generation completed but file was not created. Check the agent output.", "warning");
    }
  }

  async function showManualWizard(ctx: ExtensionCommandContext, targetDir: string) {
    // 1. Name
    const name = await ctx.ui.input("Agent name (filename, no spaces)");
    if (!name) return;

    // 2. Description
    const description = await ctx.ui.input("Description (one line)");
    if (!description) return;

    // 3. Tools
    const toolChoice = await ctx.ui.select("Tools", ["all", "none", "read-only (read, bash, grep, find, ls)", "custom..."]);
    if (!toolChoice) return;

    let tools: string;
    if (toolChoice === "all") {
      tools = BUILTIN_TOOL_NAMES.join(", ");
    } else if (toolChoice === "none") {
      tools = "none";
    } else if (toolChoice.startsWith("read-only")) {
      tools = "read, bash, grep, find, ls";
    } else {
      const customTools = await ctx.ui.input("Tools (comma-separated)", BUILTIN_TOOL_NAMES.join(", "));
      if (!customTools) return;
      tools = customTools;
    }

    // 4. Model
    const modelChoice = await ctx.ui.select("Model", [
      "inherit (parent model)",
      "haiku",
      "sonnet",
      "opus",
      "custom...",
    ]);
    if (!modelChoice) return;

    let model: string | undefined;
    if (modelChoice === "haiku") model = "anthropic/claude-haiku-4-5";
    else if (modelChoice === "sonnet") model = "anthropic/claude-sonnet-4-6";
    else if (modelChoice === "opus") model = "anthropic/claude-opus-4-6";
    else if (modelChoice === "custom...") {
      model = (await ctx.ui.input("Model (provider/modelId)")) || undefined;
    }

    // 5. Thinking
    // "inherit" is a UI-only pseudo-choice (omit the field); the rest mirror pi.
    const thinkingChoice = await ctx.ui.select("Thinking level", ["inherit", ...THINKING_LEVELS]);
    if (!thinkingChoice) return;

    // 6. System prompt
    const systemPrompt = await ctx.ui.editor("System prompt", "");
    if (systemPrompt === undefined) return;

    const content = buildNewAgentFile({
      description,
      tools,
      model,
      thinking: thinkingChoice === "inherit" ? undefined : thinkingChoice,
      systemPrompt,
    });

    mkdirSync(targetDir, { recursive: true });
    const targetPath = join(targetDir, `${name}.md`);

    if (existsSync(targetPath)) {
      const overwrite = await ctx.ui.confirm("Overwrite", `${targetPath} already exists. Overwrite?`);
      if (!overwrite) return;
    }

    const { writeFileSync } = await import("node:fs");
    writeFileSync(targetPath, content, "utf-8");
    reloadCustomAgents();
    ctx.ui.notify(`Created ${targetPath}`, "info");
  }

  /**
   * Every settings mutation writes this WHOLE object back to disk, so a field
   * missing here is erased from the user's subagents.json the next time they
   * toggle something unrelated. `SubagentsSettings` has every field optional,
   * so a `: SubagentsSettings` return annotation would let a newly-added setting
   * be forgotten here and still type-check. `satisfies` instead: it still checks
   * each value's type and rejects a mistyped key, but leaves the return type
   * inferred so `_NoMissingSettingsKeys` below can check completeness.
   */
  function snapshotSettings() {
    return {
      maxConcurrent: manager.getMaxConcurrent(),
      // 0 = unlimited — per SubagentsSettings.defaultMaxTurns docstring and
      // normalizeMaxTurns() in agent-runner.ts (which maps 0 → undefined).
      defaultMaxTurns: getDefaultMaxTurns() ?? 0,
      graceTurns: getGraceTurns(),
      defaultJoinMode: getDefaultJoinMode(),
      schedulingEnabled: isSchedulingEnabled(),
      scopeModels: isScopeModelsEnabled(),
      strictAgentFiles,
      disableDefaultAgents: isDefaultsDisabled(),
      toolDescriptionMode: getToolDescriptionMode(),
      fleetView: isFleetViewEnabled(),
      agentMentions: getAgentMentionMode(),
      rememberAgents: getRememberAgents(),
      widgetMode: getWidgetMode(),
      outputTranscript: getOutputTranscriptDefault(),
      worktreeIsolation: isWorktreeIsolationEnabled(),
      // The user's answer, not the effective one. A stand-down for another
      // extension's workflow tool is scoped to the session it was detected in;
      // writing it here would let an unrelated settings change three menus away
      // freeze it into the file as an explicit `false`, which then survives
      // uninstalling the extension it was deferring to. undefined is dropped by
      // JSON.stringify, so unset stays unset — same reasoning as
      // `fallbackSubagent` below.
      workflowsEnabled: isWorkflowsPinned() ? isWorkflowsEnabled() : undefined,
      maxSubagentDepth: getMaxSubagentDepth(),
      // Deliberately NOT `?? "general-purpose"`: every settings change writes the
      // whole snapshot, and materializing the implicit default would turn it into
      // explicit configuration — which then fails loudly if general-purpose later
      // goes away. undefined is dropped by JSON.stringify.
      fallbackSubagent: getFallbackSubagent(),
      reportUsage: isReportUsageEnabled(),
      showCost: isShowCostEnabled(),
      showModel: isShowModelEnabled(),
      viewerMarkdown: getViewerMarkdown(),
      resultDisplay: getResultDisplay(),
      loopDetectionEnabled: isLoopDetectionEnabled(),
      gitProtectionEnabled: isGitProtectionEnabled(),
      allowModelFallback: isAllowModelFallback(),
      earlyReturnDetectionEnabled: isEarlyReturnDetectionEnabled(),
      earlyReturnMaxSteers: getEarlyReturnMaxSteers(),
      // `systemOne` is deliberately NOT mirrored here. It is manual-only config
      // (hand-edited in subagents.json), and this whole snapshot is written back
      // to disk on every unrelated UI toggle via `saveAndEmitChanged`. Including
      // it round-tripped the live config — including the plaintext `apiKey` —
      // into the *project* file, duplicating a global-only secret per-project
      // and shadowing the global block. `saveSettings` preserves an on-disk
      // `systemOne` that the caller omits, so a snapshot without the key leaves
      // every existing block (global and project) untouched. To change the
      // classifier config, hand-edit subagents.json.
    } satisfies SubagentsSettings;
  }

  // Compile-time completeness guard for snapshotSettings(). If a field is added
  // to SubagentsSettings and not mirrored above, this Exclude is non-empty and
  // fails to satisfy `never` — turning a silent settings-erasure bug into a
  // typecheck error. `npm run typecheck` runs in CI.
  //
  // `systemOne` is EXCLUDED: it is manual-only config (see the note in
  // snapshotSettings above) and must never be written by a UI snapshot, so its
  // absence from the snapshot is correct, not an omission.
  type _NoMissingSettingsKeys =
    Exclude<Exclude<keyof SubagentsSettings, "systemOne">, keyof ReturnType<typeof snapshotSettings>> extends never
      ? true
      : ["snapshotSettings() is missing a SubagentsSettings key"];
  const _settingsSnapshotIsComplete: _NoMissingSettingsKeys = true;
  void _settingsSnapshotIsComplete;

  const NUMERIC_IDS = new Set([
    "maxConcurrent", "defaultMaxTurns", "graceTurns", "maxSubagentDepth", "archiveAgeHours",
  ]);

  async function showSettings(ctx: ExtensionCommandContext) {
    function buildItems(): SettingItem[] {
      const mc = manager.getMaxConcurrent();
      const dmt = getDefaultMaxTurns() ?? 0;
      const gt = getGraceTurns();
      const msd = getMaxSubagentDepth();
      // Label what unset actually does — it targets general-purpose even when
      // that is unregistered (the permissive hardcoded tier), so showing "none"
      // there would advertise strict dispatch for the most permissive state.
      // `values` still offers only resolvable targets, so the user cannot
      // persist a fallback that would hard-error on every dispatch.
      const fallbackValue = getFallbackSubagent() ?? "general-purpose";
      const fallbackValues = [...new Set([...getAvailableTypes(), NO_FALLBACK])];

      return [
        {
          id: "maxConcurrent",
          label: "Max concurrency",
          description: "Max concurrent background agents (Enter to type)",
          currentValue: String(mc),
          values: [String(mc)],
        },
        {
          id: "defaultMaxTurns",
          label: "Default max turns",
          description: "Default max turns before wrap-up (0 = unlimited, Enter to type)",
          currentValue: String(dmt),
          values: [String(dmt)],
        },
        {
          id: "graceTurns",
          label: "Grace turns",
          description: "Grace turns after wrap-up steer (Enter to type)",
          currentValue: String(gt),
          values: [String(gt)],
        },
        {
          id: "maxSubagentDepth",
          label: "Nested depth",
          description: "Hard cap on nested delegation — main is 0, its subagents 1 (0/1 = nesting off, Enter to type)",
          currentValue: String(msd),
          values: [String(msd)],
        },
        {
          id: "joinMode",
          label: "Join mode",
          description: "Default join mode for background agents",
          currentValue: getDefaultJoinMode(),
          values: ["smart", "async", "group"],
        },
        {
          id: "schedulingEnabled",
          label: "Scheduling",
          description: "Schedule subagent feature (off removes `schedule` param from Agent tool spec on next pi session)",
          currentValue: isSchedulingEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "workflowsEnabled",
          label: "Workflows",
          description:
            "Scripted workflows, on unless another extension provides a workflow tool "
            + "(off keeps the SubagentWorkflow tool out of the tool spec; applies on next pi session)",
          currentValue: isWorkflowsEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "scopeModels",
          label: "Scope models",
          description: "Validate subagent models against scoped models (/scoped-models)",
          currentValue: isScopeModelsEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "allowModelFallback",
          label: "Allow agent switching model",
          description:
            "Let an agent's model be switched away from the one its frontmatter pins. "
            + "Off makes a frontmatter model a hard lock — spawn/resume refuse a different model.",
          currentValue: isAllowModelFallback() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "gitProtectionEnabled",
          label: "Git protection",
          description:
            "Block subagent git writes. Only status, diff, log, show, rev-parse, describe and the listing forms of branch/remote/tag run; commit, push, reset, restore, checkout, stash, clean, rebase and merge are refused. "
            + "Applies to agents started from now on; the main session is never guarded.",
          currentValue: isGitProtectionEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "strictAgentFiles",
          label: "Strict agent files",
          description: "Fail startup on an unreadable/unparseable agent .md instead of skipping it with a warning",
          currentValue: strictAgentFiles ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "disableDefaultAgents",
          label: "Disable defaults",
          description: "Hide built-in agents (general-purpose, Explore, Plan) — custom agents are unaffected",
          currentValue: isDefaultsDisabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "fallbackSubagent",
          label: "Fallback agent",
          description: `Agent used when subagent_type is unknown, disabled, or ambiguous; "${NO_FALLBACK}" rejects the call instead (strict dispatch)`,
          currentValue: fallbackValue,
          values: fallbackValues,
        },
        {
          id: "outputTranscript",
          label: "Output transcript",
          description: "Write each subagent's .output transcript by default. A custom agent's output_transcript frontmatter overrides this.",
          currentValue: getOutputTranscriptDefault() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "worktreeIsolation",
          label: "Worktree isolation",
          description:
            "Allow isolation: worktree to copy the repo. Off refuses worktrees on every path immediately — for repos where a copy costs too much time or disk — and drops the `isolation` param from the Agent tool spec on next pi session.",
          currentValue: isWorktreeIsolationEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "reportUsage",
          label: "Report usage to session",
          description:
            "Add subagent tokens and cost to this session's own totals, so pi's footer and /cost stop reading a delegating session as nearly free. Reported on the next tool result (agents that finish in the background are counted on the one after). Context-window % is unaffected.",
          currentValue: isReportUsageEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "showCost",
          label: "Show cost",
          description:
            "Show an estimated `~$0.0042` beside subagent token counts in the widget, fleet view, results and notifications. Priced by pi from the model's rates — omitted entirely for a model it has no rates for.",
          currentValue: isShowCostEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "showModel",
          label: "Show model",
          description:
            "Name the model driving each agent, and the thinking level it is running at, on the widget's running rows. The Agent tool result and the conversation viewer show the pair either way — this adds it to the widget, where the row is already dense.",
          currentValue: isShowModelEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "viewerMarkdown",
          label: "Viewer markdown",
          description:
            "How much of the conversation viewer renders as Markdown. assistant = assistant text only (default); all = tool results too, for tools that emit Markdown — accepting that a Markdown pass over a diff or a log eats `#` comments, swallows a `---` line and re-fences indented output; off = everything verbatim. `m` in the viewer cycles the same setting (footer: raw / md / md+).",
          currentValue: getViewerMarkdown(),
          values: ["off", "assistant", "all"],
        },
        {
          id: "resultDisplay",
          label: "Viewer results",
          description:
            "Conversation viewer tool results: full (show output, default) or collapsed (hide result blocks). Press `r` in the viewer to toggle.",
          currentValue: getResultDisplay(),
          values: ["full", "collapsed"],
        },
        {
          id: "sessionArchive",
          label: "Session archive",
          description:
            "Move stale subagent session transcripts into an archive/ subdirectory at session start. Saved to pi's settings (session-archive.enabled), not subagents.json.",
          currentValue: getArchiveEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "archiveAgeHours",
          label: "Archive age hours",
          description: "Idle hours after which a subagent session transcript is archivable (Enter to type). Saved to pi's settings (session-archive.maxAgeHours).",
          currentValue: String(getArchiveAgeHours()),
          values: [String(getArchiveAgeHours())],
        },
        {
          id: "fleetView",
          label: "Fleet view",
          description: "Claude Code-style main+subagents list below the editor (↓/← to navigate, Enter to view)",
          currentValue: isFleetViewEnabled() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "agentMentions",
          label: "Agent mentions",
          description: "Route `@handle message` at the prompt to that agent. model = an off-screen clone of this conversation calls the Agent tool, so the agent gets a context-written prompt, a transcript and per-tool detail, and the chat stays clean; direct = started here from your text, no model call. Messaging and resuming are direct either way.",
          currentValue: getAgentMentionMode(),
          values: ["model", "direct", "off"],
        },
        {
          id: "rememberAgents",
          label: "Remember agents",
          description: "Persist subagent sessions so `@handle` can resume one long after it finished (they also appear in /resume)",
          currentValue: getRememberAgents() ? "on" : "off",
          values: ["on", "off"],
        },
        {
          id: "widgetMode",
          label: "Widget",
          description: "Above-editor agent widget: all = every agent; background = hide the ones a caller awaits inline (they already render as that caller's tool result); off = hide the widget.",
          currentValue: getWidgetMode(),
          values: ["all", "background", "off"],
        },
        {
          id: "toolDescriptionMode",
          label: "Tool description",
          description: "Agent tool description sent to the LLM: full (rich, default), compact (~75% fewer tokens, for small/local models), or custom (.pi/agent-tool-description.md with {{placeholders}})",
          currentValue: getToolDescriptionMode(),
          values: ["full", "compact", "custom"],
        },
      ];
    }

    function applyValue(id: string, value: string) {
      if (id === "maxConcurrent") {
        const n = parseInt(value, 10);
        if (n >= 1) {
          manager.setMaxConcurrent(n);
          notifyApplied(ctx, `Max concurrency set to ${n}`);
        }
      } else if (id === "defaultMaxTurns") {
        const n = parseInt(value, 10);
        if (n === 0) {
          setDefaultMaxTurns(undefined);
          notifyApplied(ctx, "Default max turns set to unlimited");
        } else if (n >= 1) {
          setDefaultMaxTurns(n);
          notifyApplied(ctx, `Default max turns set to ${n}`);
        }
      } else if (id === "graceTurns") {
        const n = parseInt(value, 10);
        if (n >= 1) {
          setGraceTurns(n);
          notifyApplied(ctx, `Grace turns set to ${n}`);
        }
      } else if (id === "maxSubagentDepth") {
        const n = parseInt(value, 10);
        if (n >= 0) {
          setMaxSubagentDepth(n);
          notifyApplied(
            ctx,
            n <= 1
              ? "Nested delegation disabled"
              : `Nested depth set to ${n}. Applies to agents started from now on.`,
          );
        }
      } else if (id === "joinMode") {
        setDefaultJoinMode(value as JoinMode);
        notifyApplied(ctx, `Default join mode set to ${value}`);
      } else if (id === "schedulingEnabled") {
        const enabled = value === "on";
        if (enabled === isSchedulingEnabled()) {
          ctx.ui.notify(`Scheduling already ${enabled ? "enabled" : "disabled"}.`, "info");
        } else {
          setSchedulingEnabled(enabled);
          if (!enabled) scheduler.stop();  // immediate kill — outstanding fires stop ticking
          notifyApplied(
            ctx,
            `Scheduling ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`,
          );
        }
      } else if (id === "workflowsEnabled") {
        const enabled = value === "on";
        if (enabled === isWorkflowsEnabled()) {
          ctx.ui.notify(`Workflows already ${enabled ? "enabled" : "disabled"}.`, "info");
        } else {
          setWorkflowsEnabled(enabled);
          // Runs already in flight keep going: the switch governs whether the
          // tool is offered, and killing live agents on a settings toggle would
          // lose work the user never asked to discard.
          notifyApplied(
            ctx,
            `Workflows ${enabled ? "enabled" : "disabled"}. Tool spec change takes effect on next pi session.`,
          );
        }
      } else if (id === "scopeModels") {
        const enabled = value === "on";
        setScopeModelsEnabled(enabled);
        notifyApplied(ctx, `Scope models ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "allowModelFallback") {
        const enabled = value === "on";
        setAllowModelFallback(enabled);
        notifyApplied(
          ctx,
          enabled
            ? "Agent model switching allowed"
            : "Agent model switching off — a frontmatter model is now a hard lock",
        );
      } else if (id === "gitProtectionEnabled") {
        const enabled = value === "on";
        setGitProtectionEnabled(enabled);
        notifyApplied(
          ctx,
          enabled
            ? "Git protection enabled — subagents may only read the repository"
            : "Git protection disabled — subagents may now commit, push, reset and checkout",
        );
      } else if (id === "strictAgentFiles") {
        const enabled = value === "on";
        strictAgentFiles = enabled;
        notifyApplied(ctx, `Strict agent files ${enabled ? "enabled" : "disabled"}. Takes effect on next pi session.`);
      } else if (id === "disableDefaultAgents") {
        const enabled = value === "on";
        setDisableDefaultAgents(enabled);
        notifyApplied(ctx, `Default agents ${enabled ? "disabled" : "enabled"}. Tool spec change takes effect on next pi session.`);
      } else if (id === "fallbackSubagent") {
        setFallbackSubagent(value);
        notifyApplied(
          ctx,
          value === NO_FALLBACK
            ? "Unknown or disabled agent types will now be rejected"
            : `Unknown agent types will fall back to ${value}`,
        );
      } else if (id === "outputTranscript") {
        const enabled = value === "on";
        setOutputTranscriptDefault(enabled);
        notifyApplied(ctx, `Output transcript ${enabled ? "enabled" : "disabled"} by default`);
      } else if (id === "worktreeIsolation") {
        const enabled = value === "on";
        setWorktreeIsolationEnabled(enabled);
        // The refusal is live, but the tool schema is built at registration, so
        // the isolation parameter only appears/disappears next session.
        notifyApplied(
          ctx,
          `Worktree isolation ${enabled ? "enabled" : "disabled"}. Tool parameter updates on next pi session.`,
        );
      } else if (id === "toolDescriptionMode") {
        setToolDescriptionMode(value as ToolDescriptionMode);
        notifyApplied(ctx, `Tool description set to ${value}. Takes effect on next pi session.`);
      } else if (id === "reportUsage") {
        const enabled = value === "on";
        setReportUsage(enabled);
        notifyApplied(
          ctx,
          enabled
            ? "Subagent usage now counted in this session's totals"
            : "Subagent usage no longer counted in this session's totals",
        );
      } else if (id === "showCost") {
        const enabled = value === "on";
        setShowCost(enabled);
        notifyApplied(ctx, `Cost display ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "showModel") {
        const enabled = value === "on";
        setShowModel(enabled);
        notifyApplied(ctx, `Model display ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "viewerMarkdown") {
        setViewerMarkdown(value as ViewerMarkdownMode);
        notifyApplied(ctx, `Viewer markdown set to ${value}`);
      } else if (id === "resultDisplay") {
        setResultDisplay(value as ResultDisplayMode);
        notifyApplied(ctx, `Viewer results set to ${value}`);
      } else if (id === "sessionArchive") {
        const enabled = value === "on";
        setArchiveEnabled(enabled);
        persistArchiveSettings(
          ctx,
          enabled
            ? "Session archive enabled — stale subagent sessions move to archive/ at session start"
            : "Session archive disabled",
        );
      } else if (id === "archiveAgeHours") {
        const n = parseInt(value, 10);
        if (n >= 1) {
          setArchiveAgeHours(n);
          persistArchiveSettings(ctx, `Archive age set to ${n} hour${n === 1 ? "" : "s"}`);
        }
      } else if (id === "fleetView") {
        const enabled = value === "on";
        setFleetViewEnabled(enabled);
        notifyApplied(ctx, `Fleet view ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "agentMentions") {
        const mode = value as AgentMentionMode;
        setAgentMentionMode(mode);
        notifyApplied(
          ctx,
          mode === "off"
            ? "Agent mentions disabled"
            : mode === "model"
              ? "Agent mentions on — a conversation clone starts a mentioned agent off-screen"
              : "Agent mentions on — a mentioned agent starts here, with no model call",
        );
      } else if (id === "rememberAgents") {
        const enabled = value === "on";
        setRememberAgents(enabled);
        notifyApplied(ctx, `Remember agents ${enabled ? "enabled" : "disabled"}`);
      } else if (id === "widgetMode") {
        setWidgetMode(value as WidgetMode);
        notifyApplied(ctx, `Widget set to ${value}`);
      }
    }

    let list: SettingsList;
    // Track current selection index directly (SettingsList doesn't expose it).
    // Updated on arrow keys so Enter knows which field is selected immediately.
    let currentIndex = 0;

    const result = await ctx.ui.custom<string | undefined>((_tui, _theme, _kb, done) => {
      const items = buildItems();

      list = new SettingsList(
        items,
        items.length + 2,
        getSettingsListTheme(),
        (id, newValue) => {
          applyValue(id, newValue);
        },
        () => done(undefined as undefined),
      );

      const container = new Container();
      container.addChild(new Text("⚙  Subagent Settings", 0, 0));
      container.addChild(new Spacer(1));
      container.addChild(list);

      return {
        render: (w: number) => container.render(w),
        invalidate: () => container.invalidate(),
        handleInput: (data: string) => {
          // Track navigation so Enter knows the current field
          if (matchesKey(data, "up")) {
            currentIndex = Math.max(0, currentIndex - 1);
          } else if (matchesKey(data, "down")) {
            currentIndex = Math.min(items.length - 1, currentIndex + 1);
          }

          // Enter on numeric field → close and prompt for typed input
          if (matchesKey(data, Key.enter) && NUMERIC_IDS.has(items[currentIndex].id)) {
            done(items[currentIndex].id);
            return;
          }
          list.handleInput?.(data);
        },
      };
    });

    // If a numeric field ID was returned, prompt for typed input
    if (result && NUMERIC_IDS.has(result)) {
      const current = result === "maxConcurrent"
        ? String(manager.getMaxConcurrent())
        : result === "defaultMaxTurns"
            ? String(getDefaultMaxTurns() ?? 0)
            : result === "maxSubagentDepth"
              ? String(getMaxSubagentDepth())
              : result === "archiveAgeHours"
                ? String(getArchiveAgeHours())
                : String(getGraceTurns());

      const label = result === "maxConcurrent"
        ? "Max concurrency (1+)"
        : result === "defaultMaxTurns"
            ? "Default max turns (0 = unlimited)"
            : result === "maxSubagentDepth"
              ? "Nested depth (0/1 = nesting off)"
              : result === "archiveAgeHours"
                ? "Archive age hours (1+)"
                : "Grace turns (1+)";

      // Loop until user enters a valid integer or cancels (Esc / null).
      // Silently trims whitespace; rejects non-numeric input by re-prompting.
      let input: string | undefined = await ctx.ui.input(label, current);
      while (input != null) {
        const trimmed = input.trim();
        const n = Number(trimmed);
        if (trimmed !== "" && Number.isInteger(n)) {
          applyValue(result, String(n));
          await showSettings(ctx);
          return;
        }
        // Invalid — re-prompt with the user's last entry so they can edit it
        input = await ctx.ui.input(label, trimmed);
      }
    }
  }

  // Persist the current snapshot, emit `subagents:settings_changed`, and surface
  // the right toast. Successful saves show info; persistence failures downgrade
  // to warning so users aren't silently reverted on restart. Event fires regardless
  // of outcome so listeners see the in-memory change.
  /**
   * Persist + broadcast the settings, silent on success — for a change whose
   * feedback is the UI it just changed: the viewer's `m` key, where a
   * notification per press would talk over the overlay it is describing.
   *
   * A *failed* write still speaks. Every other settings path warns when the
   * value is session-only, and swallowing it here would leave a preference
   * looking persisted when the next session will not have it.
   */
  function persistSettings(ctx: ExtensionCommandContext | undefined, changeMsg: string): void {
    const { message, level } = saveAndEmitChanged(
      snapshotSettings(),
      changeMsg,
      (event, payload) => pi.events.emit(event, payload),
    );
    // `ctx` is absent only on the fleet path between sessions, where
    // `currentCtx` has been cleared and there is no UI to carry the warning to.
    // The write still happens.
    if (level === "warning") ctx?.ui.notify(message, level);
  }

  function notifyApplied(ctx: ExtensionCommandContext, successMsg: string) {
    const { message, level } = saveAndEmitChanged(
      snapshotSettings(),
      successMsg,
      (event, payload) => pi.events.emit(event, payload),
    );
    ctx.ui.notify(message, level);
  }

  /**
   * Persist the session-archive section to pi's project settings.json —
   * deliberately NOT `saveAndEmitChanged`, whose whole-file rewrite targets
   * `.pi/subagents.json`; routing pi's own settings through it would wipe
   * everything else pi has stored there. Mirrors saveSettings' contract:
   * info on success, warning naming the failure otherwise.
   */
  function persistArchiveSettings(ctx: ExtensionCommandContext, successMsg: string): void {
    const ok = persistArchiveConfig(ctx.cwd, { enabled: archiveEnabled, maxAgeHours: archiveAgeHours });
    ctx.ui.notify(
      ok ? successMsg : `${successMsg} (session only; failed to persist to pi settings)`,
      ok ? "info" : "warning",
    );
  }

  pi.registerCommand("agents", {
    description: "Manage agents",
    handler: async (_args, ctx) => { await showAgentsMenu(ctx); },
  });

  /**
   * What `/agents → Workflows` and the fleet list's `workflow` rows need from
   * here. One object, built once: both entry points open the same inspector,
   * and handing them different views of the session would let the two drift.
   */
  const workflowMenuDeps: WorkflowMenuDeps = {
    tasks: workflowTasks,
    getRecord: id => manager.getRecord(id),
    viewAgentConversation,
    // Read lazily: `currentCtx` is rebound on every session_start, and the
    // fleet list may act between sessions, when there is none.
    getCtx: () => currentCtx as unknown as ExtensionCommandContext | undefined,
  };

  // The selection lives on the widget now (it renders the rows), so the fleet
  // list borrows the widget's roster and reports selection moves back to it —
  // one list, painted once, above the editor.
  fleet.setSelectionTarget(widget);
}
