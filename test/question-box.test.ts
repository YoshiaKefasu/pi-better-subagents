/**
 * `question-box.ts`（ask_user の質問を角丸ボックスで見せる）の検証。
 *
 * 重点:
 *   - 質問待機中（details.status === "waiting for answer"）だけ枠で描く。
 *   - 完了通知は従来のカード（Text）のまま（回帰）。
 *   - ラベルはエージェント名（details.description = executor-2）。
 *   - 定型文（見出し / steer_subagent の案内）は落ち、**質問本文は落ちない**。
 *   - 全角を含んでも枠が端末幅を超えない（狭幅では枠をやめてプレーン行）。
 *   - 幅ごとにキャッシュする（タイマー・ループなし）。
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import subagentsExtension from "../src/index.js";
import {
  contentTextOf,
  createQuestionComponent,
  extractQuestion,
  isQuestionNotification,
  labelOf,
  questionBodyLines,
  renderQuestionFrame,
  truncateLabel,
  wrapPlainLine,
} from "../src/question-box.js";
import { makePi } from "./helpers/boot-extension.js";

/** テーマモック: fg(token, text) → text（トークン呼び出しを記録）。 */
function makeTheme() {
  const tokens: string[] = [];
  return {
    tokens,
    theme: {
      fg: (token: string, text: string) => {
        tokens.push(token);
        return text;
      },
      bold: (text: string) => text,
      dim: (text: string) => text,
      muted: (text: string) => text,
      success: (text: string) => text,
      error: (text: string) => text,
    } as any,
  };
}

/** pi-better-subagents の ask_user が実際に送る content を再現する。 */
const ASK_USER_CONTENT =
  "[質問 / Confirmation Required]\n" +
  "サブエージェント executor-2 から確認・質問が届きました：\n\n" +
  "`.entei-resizable-panel-side` の背景を `var(--entei-bg)` にして、触ってはいけない箇所を残す方針で進めますか？\n\n" +
  "回答を送るには steer_subagent ツールを使用してください：\n" +
  'steer_subagent(agent_id: "aca4b957-1111-2222-3333-444455556666", message: "回答内容")';

const questionMessage = {
  content: ASK_USER_CONTENT,
  details: { status: "waiting for answer", description: "executor-2" },
};

