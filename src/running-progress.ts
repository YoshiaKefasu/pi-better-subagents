/**
 * running-progress.ts — 実行中サブエージェントの直近（tail）進捗ブロック。
 *
 * top-level get_subagent_result とネステッド result ツールが共有する。
 * 2 つの情報を合成して `--- Current Progress (running) ---` に載せる:
 *
 *   1. `session.messages` の確定済み tail（`[Assistant]:` / `[Tool: name] input`）。
 *   2. **未コミットの現行ターン**（`record.liveProgress`）＝ まだストリーミング中の
 *      発言・生成中／実行中のツール。pi は assistant を `message_end` まで
 *      `session.messages` にコミットしないため、それまでのポーリングは
 *      「作業なし」＝固定文言になりがちだった。ここを埋めるのが liveProgress。
 *
 * toolResult 本文は載せない — 親が知りたいのは「今どこまで進んだか」＝
 * 最新の発言とツール入力で、しかも実行中のツールにはそもそも結果が未着。
 * 会話の全文転送は verbose=true の仕事なので、ここは tail だけで十分。
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { extractText } from "./context.js";
import { applyResultRange, type ResultRange } from "./result-range.js";
import { describeToolInput } from "./tool-input.js";
import type { LiveProgress } from "./types.js";

/** offset/limit 未指定時に既定で見せる最大行数。窓が全行を覆えば注記は付かない。 */
export const DEFAULT_PROGRESS_LINES = 50;

/** 末尾何件のメッセージを進捗候補とするか（ここから行数上限でさらに窓を掛ける）。 */
const TAIL_MESSAGES = 12;

/** user メッセージ（初回タスク指示・steer）を要約する最大文字数。 */
const USER_CLIP_CHARS = 200;

/**
 * 進捗の出所。`AgentRecord` がそのまま満たす最小形（session + liveProgress）。
 * record を直接渡すので、未コミットの liveProgress も同時に渡せる。
 */
export interface RunningProgressSource {
  session?: AgentSession;
  liveProgress?: LiveProgress;
}

function clipUser(text: string): string {
  return text.length > USER_CLIP_CHARS ? `${text.slice(0, USER_CLIP_CHARS)}...` : text;
}

/**
 * 実行中レコードの tail 進捗ブロックを組み立てる。
 *
 * - 確定済み `session.messages` の tail に加えて、**まだコミットされていない
 *   現行ターン**（liveProgress の発言・ツール）を末尾に合成する。
 * - まだ assistant の痕跡も liveProgress も無い（作業の痕跡が無い）ときは
 *   undefined を返し、呼び出し側は従来どおり "Agent is still running..." の
 *   ままにする。
 * - `range`（offset/limit）は抽出した進捗テキストに applyResultRange で適用。
 *   両方未指定なら tail 既定の行数上限だけが効く（running 中の全文転送はしない）。
 */
export function buildRunningProgressBlock(
  source: RunningProgressSource | undefined,
  range?: ResultRange,
): string | undefined {
  const messages = source?.session?.messages;
  const live = source?.liveProgress;

  const lines: string[] = [];
  let hasWork = false;

  // 1) 確定済みメッセージの tail（従来どおり）。
  if (Array.isArray(messages) && messages.length > 0) {
    for (const msg of messages.slice(-TAIL_MESSAGES)) {
      if (msg.role === "assistant") {
        const texts: string[] = [];
        const toolLines: string[] = [];
        for (const c of msg.content) {
          if (c.type === "text" && c.text) texts.push(c.text.trim());
          else if (c.type === "toolCall") {
            const name = (c as any).name ?? (c as any).toolName ?? "unknown";
            const input = describeToolInput((c as any).arguments ?? (c as any).input);
            toolLines.push(input ? `[Tool: ${name}] ${input}` : `[Tool: ${name}]`);
          }
        }
        // 発言 → ツール呼び出しの時系列順。実行中のツールは結果が未着でも
        // 入力が載るので「今なにをしているか」が読める。
        if (texts.length > 0) { hasWork = true; lines.push(`[Assistant]: ${texts.join("\n")}`); }
        if (toolLines.length > 0) { hasWork = true; lines.push(...toolLines); }
      } else if (msg.role === "user") {
        // 初回プロンプトや steer は長いと tail を埋めるので要約のみ。
        const text = (typeof msg.content === "string" ? msg.content : extractText(msg.content)).trim();
        if (text) lines.push(`[User]: ${clipUser(text)}`);
      }
    }
  }

  // 2) 未コミットの現行ターン（ストリーミング中 / 実行中）。messages がまだ
  //    空でもここに痕跡があれば hasWork となり、応答1件目から即ブロックが出る。
  if (live) {
    const streamingText = live.currentText?.trim();
    if (streamingText) {
      hasWork = true;
      lines.push(`[Assistant]: ${streamingText}`);
    }
    for (const tc of live.recentToolCalls ?? []) {
      hasWork = true;
      lines.push(tc.input ? `[Tool: ${tc.name}] ${tc.input}` : `[Tool: ${tc.name}]`);
    }
    if (live.activeToolName) {
      // どのコミット済み呼び出しが今実行中かを示す状態表示（入力は履歴と重複しうる
      // が、ラベルが異なるので「実行中」の状態として読める）。
      hasWork = true;
      const label = live.activeToolInput
        ? `${live.activeToolName} ${live.activeToolInput}`
        : live.activeToolName;
      lines.push(`[Running Tool] ${label}`);
    }
  }

  // 作業の痕跡が無ければ進捗ブロック自体を出さない（タスク指示だけの再掲になるため）。
  if (!hasWork || lines.length === 0) return undefined;

  const effective: ResultRange =
    range && (range.offset !== undefined || range.limit !== undefined)
      ? { offset: range.offset, limit: range.limit }
      : { offset: 1, limit: DEFAULT_PROGRESS_LINES };
  const windowed = applyResultRange(lines.join("\n"), effective);
  return `--- Current Progress (running) ---\n${windowed}`;
}
