/**
 * early-return-system-one.test.ts — 早帰り判定ゲートの System 1 クライアント単体テスト。
 *
 * ルールベース正規表現を全廃し System 1 に一本化した新アーキテクチャを検証する:
 *   - extractChoice: 実レスポンスの 3 形式（answers.action.choice / probabilities / トップレベル）を解析
 *   - askSystemOne:  HTTP クライアント（mock fetch で DONE / QUESTION / INCOMPLETE / 通信エラー / タイムアウト）
 *   - judgeEarlyReturn: 3 分岐 + fail-open + ask_user パススルー
 *   - buildSystemOneState: 送信 state 文字列の組み立て
 *
 * すべて mock fetch を使用 — 実エンドポイントには一切リクエストを送らない。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askSystemOne,
  buildEmptyTurnExhaustedNote,
  buildSystemOneState,
  bumpEarlyReturnSteers,
  bumpEmptyTurnSteers,
  EARLY_RETURN_STEER_PROMPT,
  EMPTY_TURN_CONSECUTIVE_CAP,
  EMPTY_TURN_TOTAL_CAP,
  extractChoice,
  judgeEarlyReturn,
  resetEarlyReturnGate,
  resetEmptyTurnStreak,
  SYSTEM_ONE_CRITERIA,
} from "../src/early-return-guard.js";
import { DEFAULT_EARLY_RETURN_MAX_STEERS, type SystemOneConfig, setSystemOneConfig } from "../src/settings.js";

const TEST_CONFIG: SystemOneConfig = {
  endpoint: "http://127.0.0.1:19999/v1/systemone",
  model: "test-model",
  apiKey: "test-key",
  timeoutMs: 1000,
};

const session = (messages: any[]) => ({ messages });

function mockFetch(response: unknown, status = 200) {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => response,
  })) as unknown as typeof fetch;
}

describe("extractChoice", () => {
  it("answers.action.choice（標準）を抽出する", () => {
    expect(extractChoice({
      answers: { action: { choice: "DONE" } },
    })).toBe("DONE");
  });

  it("answers.action.probabilities から最大確率を選ぶ", () => {
    expect(extractChoice({
      answers: { action: { probabilities: { DONE: 0.7, QUESTION: 0.2, INCOMPLETE: 0.1 } } },
    })).toBe("DONE");
  });

  it("トップレベル choice（旧形式）も抽出する", () => {
    expect(extractChoice({ choice: "QUESTION" })).toBe("QUESTION");
  });

  it("トップレベル probabilities も解析する", () => {
    expect(extractChoice({
      probabilities: { INCOMPLETE: 0.9, DONE: 0.05, QUESTION: 0.05 },
    })).toBe("INCOMPLETE");
  });

  it("任意語彙の choice 文字列をそのまま返す（語彙判定は mapChoiceToVerdict の担当）", () => {
    // 実プロキシが triage 語彙を返しても素通しする
    expect(extractChoice({ answers: { action: { choice: "落とす" } } })).toBe("落とす");
    expect(extractChoice({ choice: "要約" })).toBe("要約");
  });

  it("空 / null / 欠損フィールドは undefined（fail-open）", () => {
    expect(extractChoice(undefined)).toBeUndefined();
    expect(extractChoice(null)).toBeUndefined();
    expect(extractChoice({})).toBeUndefined();
    expect(extractChoice({ answers: {} })).toBeUndefined();
    expect(extractChoice({ answers: { action: {} } })).toBeUndefined();
  });

  it("全確率ゼロは undefined（fail-open）", () => {
    expect(extractChoice({
      probabilities: { DONE: 0, QUESTION: 0, INCOMPLETE: 0 },
    })).toBeUndefined();
  });
});

describe("askSystemOne", () => {
  beforeEach(() => setSystemOneConfig(TEST_CONFIG));
  afterEach(() => setSystemOneConfig(undefined));

  it("fetch を正しい body で呼び、choice を返す", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "INCOMPLETE" } } });
    const answer = await askSystemOne(
      { session: session([{ role: "assistant", content: [{ type: "text", text: "確認します。" }] }]) },
      { fetchImpl },
    );
    expect(answer?.choice).toBe("INCOMPLETE");
    expect(answer?.confidence).toBe(1);
    const call = vi.mocked(fetchImpl).mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe(TEST_CONFIG.endpoint);
    const body = JSON.parse(call[1].body as string);
    expect(body.model).toBe("test-model");
    expect(body.state).toContain("確認します");
    // 認証ヘッダ
    const headers = call[1].headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer test-key`);
  });

  it("apiKey 未設定なら認証ヘッダを送らない", async () => {
    setSystemOneConfig({ ...TEST_CONFIG, apiKey: undefined });
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    await askSystemOne({ session: session([]) }, { fetchImpl });
    const call = vi.mocked(fetchImpl).mock.calls[0] as unknown as [string, RequestInit];
    const headers = call[1].headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("5xx レスポンスで fail-open（undefined）", async () => {
    const fetchImpl = mockFetch({}, 500);
    const answer = await askSystemOne({ session: session([]) }, { fetchImpl });
    expect(answer).toBeUndefined();
  });

  it("fetch が throw（接続拒否）で fail-open", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const answer = await askSystemOne({ session: session([]) }, { fetchImpl });
    expect(answer).toBeUndefined();
  });

  it("タイムアウトで fail-open（undefined、ハングしない）", async () => {
    setSystemOneConfig({ ...TEST_CONFIG, timeoutMs: 100 });
    const fetchImpl = vi.fn(async () => {
      // timeoutMs=100ms より長く待つ
      await new Promise((r) => setTimeout(r, 500));
      return { ok: true, json: async () => ({ answers: { action: { choice: "DONE" } } }) };
    }) as unknown as typeof fetch;
    const start = Date.now();
    const answer = await askSystemOne({ session: session([]) }, { fetchImpl });
    const elapsed = Date.now() - start;
    expect(answer).toBeUndefined();
    // 100ms タイムアウト + 余裕で 400ms 以内に戻る（ハングしていない証明）。
    expect(elapsed).toBeLessThan(400);
  });

  it("設定未定義なら fetch を呼ばず fail-open", async () => {
    setSystemOneConfig(undefined);
    const fetchImpl = mockFetch({ answers: { action: { choice: "INCOMPLETE" } } });
    const answer = await askSystemOne({ session: session([]) }, { fetchImpl });
    expect(answer).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("endpoint が欠けていれば fetch を呼ばず fail-open", async () => {
    setSystemOneConfig({ model: "test" });
    const fetchImpl = mockFetch({});
    const answer = await askSystemOne({ session: session([]) }, { fetchImpl });
    expect(answer).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("judgeEarlyReturn", () => {
  beforeEach(() => setSystemOneConfig(TEST_CONFIG));
  afterEach(() => setSystemOneConfig(undefined));

  it("System 1 DONE → pass", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one");
  });

  it("System 1 QUESTION → question", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "QUESTION" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("question");
    expect(j.reason).toBe("system-one");
  });

  it("System 1 INCOMPLETE → early-return", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "INCOMPLETE" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("system-one");
  });

  it("ask_user 待機中 → question（System 1 を呼ばない）", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, true, { fetchImpl });
    expect(j.verdict).toBe("question");
    expect(j.reason).toBe("ask-user-pending");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("空メッセージでターン終了 → System 1 を呼ばずに early-return", async () => {
    // ツール実行後に本文を一切出さずに終わったケース。System 1 に渡す状態には
    // 「空で終わった」事実が現れにくく、DONE と誤判定して親へ完了通知が通っていた
    // 実測のすり抜けを、System 1 を呼ぶ前の決定論的プリチェックで塞ぐ。
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "user", content: "task" },
        { role: "assistant", content: [{ type: "text", text: "" }] },
      ]),
    }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("empty-final-turn");
    expect(j.detail).toContain("空メッセージ");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("本文が空白文字のみの assistant も空ターン扱い（trim で吸収）", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "assistant", content: [{ type: "text", text: "   \n  " }] },
      ]),
    }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("empty-final-turn");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("toolCall を含む assistant は空ターン扱いにならない（作業継続中を誤検知しない）", async () => {
    // ツール実行中の正常なターン終了は System 1 に判定させる（DONE なら pass）。
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
      ]),
    }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one");
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("トップレベル toolCalls を持つ assistant も空ターン扱いにならない", async () => {
    // pi-ai の AssistantMessage はトップレベル toolCalls プロパティで運ばれることがある。
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "bash", arguments: {} }] },
      ]),
    }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("直近が空 assistant でも、その前が toolCall 付きなら空ターンではない（直近を優先）", async () => {
    // 直近 assistant が空かどうかだけで判定する。前のターンは無関係。
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
        { role: "toolResult", toolName: "bash", content: "ok" },
        { role: "assistant", content: [{ type: "text", text: "" }] },
      ]),
    }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("empty-final-turn");
  });

  it("startIndex 以降のみを見る — 直前ターンの古い空 assistant は拾わない（ターン境界）", async () => {
    // resume が新たな assistant をコミットせず completed になった場合、直前ターンの
    // 空 assistant を拾って誤 early-return しない。startIndex = 現ターン開始位置以降に
    // 直近 assistant が無ければ空ターンではない（System 1 に判定を委ねる）。
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "assistant", content: [{ type: "text", text: "" }] }, // 直前ターンの古い空
        { role: "user", content: "continue" }, // steer
        // 現ターンは assistant をコミットしていない
      ]),
      startIndex: 2, // 「continue」以降が現ターン
    }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one");
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("startIndex 以降に空 assistant があれば空ターン扱い（境界内の新たな空ターンは拾う）", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "user", content: "continue" },
        { role: "assistant", content: [{ type: "text", text: "" }] }, // 現ターンの空
      ]),
      startIndex: 1,
    }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("empty-final-turn");
  });

  it("System 1 障害 → fail-open（pass）", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("refused");
    }) as unknown as typeof fetch;
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one-unavailable");
  });

  it("未知の選択肢 → fail-open（pass）— 誤判定の温床を防ぐ", async () => {
    // 本来の意味と無関係な語彙（コンテキスト triage 用）が返っても pass。
    const fetchImpl = mockFetch({ answers: { action: { choice: "落とす" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one-unavailable");
  });

  it("レビュー成果物（Request changes）→ DONE なら pass（未完遂と誤判定しない）", async () => {
    // System 1 がレビュー報告を DONE と判定した場合、ゲートは pass で親へ通知する。
    const fetchImpl = mockFetch({ answers: { action: { choice: "DONE" } } });
    const j = await judgeEarlyReturn({
      session: session([
        { role: "assistant", content: [{ type: "text", text: "レビュー完了。Request changes: 3件の指摘を報告します。" }] },
      ]),
    }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one");
  });

  it("日本語表記 完了 / 質問 / 未完遂 も判定する", async () => {
    for (const [label, expected] of [["完了", "pass"], ["質問", "question"], ["未完遂", "early-return"]] as const) {
      const fetchImpl = mockFetch({ answers: { action: { choice: label } } });
      const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
      expect(j.verdict).toBe(expected);
    }
  });

  it("大文字小文字の choice も吸収する", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "incomplete" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
  });

  it("probabilities の勝者確率を確信度として使い、0.5 以上なら判定を生かす", async () => {
    const fetchImpl = mockFetch({ answers: { action: { probabilities: { INCOMPLETE: 0.8, DONE: 0.15, QUESTION: 0.05 } } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("system-one");
    expect(j.detail).toContain("0.80");
  });

  it("低確信度（勝者確率 < 0.5）→ fail-open（pass, system-one-low-confidence）", async () => {
    // 接戦: INCOMPLETE が僅差で勝っても無理に early-return にしない。
    const fetchImpl = mockFetch({ answers: { action: { probabilities: { INCOMPLETE: 0.34, DONE: 0.33, QUESTION: 0.33 } } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one-low-confidence");
    expect(fetchImpl).toHaveBeenCalled();
  });

  it("確信度ちょうど 0.5 は fail-open しない（境界値を含めて判定を生かす）", async () => {
    const fetchImpl = mockFetch({ answers: { action: { probabilities: { DONE: 0.5, QUESTION: 0.3, INCOMPLETE: 0.2 } } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one");
  });

  it("明示的な choice は確信度 1.0 扱いで fail-open しない（probabilities 無し）", async () => {
    const fetchImpl = mockFetch({ answers: { action: { choice: "INCOMPLETE" } } });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("early-return");
    expect(j.reason).toBe("system-one");
  });

  it("choice と probabilities が併存する場合は probabilities を優先し、接戦なら fail-open", async () => {
    // dennou-systemone は choice と probabilities を両方返す。choice があるからと
    // いって確信度 1.0 にせず、確率分布（0.34 = 接戦）を確信度として fail-open する。
    const fetchImpl = mockFetch({
      answers: { action: { choice: "INCOMPLETE", probabilities: { INCOMPLETE: 0.34, DONE: 0.33, QUESTION: 0.33 } } },
    });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one-low-confidence");
  });

  it("choice と probabilities が併存し勝者確率が高い場合は判定を生かす", async () => {
    const fetchImpl = mockFetch({
      answers: { action: { choice: "DONE", probabilities: { DONE: 0.8, QUESTION: 0.15, INCOMPLETE: 0.05 } } },
    });
    const j = await judgeEarlyReturn({ session: session([]) }, false, { fetchImpl });
    expect(j.verdict).toBe("pass");
    expect(j.reason).toBe("system-one");
    expect(j.detail).toContain("0.80");
  });
});

describe("buildSystemOneState", () => {
  it("指示・ツール結果・最終発話・未完了 ToDo をすべて含む", () => {
    const state = buildSystemOneState({
      instruction: "リファクタリングを実行して",
      session: session([
        { role: "user", content: "リファクタリングを実行して" },
        { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: {} }] },
        { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "3 passed, 0 failed" }] },
        { role: "assistant", content: [{ type: "text", text: "リファクタリング完了しました。" }] },
      ]),
      todos: [{ content: "ドキュメント更新" }],
    });
    expect(state).toContain("リファクタリングを実行して");
    expect(state).toContain("3 passed, 0 failed");
    expect(state).toContain("リファクタリング完了しました");
    expect(state).toContain("ドキュメント更新");
  });

  it("最終メッセージにレビュー・監査成果物の注釈を含める（Request changes を未完遂と誤判定させない）", () => {
    const state = buildSystemOneState({
      session: session([
        { role: "assistant", content: [{ type: "text", text: "指摘一覧を報告します（Request changes）。" }] },
      ]),
    });
    expect(state).toContain("コードレビュー");
    expect(state).toContain("Request changes");
  });

  it("空セッションでも壊れない", () => {
    const state = buildSystemOneState({ session: session([]) });
    expect(typeof state).toBe("string");
  });

  it("最終メッセージが空の場合は空マーカーを明示する（System 1 側の判断材料）", () => {
    const state = buildSystemOneState({
      session: session([
        { role: "assistant", content: [{ type: "text", text: "" }] },
      ]),
    });
    expect(state).toContain("(空 — 本文を一切出さずにターンが終了しました)");
  });

  it("toolCall のみの最終メッセージには空マーカーを入れない（作業継続中）", () => {
    const state = buildSystemOneState({
      session: session([
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }] },
      ]),
    });
    expect(state).not.toContain("(空");
  });

  it("startIndex より前のエラー toolResult は state に含まれない（ターン境界）", () => {
    // resume 直後、前ターンのエラー toolResult が System 1 の判断材料に残ると
    // 誤って INCOMPLETE 側へ倒れる。境界を共有して前ターンを持ち込まない。
    const state = buildSystemOneState({
      session: session([
        { role: "toolResult", toolName: "bash", isError: true, content: "前ターンの失敗ログ" },
        { role: "user", content: "続きを進めてください" },
        { role: "toolResult", toolName: "read", content: "現ターンの読み取り結果" },
      ]),
      startIndex: 1,
    });
    expect(state).not.toContain("前ターンの失敗ログ");
    expect(state).toContain("現ターンの読み取り結果");
  });

  it("startIndex 以降の toolResult は state に含まれる（境界内は見る）", () => {
    const state = buildSystemOneState({
      session: session([
        { role: "user", content: "続きを進めてください" },
        { role: "toolResult", toolName: "bash", isError: true, content: "現ターンの失敗ログ" },
      ]),
      startIndex: 1,
    });
    expect(state).toContain("現ターンの失敗ログ");
    expect(state).toContain("(error)");
  });

  it("エージェント種別とUI概要を文脈に含める", () => {
    const state = buildSystemOneState({
      agentType: "executor",
      taskDescription: "prune ロジック改修",
      session: session([]),
    });
    expect(state).toContain("エージェント種別: executor");
    expect(state).toContain("prune ロジック改修");
  });

  it("作業途中宣言の文脈で state に指示・種別・最終メッセージが揃う", () => {
    // 実際にすり抜けたケースと同じ文脈: executor が「書き直します」と宣言して
    // そのまま終わった直後の state。System 1 が文脈から INCOMPLETE を出せるよう、
    // 種別・指示・最終メッセージが全て揃っていることを担保する。
    const state = buildSystemOneState({
      instruction:
        "テストの prune ロジックの設計ミスを修正し、bun run test が通ることを確認して報告してください",
      agentType: "executor",
      taskDescription: "prune ロジック修正",
      session: session([
        { role: "user", content: "テストの prune ロジックの設計ミスを修正してください" },
        { role: "toolResult", toolName: "read", content: [{ type: "text", text: "src/prune.ts の内容" }] },
        { role: "assistant", content: [{ type: "text", text: "テストの prune ロジックに根本的な設計ミスがありました。書き直します。" }] },
      ]),
    });
    expect(state).toContain("エージェント種別: executor");
    expect(state).toContain("テストの prune ロジックの設計ミスを修正し");
    expect(state).toContain("書き直します");
  });
});

describe("EARLY_RETURN_STEER_PROMPT", () => {
  it("文面が仕様通りであることを固定する", () => {
    expect(EARLY_RETURN_STEER_PROMPT).toBe(
      "出来ましたか？まだ完成されないタスクあれば進めてください。完了した場合は詳細な報告をお願いします。",
    );
  });
});

describe("DEFAULT_EARLY_RETURN_MAX_STEERS", () => {
  it("既定上限は 6 である", () => {
    expect(DEFAULT_EARLY_RETURN_MAX_STEERS).toBe(6);
  });
});

describe("空ターンバケツ（System 1 の INCOMPLETE とは別勘定）", () => {
  const emptyRecord = () => ({}) as Record<string, number | boolean | undefined>;

  it("連続は 6 回まで自動 Steer し、7 回目で打ち切る", () => {
    const record = emptyRecord();
    for (let i = 1; i <= EMPTY_TURN_CONSECUTIVE_CAP; i++) {
      const budget = bumpEmptyTurnSteers(record as any);
      expect(budget.allowed).toBe(true);
      expect(budget.count).toBe(i);
      expect(budget.streak).toBe(i);
    }
    const over = bumpEmptyTurnSteers(record as any);
    expect(over.allowed).toBe(false);
    expect(over.streak).toBe(EMPTY_TURN_CONSECUTIVE_CAP + 1);
  });

  it("空ターンでないターンが挟まれば連続が途切れ、再び 6 回使える", () => {
    const record = emptyRecord();
    for (let i = 0; i < EMPTY_TURN_CONSECUTIVE_CAP; i++) bumpEmptyTurnSteers(record as any);
    expect(bumpEmptyTurnSteers(record as any).allowed).toBe(false);

    // 本文ありのターンが確定 → 連続が切れる（通算は保持）。
    resetEmptyTurnStreak(record as any);
    expect(record.emptyTurnSteers).toBe(EMPTY_TURN_CONSECUTIVE_CAP + 1);

    const again = bumpEmptyTurnSteers(record as any);
    expect(again.allowed).toBe(true);
    expect(again.streak).toBe(1);
    expect(again.count).toBe(EMPTY_TURN_CONSECUTIVE_CAP + 2);
  });

  it("連続が途切れても通算 24 回を超えたら打ち切る", () => {
    const record = emptyRecord();
    // 5 回ずつ空ターンを出し、間に必ず 1 回本文ありのターンを挟む。
    // 連続上限（6）には届かないが、通算上限（24）が効くことを見る。
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 5; i++) bumpEmptyTurnSteers(record as any);
      resetEmptyTurnStreak(record as any);
    }
    // 5 ラウンド = 通算 25 回（25 回目までは allowed=true）。26 回目で allowed=false。
    expect(record.emptyTurnSteers).toBe(25);
    expect(bumpEmptyTurnSteers(record as any).allowed).toBe(false);
  });

  it("空ターンは System 1 の earlyReturnSteers（6 回予算）を消費しない", () => {
    const record = emptyRecord();
    for (let i = 0; i < 3; i++) bumpEmptyTurnSteers(record as any);
    expect(record.earlyReturnSteers).toBeUndefined();

    // 逆に System 1 側を進めても空ターンのバケツは動かない。
    bumpEarlyReturnSteers(record as any);
    expect(record.emptyTurnSteers).toBe(3);
    expect(record.earlyReturnSteers).toBe(1);
  });

  it("resetEarlyReturnGate は両方のバケツを 0 に戻す", () => {
    const record = emptyRecord();
    bumpEmptyTurnSteers(record as any);
    bumpEarlyReturnSteers(record as any);
    record.emptyTurnExhaustedNoted = true;
    record.earlyReturnExhaustedNoted = true;

    resetEarlyReturnGate(record as any);

    expect(record.emptyTurnSteers).toBe(0);
    expect(record.emptyTurnStreak).toBe(0);
    expect(record.earlyReturnSteers).toBe(0);
    expect(record.emptyTurnExhaustedNoted).toBe(false);
    expect(record.earlyReturnExhaustedNoted).toBe(false);
  });

  it("上限到達の注記に通算と連続の両方が載る", () => {
    const note = buildEmptyTurnExhaustedNote(7, 7, "本文を一切出さずにターンが終了しました");
    expect(note).toContain("早帰り検知（上限到達）");
    expect(note).toContain("通算 7 回");
    expect(note).toContain("連続 7 回");
    expect(note).toContain("本文を一切出さずにターンが終了しました");
  });

  it("定数は仕様どおり（連続 6 / 通算 24）", () => {
    expect(EMPTY_TURN_CONSECUTIVE_CAP).toBe(6);
    expect(EMPTY_TURN_TOTAL_CAP).toBe(24);
  });
});

describe("SYSTEM_ONE_CRITERIA — 中断指示・ブロッカー申告は未完遂にしない", () => {
  it("DONE の基準に、中断指示への従順な停止と引き継ぎ宣言を明記している", () => {
    // 実測の誤判定: 「指示で止めました／最終ビルドはそっちで」という正直な
    // 報告が INCOMPLETE と判定され、2 回連続で突っ返された。
    expect(SYSTEM_ONE_CRITERIA.DONE).toContain("中断");
    expect(SYSTEM_ONE_CRITERIA.DONE).toContain("引き継ぎ");
    expect(SYSTEM_ONE_CRITERIA.DONE).toContain("ブロッカー");
  });

  it("INCOMPLETE の基準から、それらを除外する旨を明記している", () => {
    expect(SYSTEM_ONE_CRITERIA.INCOMPLETE).toContain("中断指示");
    expect(SYSTEM_ONE_CRITERIA.INCOMPLETE).toContain("引き継ぎ");
  });
});
