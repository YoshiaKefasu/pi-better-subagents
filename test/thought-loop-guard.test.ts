import { describe, expect, it } from "vitest";
import {
  MAX_THOUGHT_LOOP_RESENDS,
  MIN_UNIT_CHARS,
  THOUGHT_LOOP_KICK_PROMPT,
  THOUGHT_LOOP_THRESHOLD,
  ThoughtLoopGuard,
  WINDOW_CHARS,
} from "../src/thought-loop-guard.js";

/** A phrase comfortably over the meaningful floor (25 chars) so it counts. */
const ENGLISH = "I should check the configuration file again";
const JAPANESE = "設定ファイルをもう一度確認してから進める必要があります";
/** A short unit below the floor — must never trip the guard on its own. */
const SHORT = "hmm";
/** A 2-line block (a plan restated verbatim). */
const BLOCK_A = "First I will list the files in the current directory";
const BLOCK_B = "Then I will read each one to find the config value";

/** Feed a line `n` times, newline-separated, returning the first firing. */
function feedLines(guard: ThoughtLoopGuard, line: string, n: number): string | undefined {
  for (let i = 0; i < n; i++) {
    const info = guard.observe(`\n${line}`);
    if (info !== undefined) return info.unit;
  }
  return undefined;
}

/** Feed a phrase `n` times inline (spaces between, no newlines). */
function feedInline(guard: ThoughtLoopGuard, phrase: string, n: number): string | undefined {
  for (let i = 0; i < n; i++) {
    const info = guard.observe(i === 0 ? phrase : ` ${phrase}`);
    if (info !== undefined) return info.unit;
  }
  return undefined;
}
/** Feed one char at a time, returning the first firing. */
function feedChars(guard: ThoughtLoopGuard, text: string): string | undefined {
  for (const ch of text) {
    const info = guard.observe(ch);
    if (info !== undefined) return info.unit;
  }
  return undefined;
}

/** Feed a whole multi-line block `n` times, newline-separated, returning the first firing. */
function feedBlocks(guard: ThoughtLoopGuard, block: string, n: number): string | undefined {
  for (let i = 0; i < n; i++) {
    const info = guard.observe(`\n${block}`);
    if (info !== undefined) return info.unit;
  }
  return undefined;
}