/** ANSI を落として表示幅を測る（全角は 2 カラム）。 */
const plainWidth = (line: string) => visibleWidth(line.replace(/\x1b\[[0-9;]*m/g, ""));

describe("isQuestionNotification / labelOf / contentTextOf", () => {
  it("waiting for answer だけ質問として扱う", () => {
    expect(isQuestionNotification(questionMessage)).toBe(true);
    expect(isQuestionNotification({ details: { status: "completed" } })).toBe(false);
    expect(isQuestionNotification({})).toBe(false);
  });

  it("ラベルは詳細の description（エージェント名）", () => {
    expect(labelOf(questionMessage)).toBe("executor-2");
    expect(labelOf({ details: {} })).toBe("Subagent");
  });

  it("content がパーツ配列でも本文を取り出せる", () => {
    expect(contentTextOf({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toBe("a\nb");
    expect(contentTextOf({ content: 42 })).toBe("");
  });
});

describe("extractQuestion", () => {
  it("定型文を落として質問本文だけを残す", () => {
    const question = extractQuestion(ASK_USER_CONTENT);
    expect(question).toContain("entei-resizable-panel-side");
    expect(question).toContain("進めますか？");
    expect(question).not.toContain("[質問 / Confirmation Required]");
    expect(question).not.toContain("回答を送るには steer_subagent");
    expect(question).not.toContain("から確認・質問が届きました");
  });

  it("本文に steer_subagent を含んでいても消さない（誤爆しない）", () => {
    // 定型行と**完全一致**しないので落とさない。
    const raw =
      "[質問 / Confirmation Required]\n" +
      "サブエージェント executor-2 から確認・質問が届きました：\n\n" +
      "steer_subagent の使い方を教えてください。\n\n" +
      "パートB も確認したいです。\n\n" +
      "回答を送るには steer_subagent ツールを使用してください：\n" +
      'steer_subagent(agent_id: "x", message: "y")';
    const question = extractQuestion(raw);
    expect(question).toContain("steer_subagent の使い方を教えてください。");
    expect(question).toContain("パートB も確認したいです。");
    expect(question).not.toContain("回答を送るには steer_subagent");
  });

  it("本文の途中ブロックを消さない（中間に steer_subagent を含むケース）", () => {
    const raw =
      "パートA\n\nsteer_subagent についてどう思う？\n\nパートB";
    expect(extractQuestion(raw)).toBe("パートA\n\nsteer_subagent についてどう思う？\n\nパートB");
  });

  it("本文の最終行が定型文言と一致しても、次行が steer_subagent( でなければ消さない", () => {
    // 本文が「回答を送るには steer_subagent ツールを使用してください：」で終わっていても、
    // その直後にハーネスの呼び出し行が続かないなら本文として残す。
    const raw = "確認したいことがあります。\n回答を送るには steer_subagent ツールを使用してください：";
    expect(extractQuestion(raw)).toBe(raw);
  });

  it("定型だけの本文は全文フォールバックで情報を失わない", () => {
    const raw = "[質問 / Confirmation Required]\nサブエージェント x から確認・質問が届きました：";
    const question = extractQuestion(raw);
    expect(question.length).toBeGreaterThan(0);
    expect(question).toContain("サブエージェント x");
  });

  it("空本文はプレースホルダを返す", () => {
    expect(extractQuestion("   \n\n ")).toBe("(質問本文を取得できませんでした)");
  });
});

describe("wrapPlainLine / questionBodyLines / truncateLabel", () => {
  it("全角を 2 カラムとして折り返す", () => {
    const wrapped = wrapPlainLine("あいうえおかきくけこ", 6);
    expect(wrapped).toEqual(["あいう", "えおか", "きくけ", "こ"]);
  });

  it("折り返した行は必ず幅以内に収まる", () => {
    for (const line of wrapPlainLine("日本語とEnglishの混在テキストです", 9)) {
      expect(plainWidth(line)).toBeLessThanOrEqual(9);
    }
  });

  it("幅 1 カラムでは分割しない（グラフェム保護）", () => {
    expect(wrapPlainLine("e\u0301x", 1)).toEqual(["e\u0301x"]);
  });

  it("空行は 1 行として残す", () => {
    expect(questionBodyLines("a\n\nb", 10)).toHaveLength(3);
  });

  it("長いラベルは列幅で切り詰める", () => {
    const label = "a-very-long-agent-name-indeed";
    expect(truncateLabel(label, 10)).toHaveLength(10);
    expect(truncateLabel("executor-2", 30)).toBe("executor-2");
  });
});

describe("createQuestionComponent", () => {
  it("質問待機中は角丸の枠で描く", () => {
    const { theme, tokens } = makeTheme();
    const box = createQuestionComponent(questionMessage, theme)!;
    expect(typeof box.render).toBe("function");

    const width = 72;
    const lines = box.render(width);
    expect(lines[0].startsWith("╭─ ")).toBe(true);
    expect(lines[0]).toContain("executor-2");
    expect(lines[lines.length - 1].startsWith("╰")).toBe(true);
    expect(lines[1].startsWith("│ ") && lines[1].endsWith(" │")).toBe(true);
    expect(lines.join("\n")).toContain("entei-resizable-panel-side");
    for (const line of lines) expect(plainWidth(line)).toBeLessThanOrEqual(width);

    expect(tokens).toContain("thinkingText");
    expect(tokens).toContain("error");    // ラベル（エージェント名）は赤
    expect(tokens.includes("accent"), "本文はデフォルト色なので accent を使わない").toBe(false);
  });

  it("同じ幅では同じ配列を返す（キャッシュ）／幅が変われば再計算する", () => {
    const { theme } = makeTheme();
    const box = createQuestionComponent(questionMessage, theme)!;
    const first = box.render(72);
    expect(box.render(72)).toBe(first);
    const narrower = box.render(48);
    expect(narrower).not.toBe(first);
    for (const line of narrower) expect(plainWidth(line)).toBeLessThanOrEqual(48);
  });

  it("invalidate でキャッシュを捨てる（テーマ変更に追従）", () => {
    const { theme } = makeTheme();
    const box = createQuestionComponent(questionMessage, theme)!;
    const first = box.render(72);
    box.invalidate();
    expect(box.render(72)).not.toBe(first);
  });

  it("狭すぎる幅では枠をやめてプレーン行（はみ出さない）", () => {
    const { theme } = makeTheme();
    const box = createQuestionComponent(questionMessage, theme)!;
    const lines = box.render(8);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(plainWidth(line)).toBeLessThanOrEqual(8);
      expect(line.startsWith("╭")).toBe(false);
    }
  });

  it("ラベルが長くても上枠が端末幅を超えない", () => {
    const { theme } = makeTheme();
    const box = createQuestionComponent(
      { content: ASK_USER_CONTENT, details: { status: "waiting for answer", description: "x".repeat(120) } },
      theme,
    )!;
    for (const width of [16, 24, 40, 78]) {
      for (const line of box.render(width)) expect(plainWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  it("テーマが無ければ安全側で undefined", () => {
    expect(createQuestionComponent(questionMessage, undefined as any)).toBeUndefined();
  });
});

describe("renderQuestionFrame", () => {
  it("本文 0 行なら何も描かない", () => {
    const { theme } = makeTheme();
    expect(renderQuestionFrame({ width: 40, label: "x", bodyLines: [], theme })).toEqual([]);
  });
});

describe("拡張への配線（subagent-notification レンダラ）", () => {
  it("質問待機中は枠コンポーネントを返し、完了通知は従来のカードを返す", () => {
    const { pi } = makePi();
    subagentsExtension(pi);

    const call = pi.registerMessageRenderer.mock.calls.find((c: any[]) => c[0] === "subagent-notification");
    expect(call).toBeDefined();
    const renderer = call![1] as any;
    const { theme } = makeTheme();

    // 質問待機中 → 枠（render を持ち、任意の Component を返す）。
    const box = renderer(questionMessage, { expanded: false }, theme);
    expect(box).toBeDefined();
    expect(box.render(72)[0].startsWith("╭─ ")).toBe(true);

    // 完了通知 → 従来の Text カード（枠ではない）。
    const completed = renderer(
      { content: "done", details: { status: "completed", description: "executor-2", resultPreview: "ok", toolUses: 0, turnCount: 0, totalTokens: 0, durationMs: 0 } },
      { expanded: false },
      theme,
    );
    expect(completed).toBeDefined();
    const lines = completed.render(72);
    expect(lines.join("\n")).not.toContain("╭─ ");
    expect(lines.join("\n")).toContain("executor-2");
  });
});
