/**
 * `ask_user` の質問を、エージェント名を左上に置いた角丸ボックスで描く。
 *
 * 見た目（tui_themes のユーザー / アシスタント枠と同じスタイル・同じ色トークン）:
 *   ╭─ executor-2 ──────────────────────────────────╮
 *   │ `.entei-resizable-panel-side` の背景を…        │
 *   │ 触ってはいけない箇所を残す方針で進めますか？      │
 *   ╰───────────────────────────────────────────────╯
 *
 * なぜこのファイルが「ハーネス側」にあるのか:
 *   カスタムメッセージの描画は `registerMessageRenderer(customType, …)` で決まり、
 *   pi の `ExtensionRunner.getMessageRenderer()` は**拡張の読み込み順で最初に一致した
 *   もの**を返す（`dist/core/extensions/runner.js` getMessageRenderer）。この拡張は
 *   `settings.json` の packages 先頭にあるため、`subagent-notification` の描画は
 *   ここが唯一の持ち主。tui_themes 側で同じ customType を登録しても選ばれない。
 *   よって「質問待機中だけ枠にする」判断もここで行う（完了通知は従来のカードのまま）。
 *
 * 色:
 *   枠線は `thinkingText`、ラベルは `accent`（tui_themes の枠と同じ）。
 *   本文は無色（端末の既定前景）。ハードコード色は使わない。
 *
 * CPU 設計:
 *   タイマー・再帰なし。`render(width)` が呼ばれたときだけ組み立て、
 *   幅ごとに結果をキャッシュする（2 フレーム目以降は同じ配列を返す）。
 */
import { type Component, visibleWidth } from "@earendil-works/pi-tui";

/** 枠が使える最低幅。これ未満は枠をやめてプレーン行で出す（はみ出し防止）。 */
const MIN_FRAME_WIDTH = 12;

/** 本文の折り返し幅の下限（極端に狭い端末でも 1 行は立てる）。 */
const MIN_BODY_ROOM = 8;

/** 枠の左右 1 桁（`│` と `│`）。 */
const FRAME_OVERHEAD = 2;

/** 質問として扱う `details.status`（ask_user が立てる値）。 */
const QUESTION_STATUS = "waiting for answer";

/** ラベルが取れないときの表示。 */
const FALLBACK_LABEL = "Subagent";

/** 本文が空のときの表示。 */
const FALLBACK_QUESTION = "(質問本文を取得できませんでした)";

/** 枠を使う側のテーマ最小構造（`theme.fg(token, text)` だけ要求する）。 */
export interface QuestionTheme {
  fg(token: string, text: string): string;
}

/** 質問本文として読むメッセージ。カスタムメッセージの必要部分だけ。 */
export interface QuestionMessageLike {
  content?: unknown;
  details?: { status?: unknown; description?: unknown; resultPreview?: unknown } | undefined;
}

/** 上枠の定型見出し（完全一致したときだけ落とす）。 */
const HEADER_TITLE = "[質問 / Confirmation Required]";

/** 上枠の定型 2 行目（`サブエージェント <name> から確認・質問が届きました：`）。 */
const HEADER_FROM = /^サブエージェント .+ から確認・質問が届きました：$/;

/** 末尾の定型（`回答を送るには steer_subagent ツールを使用してください：`）。 */
const FOOTER_LINE = /^回答を送るには steer_subagent ツールを使用してください：$/;

/** ANSI エスケープ（幅計算とスライスのため落とす）。 */
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

/** 質問待機中の通知か。 */
export function isQuestionNotification(message: QuestionMessageLike): boolean {
  return message.details?.status === QUESTION_STATUS;
}

/** カスタムメッセージの `content`（文字列 or テキストパーツ配列）を 1 本の文字列にする。 */
export function contentTextOf(message: QuestionMessageLike): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    const text = (part as { text?: unknown })?.text;
    if (typeof text === "string") parts.push(text);
  }
  return parts.join("\n");
}