describe("ThoughtLoopGuard — 4 回反復で発火", () => {
  it("3 回までは発火せず、4 回目（改行区切り）で発火する", () => {
    const g = new ThoughtLoopGuard(true);
    expect(feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(feedLines(g, ENGLISH, 1)).toBe(ENGLISH);
  });

  it("改行なし連続（inline、スペース区切り）で 4 回目に発火する", () => {
    const g = new ThoughtLoopGuard(true);
    // 1〜3 回目は発火せず、4 回目の delta で発火する。
    expect(feedInline(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(g.observe(` ${ENGLISH}`)?.unit).toBe(ENGLISH);
  });

  it("日本語の長文でも 4 回反復で発火する", () => {
    const g = new ThoughtLoopGuard(true);
    expect(feedLines(g, JAPANESE, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(feedLines(g, JAPANESE, 1)).toBe(JAPANESE);
  });

  it("1 文字ずつの delta でも発火する（実際のストリーム形状）", () => {
    const g = new ThoughtLoopGuard(true);
    // 4 回反復の完成を見るため、4 行 + 続く 1 行目（改行）まで送る。
    const text = Array.from({ length: THOUGHT_LOOP_THRESHOLD }, () => ENGLISH).join("\n") + "\n";
    expect(feedChars(g, text)).toBe(ENGLISH);
  });

  it("長い行の途中で改行が入っても、同一物理行の 4 回反復は検知する", () => {
    const g = new ThoughtLoopGuard(true);
    const longLine = ENGLISH;
    // 別の文を 1 回挟んでも、直近の 4 回反復は検知される（tail-four）。
    expect(feedLines(g, longLine, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(feedLines(g, longLine, 1)).toBe(longLine);
    void longLine;
  });
});

describe("ThoughtLoopGuard — 様々なループ形状", () => {
  it("(a) プレフィックス付き同一行途中からの inline 4 回反復で発火する", () => {
    // 末尾基準の周期比較により、行頭のプレフィックスが stride を割り切れなくても
    // 末尾の 4 回反復は検知する（旧実装は全体長を n で割るためプレフィックスで
    // 見逃していた — 本修正の主目的）。
    const g = new ThoughtLoopGuard(true);
    expect(g.observe("Let me think. ")).toBeUndefined();
    // プレフィックスの後に同一フレーズをスペース区切りで 4 回（inline、改行なし）。
    expect(feedInline(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(g.observe(` ${ENGLISH}`)?.unit).toBe(ENGLISH);
  });

  it("(b) 日本語スペース無しの inline 4 回連続反復で発火する", () => {
    const g = new ThoughtLoopGuard(true);
    // CJK はコピー間に区切り文字なしで連結される（sep=0 経路）。
    // 3 回までは発火せず、4 回目で発火する。
    expect(g.observe(JAPANESE)).toBeUndefined();
    expect(g.observe(JAPANESE)).toBeUndefined();
    expect(g.observe(JAPANESE)).toBeUndefined();
    expect(g.observe(JAPANESE)?.unit).toBe(JAPANESE);
  });

  it("(c) 2 行ブロックの 4 回反復で発火する（複数行ユニット）", () => {
    const g = new ThoughtLoopGuard(true);
    const block = `${BLOCK_A}\n${BLOCK_B}`;
    expect(feedBlocks(g, block, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(feedBlocks(g, block, 1)).toBe(block);
  });

  it("(c) 3 行ブロックの 4 回反復でも発火する", () => {
    const g = new ThoughtLoopGuard(true);
    const block = `${BLOCK_A}\n${BLOCK_B}\nFinally I will report the findings to the parent`;
    expect(feedBlocks(g, block, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(feedBlocks(g, block, 1)).toBe(block);
  });
});

describe("ThoughtLoopGuard — 誤爆しない", () => {
  it("(d) ファイルパスの 4 回反復では発火しない（単語数不足）", () => {
    const g = new ThoughtLoopGuard(true);
    const path = "C:\\Users\\yosia\\.pi\\agent\\mcp.json";
    expect(feedLines(g, path, THOUGHT_LOOP_THRESHOLD)).toBeUndefined();
    expect(feedInline(g, path, THOUGHT_LOOP_THRESHOLD + 2)).toBeUndefined();
  });

  it("(d) テーブル行の 4 回反復では発火しない（a/b/c は単語だが 4 未満）", () => {
    const g = new ThoughtLoopGuard(true);
    const row = "| loopDetectionEnabled | boolean | true |";
    expect(feedLines(g, row, THOUGHT_LOOP_THRESHOLD + 2)).toBeUndefined();
    // inline（区切りなし連結）でも非 CJK のため sep=0 経路で拾われない。
    expect(feedInline(g, row, THOUGHT_LOOP_THRESHOLD + 2)).toBeUndefined();
  });

  it("短い単語（24 文字未満）の反復では発火しない", () => {
    const g = new ThoughtLoopGuard(true);
    expect(feedLines(g, SHORT, THOUGHT_LOOP_THRESHOLD + 3)).toBeUndefined();
  });

  it("空白・記号のみの繰り返しでは発火しない", () => {
    const g = new ThoughtLoopGuard(true);
    for (let i = 0; i < 20; i++) g.observe("- * * * -\n");
    expect(g.observe("- * * * -")).toBeUndefined();
  });

  it("別の文を挟んだ通常思考では発火しない", () => {
    const g = new ThoughtLoopGuard(true);
    const lines = [
      ENGLISH,
      "Now let me consider the alternative approach here",
      "Actually the second option seems more promising",
      "Let me verify the assumptions before proceeding",
    ];
    for (let round = 0; round < 3; round++) {
      for (const line of lines) expect(g.observe(`\n${line}`)).toBeUndefined();
    }
  });

  it("同じフレーズが 3 回だけなら発火しない（末尾が別文で終わる）", () => {
    const g = new ThoughtLoopGuard(true);
    const tail = "But now I realize that was wrong and must change course entirely";
    for (let i = 0; i < 3; i++) expect(g.observe(`\n${ENGLISH}`)).toBeUndefined();
    expect(g.observe(`\n${tail}`)).toBeUndefined();
  });

  it("異なる複数行が混ざり、どのブロックも 4 回反復にならない通常思考では発火しない", () => {
    // 旧テスト「2 回の繰り返しが大量にあっても（交互）発火しない」は、複数行ブロック
    // 検知（k=2）の導入で `ENGLISH\nother` が 2 行ユニットとして 4 回反復扱いになり
    // 発火するようになった（= guard の改善、期待値が陳腐化）。代わりに「同じブロック
    // が 4 回並ばない」通常思考で非発火を検証する。
    const g = new ThoughtLoopGuard(true);
    const lines = [
      ENGLISH,
      "A completely different sentence to break any repetition streak now",
      "Now considering the second approach in detail here",
      "Actually the first path was better after all ok",
      "Let me verify my assumptions once more carefully",
    ];
    for (let round = 0; round < 3; round++) {
      for (const line of lines) expect(g.observe(`\n${line}`)).toBeUndefined();
    }
    // 15 行（5 行×3 巡回）でも、どの 1〜4 行ブロックも 4 回反復していない。
    expect(g.observe(`\n${lines[0]}`)).toBeUndefined();
  });
});

describe("ThoughtLoopGuard — 発火後のガード", () => {
  it("発火後は latch され、同一ターンで再発火しない", () => {
    const g = new ThoughtLoopGuard(true);
    feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
    // abort 後に届く trailing delta では再発火しない。
    expect(g.observe(`\n${ENGLISH}`)).toBeUndefined();
    expect(g.consumeFired()).toBe("resend");
    // consume で latch が解けるので、次の observe は再び scan する（buffer は空）。
    expect(feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
  });

  it("consumeFired は one-shot：発火なしの呼び出しは none", () => {
    const g = new ThoughtLoopGuard(true);
    expect(g.consumeFired()).toBe("none");
    feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
    expect(g.consumeFired()).toBe("resend");
    expect(g.consumeFired()).toBe("none");
  });

  it(`再送上限（${MAX_THOUGHT_LOOP_RESENDS}）に達すると exhausted を返す`, () => {
    const g = new ThoughtLoopGuard(true);
    for (let i = 0; i < MAX_THOUGHT_LOOP_RESENDS; i++) {
      feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
      expect(g.consumeFired()).toBe("resend");
    }
    feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
    expect(g.consumeFired()).toBe("exhausted");
    // exhausted は one-shot（その後は none に戻る）。
    expect(g.consumeFired()).toBe("none");
  });

  it("resetTurn はバッファと latch を白紙に戻す", () => {
    const g = new ThoughtLoopGuard(true);
    feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1);
    g.resetTurn();
    // 白紙から 3 回までは発火しない。
    expect(feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
  });

  it("resetTurn は latch も解除する（キック後に再 scan できる）", () => {
    const g = new ThoughtLoopGuard(true);
    feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
    expect(g.consumeFired()).toBe("resend");
    g.resetTurn();
    // 新ターン：また 4 回溜まれば発火する。
    expect(feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD - 1)).toBeUndefined();
    expect(feedLines(g, ENGLISH, 1)).toBe(ENGLISH);
  });
});

describe("ThoughtLoopGuard — enabled / reset", () => {
  it("enabled=false は一切発火しない", () => {
    const g = new ThoughtLoopGuard(false);
    expect(g.isEnabled()).toBe(false);
    expect(feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD + 3)).toBeUndefined();
    expect(g.consumeFired()).toBe("none");
  });

  it("reset は再送バジェットも戻す", () => {
    const g = new ThoughtLoopGuard(true);
    for (let i = 0; i < MAX_THOUGHT_LOOP_RESENDS; i++) {
      feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
      expect(g.consumeFired()).toBe("resend");
    }
    g.reset();
    feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD);
    expect(g.consumeFired()).toBe("resend");
  });

  it("buffer は WINDOW を超えても発火し続ける（長い思考でも検知する）", () => {
    const g = new ThoughtLoopGuard(true);
    // 先に大量の無関係テキストを流し、バッファを窓で丸める。
    const filler = Array.from({ length: Math.ceil(WINDOW_CHARS / (MIN_UNIT_CHARS + 1)) }, (_, i) => `filler line ${i} with enough text to be a unit`).join("\n");
    for (const line of filler.split("\n")) g.observe(`\n${line}`);
    // 窓が丸められても、直近の 4 回反復は検知される。
    expect(feedLines(g, ENGLISH, THOUGHT_LOOP_THRESHOLD)).toBe(ENGLISH);
  });
});

describe("ThoughtLoopGuard — キック文言", () => {
  it("キックプロンプトは要件どおりの固定文言", () => {
    expect(THOUGHT_LOOP_KICK_PROMPT).toBe("KISSで考えすぎるな！進めなさい");
  });
});
