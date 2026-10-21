/**
 * session-result.ts — read a finished agent's result back out of the session
 * file it left on disk.
 *
 * `get_subagent_result` answers from the live `AgentRecord`, which is memory
 * only. A restart, a session switch, or the 24h sweep clears that memory while
 * the conversation is still sitting in `<sessionDir>/<file>.jsonl` — so the
 * tool used to answer `Agent not found` with the answer in the next directory.
 *
 * This module rebuilds exactly the part of a record the tool prints: the final
 * status (from how the last assistant turn stopped), the last answer text, tool
 * and token counts, the wall-clock duration, and the child's most recent
 * `subagent_todo` listing. Nothing is invented: a field the session does not
 * carry stays undefined and the caller omits that line.
 */

import { existsSync } from "node:fs";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { extractText } from "./context.js";
import { NESTED_TODO_TOOL_NAME } from "./nested-todos.js";

/** 復元した結果のうち、get_subagent_result が実際に表示する項目だけ。 */
export interface DiskSessionResult {
  /** セッション名の先頭トークン（エージェント種別）。無ければ general-purpose。 */
  type: string;
  /** 最新のセッション名（`type#handle#alias#id8` 形式）。 */
  name?: string;
  /**
   * 最後の assistant ターンの stopReason から決める終端状態。
   * stop / toolUse / length → completed、error → error、aborted → stopped。
   */
  status: "completed" | "error" | "stopped";
  /** 最後の空でない assistant 本文。 */
  result: string;
  /** 最後のターンが error で終わったときの errorMessage。 */
  error?: string;
  /** assistant メッセージが持つ toolCall の総数。 */
  toolUses: number;
  /** 全 assistant メッセージの totalTokens 合計。 */
  tokens: number;
  /** 全 assistant メッセージの cost.total 合計（USD）。 */
  cost: number;
  /** セッション最初のエントリから最後のエントリまでの経過ミリ秒。 */
  durationMs: number;
  /** 最初の user メッセージの1行目（何を頼まれたか）。 */
  description?: string;
  /** 最後の `subagent_todo` 結果本文（あれば ToDo ブロックとして添える）。 */
  todos?: string;
}

/** 表示用に1行へ畳む。 */
function firstLine(text: string, max: number): string {
  const line = text.split("\n").map(l => l.trim()).find(l => l.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max)}...` : line;
}

/** `usage.totalTokens`、無ければ内訳の合計。 */
function usageTokens(usage: unknown): number {
  const u = usage as { totalTokens?: unknown; input?: unknown; output?: unknown; cacheWrite?: unknown } | undefined;
  if (!u || typeof u !== "object") return 0;
  if (typeof u.totalTokens === "number") return u.totalTokens;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return num(u.input) + num(u.output) + num(u.cacheWrite);
}

/** `usage.cost.total`。 */
function usageCost(usage: unknown): number {
  const cost = (usage as { cost?: { total?: unknown } } | undefined)?.cost;
  return typeof cost?.total === "number" ? cost.total : 0;
}

/**
 * セッションファイル1本から結果ビューを組み立てる。
 *
 * `SessionManager.open` を使うのは、compaction 済みのセッションで
 * 「モデルが見ている現在の会話」を正しく復元できる唯一の経路だから
 * （生の entries を舐めると要約前の古いターンを最後の発言と誤認する）。
 *
 * メッセージが1件も無いファイルは undefined を返す — 結果として提示できる
 * ものが無いので、呼び出し側は「見つかったが空」と言い分けられる。
 */
export function readSessionResultFromDisk(path: string): DiskSessionResult | undefined {
  if (!existsSync(path)) return undefined;

  let manager: SessionManager;
  try {
    manager = SessionManager.open(path);
  } catch {
    return undefined;
  }

  let entries: SessionEntry[];
  try {
    entries = manager.getEntries();
  } catch {
    return undefined;
  }

  let messages: Array<Record<string, unknown>>;
  try {
    messages = manager.buildSessionContext().messages as unknown as Array<Record<string, unknown>>;
  } catch {
    // 壊れた1エントリで丸ごと諦めない: 生の message エントリだけでも読む。
    messages = entries
      .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
      .map(e => e.message as unknown as Record<string, unknown>);
  }
  if (messages.length === 0) return undefined;

  let name: string | undefined;
  try {
    name = manager.getSessionName();
  } catch {
    name = undefined;
  }

  let status: DiskSessionResult["status"] = "completed";
  let result = "";
  let error: string | undefined;
  let toolUses = 0;
  let tokens = 0;
  let cost = 0;
  let description: string | undefined;
  let todos: string | undefined;
  /** 最後に見た assistant メッセージ（終端状態はこれだけで決まる）。 */
  let lastAssistant: Record<string, unknown> | undefined;

  for (const msg of messages) {
    const role = msg.role;
    const content = Array.isArray(msg.content) ? (msg.content as Array<Record<string, unknown>>) : undefined;

    if (role === "user") {
      const text = typeof msg.content === "string" ? msg.content : extractText(msg.content as unknown[] ?? []);
      if (description === undefined && text.trim()) description = firstLine(text, 120);
      continue;
    }

    if (role === "toolResult") {
      // ToDo は状態ではなくツール結果として残る。最後に実行された一覧を採る。
      if (msg.toolName === NESTED_TODO_TOOL_NAME) {
        const text = extractText(content ?? []).trim();
        if (text) todos = text;
      }
      continue;
    }

    if (role !== "assistant") continue;

    for (const part of content ?? []) {
      if (part.type === "toolCall") toolUses++;
    }
    tokens += usageTokens(msg.usage);
    cost += usageCost(msg.usage);
    const text = extractText(content ?? []).trim();
    // 最後の「空でない」本文を採る: 最終ターンが空で死んでも直前の答えを残す。
    if (text) result = text;
    lastAssistant = msg;
  }

  if (lastAssistant) {
    const stopReason = lastAssistant.stopReason;
    if (stopReason === "error") {
      status = "error";
      const message = lastAssistant.errorMessage;
      error = typeof message === "string" && message.trim() ? message.trim() : "provider error with no output";
    } else if (stopReason === "aborted") {
      // pi の "aborted" は「途中で止まった」の意。ユーザー停止かターン上限かは
      // ディスクからは区別できないので、断定しない語（stopped）に寄せる。
      status = "stopped";
    }
  } else {
    // assistant が1件も無い = プロンプトだけ書かれて何も返っていない。
    // これを「completed / No output」として返すと、実際にはまだ何もしていない
    // エージェントを完了扱いしてしまう。ディスク復元の対象外（undefined）。
    return undefined;
  }

  const firstAt = Date.parse(String(manager.getHeader()?.timestamp ?? entries[0]?.timestamp ?? ""));
  const lastAt = Date.parse(String(entries[entries.length - 1]?.timestamp ?? ""));
  const durationMs = Number.isFinite(firstAt) && Number.isFinite(lastAt) && lastAt >= firstAt ? lastAt - firstAt : 0;

  const type = name?.includes("#") ? name.split("#")[0] : name ?? "general-purpose";
  return { type, name, status, result, error, toolUses, tokens, cost, durationMs, description, todos };
}