/** ラベル（エージェント名）を取り出す。`details.description` が `executor-2` 等。 */
export function labelOf(message: QuestionMessageLike): string {
  const description = message.details?.description;
  if (typeof description === "string" && description.trim().length > 0) return description.trim();
  return FALLBACK_LABEL;
}

/**
 * 通知本文から「質問そのもの」を取り出す。
 *
 * ask_user は次の形で送る（`_` は空行）:
 *   `[質問 / Confirmation Required]`
 *   `サブエージェント <name> から確認・質問が届きました：`
 *   `_`
 *   `<質問本文>`
 *   `_`
 *   `回答を送るには steer_subagent ツールを使用してください：`
 *   `steer_subagent(agent_id: "…", message: "回答内容")`
 *
 * **既知の定型行に完全一致したときだけ**落とす（本文に `steer_subagent` や
 * `[質問` が含まれていても消さない）。落とした結果が空になったら全文へ戻して
 * 情報を失わない。
 */
export function extractQuestion(raw: string): string {
  const text = raw.replace(/\r\n/g, "\n");
  const lines = text.split("\n");

  // 先頭の定型（空行は読み飛ばす）。
  let start = 0;
  while (start < lines.length && lines[start].trim().length === 0) start++;
  if (start < lines.length && lines[start].trim() === HEADER_TITLE) start++;
  while (start < lines.length && lines[start].trim().length === 0) start++;
  if (start < lines.length && HEADER_FROM.test(lines[start].trim())) start++;

  // 末尾の定型（`回答を送るには steer_subagent ツールを使用してください：`）以降を落とす。
  // ハーネスは必ずその直後に `steer_subagent(agent_id: …)` 行を続けるので、
  // **次行が `steer_subagent(` で始まるときだけ**定型とみなす（本文の最終行が
  // 偶然その文言と一致しても消さない）。
  let end = lines.length;
  for (let i = lines.length - 1; i >= start; i--) {
    if (!FOOTER_LINE.test(lines[i].trim())) continue;
    const next = lines[i + 1]?.trim() ?? "";
    if (!next.startsWith("steer_subagent(")) continue;
    end = i;
    break;
  }

  const body = lines
    .slice(start, end)
    .join("\n")
    .replace(/^[\n]+/, "")
    .replace(/[\s\n]+$/, "");
  if (body.length > 0) return body;

  const fallback = text.trim();
  return fallback.length > 0 ? fallback : FALLBACK_QUESTION;
}

/**
 * 1 行を `room` カラムに折り返す（全角は 2 カラムとして数える）。
 *
 * `innerRoom` が 1 カラムになる極端な幅では、結合文字やサロゲートペアが行分割されて
 * 壊れるため、口金を 1 カラムに潰さず素直に 1 行として返す（＝呼び出し側で枠を諦める）。
 */
export function wrapPlainLine(line: string, room: number): string[] {
  const plain = line.replace(ANSI, "");
  if (plain.length === 0) return [""];
  const width = Math.max(1, room);
  const out: string[] = [];
  let current = "";
  let currentWidth = 0;
  for (const char of plain) {
    const charWidth = visibleWidth(char);
    // 1 カラムしか無いなら分割しない（グラフェムが壊れる）。
    if (width === 1) return [plain];
    if (currentWidth + charWidth > width && current.length > 0) {
      out.push(current);
      current = char;
      currentWidth = charWidth;
      continue;
    }
    current += char;
    currentWidth += charWidth;
  }
  out.push(current);
  return out;
}

/** 折り返し済みの本文行を作る（空行も 1 行として残す）。 */
export function questionBodyLines(question: string, innerRoom: number): string[] {
  const lines: string[] = [];
  for (const raw of question.replace(/\r\n/g, "\n").split("\n")) {
    for (const line of wrapPlainLine(raw, innerRoom)) lines.push(line);
  }
  return lines;
}

/** `visibleWidth` 基準でラベルを `maxColumns` に切り詰める（溢れたら `…`）。 */
export function truncateLabel(label: string, maxColumns: number): string {
  const width = Math.max(0, maxColumns);
  if (visibleWidth(label) <= width) return label;
  let out = "";
  let used = 0;
  for (const char of label) {
    const charWidth = visibleWidth(char);
    if (used + charWidth > width) break;
    out += char;
    used += charWidth;
  }
  return out;
}

/** 幅を合わせるための右パディング。 */
function padLine(line: string, room: number): string {
  return `${line}${" ".repeat(Math.max(0, room - visibleWidth(line)))}`;
}

/**
 * 角丸の枠を組み立てる（`tui_themes` の `renderMessageFrame` と同じ形・同じ色）。
 * ラベルは枠に収まるよう切り詰める。
 */
export function renderQuestionFrame(options: {
  width: number;
  label: string;
  bodyLines: string[];
  theme: QuestionTheme;
}): string[] {
  const { width, bodyLines, theme } = options;
  if (bodyLines.length === 0) return [];
  const room = Math.max(MIN_BODY_ROOM, width - FRAME_OVERHEAD);
  const inner = Math.max(1, room - 2);
  const border = (text: string) => theme.fg("thinkingText", text);
  const rail = border("│");
  // 上枠は `╭─ <label> ─────╮`。上枠の実幅は `labelWidth + fill + 5` なので、
  // `labelWidth ≤ room - 4`（fill の最小 1 を含む）までラベルを切り詰めて
  // 枠幅が `room + 2` を超えない（＝端末幅を超えない）ようにする。
  const label = truncateLabel(options.label, room - 4);
  const labelWidth = visibleWidth(label);
  const fill = Math.max(1, room - labelWidth - 3);
  // ラベル（サブエージェント名）を赤（`error` トークン）にして「答えるべき質問」を一目で示す。
  const top = `${border("╭─ ")}${theme.fg("error", label)}${border(" ")}${border("─".repeat(fill))}${border("╮")}`;
  const bottom = `${border("╰")}${border("─".repeat(room))}${border("╯")}`;
  // 質問本文はデフォルト色のまま（読みやすさ優先）。
  const body = bodyLines.map((line) => `${rail} ${padLine(line, inner)} ${rail}`);
  return [top, ...body, bottom];
}

/**
 * `ask_user` の質問を描くコンポーネントを作る。
 *
 * 幅が `MIN_FRAME_WIDTH` 未満なら枠をやめてプレーン行を返す（ラベルも枠も入らない幅で
 * 端末を壊さないため）。同じ幅の 2 回目以降は前回の配列をそのまま返す。
 */
export function createQuestionComponent(
  message: QuestionMessageLike,
  theme: QuestionTheme,
): Component | undefined {
  if (!theme || typeof theme.fg !== "function") return undefined;
  const label = labelOf(message);
  const question = extractQuestion(contentTextOf(message));
  let cache: { width: number; lines: string[] } | undefined;

  return {
    render(width: number): string[] {
      if (cache && cache.width === width) return cache.lines;
      const safeWidth = Math.max(1, width);
      let lines: string[];
      if (safeWidth < MIN_FRAME_WIDTH) {
        // 枠を組めない幅ではプレーン行（はみ出しても枠線が崩れない）。
        lines = questionBodyLines(question, Math.max(1, safeWidth));
      } else {
        const bodyRoom = Math.max(MIN_BODY_ROOM, safeWidth - FRAME_OVERHEAD);
        const innerRoom = Math.max(1, bodyRoom - 2);
        lines = renderQuestionFrame({
          width: safeWidth,
          label,
          bodyLines: questionBodyLines(question, innerRoom),
          theme,
        });
      }
      cache = { width: safeWidth, lines };
      return lines;
    },
    invalidate(): void {
      cache = undefined;
    },
  };
}
