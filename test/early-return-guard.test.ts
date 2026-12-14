/**
 * early-return-guard.test.ts — サブエージェントの「システムワン早帰り判定ゲート」（System 1 一本化）。
 *
 * 仕様図の4ケースを実証する:
 *   (1) System 1 が DONE → そのまま通知が届く（Pass）
 *   (2) System 1 が INCOMPLETE → 自動 Steer が発火して通知が保留される（EarlyReturn）
 *   (3) System 1 が QUESTION → 自動 Steer は発火せず通知が届く（Question）
 *   (4) 上限回数（既定 6 回）で親通知にフォールスルーする（早帰り検知（上限到達））
 *
 * さらに aborted / stopped は判定せず即停止すること、OFF 設定でゲートが効かないこと、
 * System 1 障害時に fail-open（通知が届く）することを検証する。
 *
 * REAL 拡張（src/index.ts）を通す wiring テスト。runAgent / resumeAgent のみモックし、
 * 判定は globalThis.fetch をスタブして System 1 の応答を制御する（実エンドポイントには
 * 一切リクエストを送らない）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn(), steerAgent: vi.fn() };
});

vi.mock("../src/output-file.js", async () => {
  const actual = await vi.importActual<typeof import("../src/output-file.js")>("../src/output-file.js");
  return {
    ...actual,
    createOutputFilePath: vi.fn(() => "/tmp/fake-subagent.output"),
    writeInitialEntry: vi.fn(),
    ensureOutputFile: vi.fn(),
    streamToOutputFile: vi.fn(() => vi.fn()),
  };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { EARLY_RETURN_STEER_PROMPT } from "../src/early-return-guard.js";
import subagentsExtension from "../src/index.js";
import { setEarlyReturnDetectionEnabled, setEarlyReturnMaxSteers, setSystemOneConfig } from "../src/settings.js";
import { makePi } from "./helpers/boot-extension.js";

/**
 * テスト用の System 1 接続設定（subagents.json に書き込む）。
 *
 * FIX 3 で `applySettings` が `setSystemOneConfig` を無条件に呼ぶようになったため、
 * `subagentsExtension(pi)` 初期化時の `applyAndEmitLoaded` がディスクから設定を
 * 再ロードした時点で `setSystemOneConfig(undefined)` が走り、`beforeEach` で
 * メモリ注入した config がクリアされてしまう。ディスク側にも同じ設定を置き、
 * 再ロード後も生き残るようにする。endpoint は実ネットワークに届かない 19999。
 */
const SYSTEM_ONE_FILE_CONFIG = {
  endpoint: "http://127.0.0.1:19999/v1/systemone",
  model: "test-model",
  timeoutMs: 1000,
};

// NUDGE_HOLD_MS（200ms）より十分長い固定待機。通知の「不在」はポーリングで
// 証明できないため，ホールド時間を上回る単発スリープで見る。
const LONGER_THAN_NUDGE_HOLD_MS = 600;

/** System 1 判定を制御するためのスタブ fetch が返す choice。テストごとに上書きする。 */
let systemOneChoice: string | undefined;
/** スタブ fetch が throw する（= System 1 障害を再現する）か。 */
let systemOneThrows = false;

function installSystemOneStub() {
  vi.stubGlobal("fetch", vi.fn(async () => {
    if (systemOneThrows) throw new Error("ECONNREFUSED");
    if (systemOneChoice === undefined) return { ok: true, status: 200, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => ({ answers: { action: { choice: systemOneChoice } } }),
    };
  }));
}

function makeCtx(cwd: string) {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd,
    model: undefined,
    modelRegistry: {
      find: vi.fn((p: string, m: string) => ({ provider: p, id: m, name: m })),
      getAvailable: vi.fn(() => [{ provider: "anthropic", id: "claude-haiku-4-5", name: "claude-haiku-4-5" }]),
      getAll: vi.fn(() => [{ provider: "anthropic", id: "claude-haiku-4-5", name: "claude-haiku-4-5" }]),
    },
    sessionManager: { getSessionId: vi.fn(() => "session-1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

const textOf = (r: any): string => r.content[0].text;
const agentIdOf = (r: any): string => /Agent ID: (\S+)/.exec(textOf(r))![1];
const flush = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

function notificationsFor(pi: any, id: string) {
  return vi
    .mocked(pi.sendMessage)
    .mock.calls.filter(
      (c: any[]) => c[0]?.customType === "subagent-notification" && JSON.stringify(c[0]).includes(id),
    );
}

describe("システムワン早帰り判定ゲート（System 1 一本化）", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;
  let previousEarlyReturnDisabled: string | undefined;
  let session: any;
  let ctx: any;
  let realFetch: typeof globalThis.fetch | undefined;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-early-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-early-agent-"));
    previousCwd = process.cwd();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    // テスト実行全体は SUBAGENTS_EARLY_RETURN_DISABLED=1（package.json の test スクリプト）
    // でゲートを一律 OFF にしている。このファイルは早帰り挙動自体を試すため，ここで
    // 環境変数を一時的に外してから `setEarlyReturnDetectionEnabled(true)` で明示的に立て直す。
    // afterEach で元に戻す（他ファイルへリークさせない）。
    previousEarlyReturnDisabled = process.env.SUBAGENTS_EARLY_RETURN_DISABLED;
    delete process.env.SUBAGENTS_EARLY_RETURN_DISABLED;
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false, systemOne: SYSTEM_ONE_FILE_CONFIG }));
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    process.chdir(cwd);

    // ゲートが参照する System 1 設定を注入（実サブネットワーク 1111 には触らない）。
    setSystemOneConfig({
      endpoint: "http://127.0.0.1:19999/v1/systemone",
      model: "test-model",
      timeoutMs: 1000,
    });
    installSystemOneStub();
    systemOneChoice = "DONE";
    systemOneThrows = false;
    // ゲートを明示的に ON に戻す（env を外したことに加え，前テストが OFF に倒した場合も
    // ここで吸収する。in-memory state はモジュールロード時に既定 true だが，同一プロセスで
    // 他テストが触った場合に偏るため明示する）。
    setEarlyReturnDetectionEnabled(true);

    ctx = makeCtx(cwd);
    session = {
      messages: [],
      subscribe: vi.fn(() => vi.fn()),
      steer: vi.fn(async () => {}),
      dispose: vi.fn(),
    };
  });

  afterEach(() => {
    process.chdir(previousCwd);
    if (previousAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome == null) delete process.env.HOME;
    else process.env.HOME = previousHome;
    // ゲート OFF の環境変数を元に戻す（テストスイート全体の既定に合わせる）。
    if (previousEarlyReturnDisabled == null) delete process.env.SUBAGENTS_EARLY_RETURN_DISABLED;
    else process.env.SUBAGENTS_EARLY_RETURN_DISABLED = previousEarlyReturnDisabled;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    // settings.ts はモジュールレベルの in-memory state を持つ。OFF 等を立てたテストが
    // 後続テストに漏れないよう，ここで既定値に戻す（.pi/subagents.json に明示が無い
    // 場合，applySettings は上書きしないため，リークをここで断ち切る）。
    setEarlyReturnDetectionEnabled(true);
    setEarlyReturnMaxSteers(6);
    setSystemOneConfig(undefined);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    void realFetch;
  });

  /** 背景 spawn → settle まで進め，individual nudge 経路に乗せて id を返す。 */
  async function spawnSettled(
    tools: Map<string, any>,
    finalMessages: any[],
    settledText = "result text",
  ): Promise<string> {
    session.messages = finalMessages;
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
      await Promise.resolve();
      options.onSessionCreated?.(session);
      return { responseText: settledText, session, aborted: false, steered: false };
    });
    const res = await tools.get("Agent").execute(
      "spawn-call",
      { prompt: "task", description: "early-return test", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    const id = agentIdOf(res);
    // batch debounce（100ms）を過ぎて individual nudge 経路に乗せる。
    await new Promise((r) => setTimeout(r, 150));
    await flush();
    return id;
  }

  it("(1) System 1 が DONE → そのまま通知が届く（Pass）", async () => {
    systemOneChoice = "DONE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "すべてのタスクを完了しました。" }] },
    ]);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(1);
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("(2) System 1 が INCOMPLETE → 自動 Steer が発火し，通知が保留される（EarlyReturn）", async () => {
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    // resumeAgent は次のターンも INCOMPLETE で終わらせる（ゲートが毎回蹴り返す）。
    vi.mocked(resumeAgent).mockImplementation(async (s: any, _p: string) => {
      s.messages = [
        ...s.messages,
        { role: "user", content: "continue" },
        { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
      ];
      return { text: "確認します。" };
    });

    const id = await spawnSettled(tools, [
      { role: "user", content: "fix the type error" },
      { role: "assistant", content: [{ type: "text", text: "エラーを確認します。" }] },
    ]);

    for (let i = 0; i < 20 && vi.mocked(resumeAgent).mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await flush();
    }
    expect(vi.mocked(resumeAgent)).toHaveBeenCalled();
    expect(notificationsFor(pi, id)).toHaveLength(0);

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("(3) System 1 が QUESTION → 自動 Steer せず通知が届く（Question）", async () => {
    systemOneChoice = "QUESTION";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "A と B のどちらにしますか？" }] },
    ]);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();
    const notifs = notificationsFor(pi, id);
    expect(notifs).toHaveLength(1);
    expect(JSON.stringify(notifs[0])).not.toContain("早帰り検知");

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("(4) 上限回数（既定 6 回）で親通知にフォールスルーする", async () => {
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    // resume のたびに INCOMPLETE を返し続ける → ゲートは毎回 EarlyReturn を返す。
    vi.mocked(resumeAgent).mockImplementation(async (s: any) => {
      s.messages = [
        ...s.messages,
        { role: "user", content: "continue" },
        { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
      ];
      return { text: "確認します。" };
    });

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
    ]);

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
      await flush();
      if (notificationsFor(pi, id).some((n: any) => JSON.stringify(n).includes("早帰り検知（上限到達）"))) break;
    }
    // 上限分（6 回）だけ自動 Steer が走っている（+1 は飛行中の nudge の許容超過）。
    expect(vi.mocked(resumeAgent).mock.calls.length).toBeLessThanOrEqual(7);
    expect(vi.mocked(resumeAgent).mock.calls.length).toBeGreaterThanOrEqual(6);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    const notifs = notificationsFor(pi, id);
    expect(notifs).toHaveLength(1);
    expect(JSON.stringify(notifs[0])).toContain("早帰り検知（上限到達）");

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("System 1 障害時は fail-open で通知が届く（ハングしない）", async () => {
    systemOneThrows = true;
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
    ]);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(1);
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("未知の選択肢（無関係な語彙）は fail-open で通知が届く", async () => {
    // コンテキスト triage 用の「落とす」は早帰りの意味ではない → pass 扱い。
    systemOneChoice = "落とす";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
    ]);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(1);
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("ユーザー明示停止（aborted / stopped）は System 1 に判定させず即通知する", async () => {
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    session.messages = [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
    ];
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
      await Promise.resolve();
      options.onSessionCreated?.(session);
      return { responseText: "partial", session, aborted: true, steered: false };
    });
    const res = await tools.get("Agent").execute(
      "spawn-call",
      { prompt: "task", description: "d", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    const id = /Agent ID: (\S+)/.exec(res.content[0].text)![1];
    await new Promise((r) => setTimeout(r, 150));
    await flush();

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    // aborted はゲートを通さない → INCOMPLETE でも通知が届く。
    expect(notificationsFor(pi, id)).toHaveLength(1);
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("earlyReturnDetectionEnabled: false でゲートが効かない（System 1 を呼ばない）", async () => {
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({
      schedulingEnabled: false,
      earlyReturnDetectionEnabled: false,
      systemOne: SYSTEM_ONE_FILE_CONFIG,
    }));
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
    ]);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(1);
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("グループ通知経路でも System 1 INCOMPLETE の子が保留されて自動 Steer される", async () => {
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
      await Promise.resolve();
      session.messages = [
        { role: "user", content: "task" },
        { role: "assistant", content: [{ type: "text", text: "確認します。" }] },
      ];
      options.onSessionCreated?.(session);
      return { responseText: "確認します。", session, aborted: false, steered: false };
    });
    vi.mocked(resumeAgent).mockResolvedValue({ text: "進めます。" });

    const spawn = (desc: string) => tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "task", description: desc, subagent_type: "general-purpose", run_in_background: true, join_mode: "smart" },
      undefined,
      undefined,
      ctx,
    );
    const [r1, r2] = await Promise.all([spawn("group-a"), spawn("group-b")]);
    const id1 = /Agent ID: (\S+)/.exec(r1.content[0].text)![1];
    const id2 = /Agent ID: (\S+)/.exec(r2.content[0].text)![1];

    await new Promise((r) => setTimeout(r, 150));
    await flush();
    for (let i = 0; i < 20 && vi.mocked(resumeAgent).mock.calls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await flush();
    }

    expect(vi.mocked(resumeAgent).mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(notificationsFor(pi, id1)).toHaveLength(0);
    expect(notificationsFor(pi, id2)).toHaveLength(0);

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("executor の作業途中宣言（『書き直します』）を文脈付き state で System 1 が INCOMPLETE とすれば early-return", async () => {
    // すり抜けた実ケースの再現: executor が prune ロジックの設計ミス修正を
    // 受けて「根本的な設計ミスがありました…書き直します」と宣言しただけで
    // 終わった場面。ゲートが送る state に文脈（種別・指示・最終メッセージ）が
    // 揃っており、System 1 の INCOMPLETE 応答から early-return（自動 Steer）
    // が出ることを担保する。
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const capturedStates: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      capturedStates.push(body.state);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: { action: { choice: systemOneChoice } } }),
      };
    }));

    const PRUNE_TASK = "テストの prune ロジックの設計ミスを修正し、bun run test が通ることを確認して報告してください";
    session.messages = [
      { role: "user", content: PRUNE_TASK },
      { role: "toolResult", toolName: "read", content: [{ type: "text", text: "src/prune.ts の内容" }] },
      { role: "assistant", content: [{ type: "text", text: "テストの prune ロジックに根本的な設計ミスがありました。書き直します。" }] },
    ];
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
      await Promise.resolve();
      options.onSessionCreated?.(session);
      return { responseText: "書き直します。", session, aborted: false, steered: false };
    });
    vi.mocked(resumeAgent).mockImplementation(async (s: any) => {
      s.messages = [
        ...s.messages,
        { role: "user", content: "continue" },
        { role: "assistant", content: [{ type: "text", text: "prune ロジックを書き直してテストを通しました。" }] },
      ];
      return { text: "prune ロジックを書き直してテストを通しました。" };
    });

    const res = await tools.get("Agent").execute(
      "spawn-call",
      { prompt: PRUNE_TASK, description: "prune ロジック修正", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    const id = agentIdOf(res);
    await new Promise((r) => setTimeout(r, 150));
    await flush();

    for (let i = 0; i < 20 && vi.mocked(resumeAgent).mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await flush();
    }
    expect(vi.mocked(resumeAgent)).toHaveBeenCalled();
    // 保留中は親通知が出ない。
    expect(notificationsFor(pi, id)).toHaveLength(0);
    // System 1 に送った state に文脈が入っている（種別 + 親プロンプト + 最終メッセージ）。
    expect(capturedStates.length).toBeGreaterThan(0);
    expect(capturedStates[0]).toContain("エージェント種別");
    expect(capturedStates[0]).toContain(PRUNE_TASK);
    expect(capturedStates[0]).toContain("書き直します");

    // 自動 Steer 後の 2 回目判定でも、親の完全プロンプトが state に残っていること。
    // resume が Steer 定型文で record.prompt を上書きすると、2 回目の state から
    // PRUNE_TASK が消え（代わりに定型文が載り）、System 1 が判断根拠を失う。
    for (let i = 0; i < 20 && capturedStates.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await flush();
    }
    expect(capturedStates.length).toBeGreaterThan(1);
    expect(capturedStates[1]).toContain(PRUNE_TASK);
    expect(capturedStates[1]).not.toContain(EARLY_RETURN_STEER_PROMPT);

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("empty-final-turn は System 1 を呼ばず early-return となり、上限（既定 6 回）到達で親通知へフォールスルーする", async () => {
    // 実測のすり抜けの再現: ツール実行後に本文を一切出さずにターンが終わり、
    // System 1 に「空で終わった」事実が伝わらず DONE と誤判定されて親へ完了通知が通っていた。
    // 決定論的プリチェックで empty-final-turn を拾い、さらに上限到達で親通知へ
    // フォールスルーすることを wiring で押さえる（resume も毎回空ターンで終わらせる）。
    systemOneChoice = "DONE"; // もし判定に行けば System 1 は DONE を返すはず（呼ばれない）。
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    let systemOneCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      systemOneCalls++;
      return { ok: true, status: 200, json: async () => ({ answers: { action: { choice: systemOneChoice } } }) };
    }));
    vi.mocked(resumeAgent).mockImplementation(async (s: any) => {
      // resume 後も空 assistant のまま終わる → 毎回 empty-final-turn が発火。
      s.messages = [
        ...s.messages,
        { role: "user", content: "continue" },
        { role: "assistant", content: [{ type: "text", text: "" }] },
      ];
      return { text: "" };
    });

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "" }] },
    ]);

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
      await flush();
      if (notificationsFor(pi, id).some((n: any) => JSON.stringify(n).includes("早帰り検知（上限到達）"))) break;
    }
    // 上限分（6 回）だけ自動 Steer が走っている（+1 は飛行中の nudge の許容超過）。
    expect(vi.mocked(resumeAgent).mock.calls.length).toBeLessThanOrEqual(7);
    expect(vi.mocked(resumeAgent).mock.calls.length).toBeGreaterThanOrEqual(6);
    // 空ターンは決定論的に拾われるので System 1 は一度も呼ばれない。
    expect(systemOneCalls).toBe(0);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    const notifs = notificationsFor(pi, id);
    expect(notifs).toHaveLength(1);
    expect(JSON.stringify(notifs[0])).toContain("早帰り検知（上限到達）");

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("空ターンの連続は System 1 の INCOMPLETE ターン（本文あり）で途切れる", async () => {
    // バケツの「連続」は「空ターンでないターンが確定したら切れる」のが仕様。
    // System 1 が INCOMPLETE を返すターンは本文あり（または toolCall あり）なので
    // 空ターンではない — verdict が early-return でも連続を切らなければ、
    // 実際には連続していないのに早く打ち切られてしまう。
    //
    // 観測は「打ち切りまでの自動 Steer 回数」で行う（record.result は resume の度に
    // 上書きされるため、途中の進行注記は残らない）。
    //   空×3 → 本文あり INCOMPLETE → 空×N で打ち切り
    //   連続が切れていないと: streak が 3 のままなので、空は 3 回で打ち切り → 計 7 回
    //   連続が切れていれば:   streak 0 からなので、空は 6 回で打ち切り → 計 10 回
    //
    // 注: 連続を切るのは `resetEmptyTurnStreak` と、resume 後の `restoreCounters`
    // （空ターン以外では `emptyTurnStreak` を復元しない＝resetEarlyReturnGate の 0 が残る）
    // の二経路がある。どちらが効いても観測結果は同じなので、ここでは振る舞いだけを固定する。
    systemOneChoice = "INCOMPLETE";
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    let resumeCalls = 0;
    vi.mocked(resumeAgent).mockImplementation(async (s: any) => {
      resumeCalls++;
      // 4 回目（0 始まりで index 3）だけ本文ありの INCOMPLETE ターンにする。
      const text = resumeCalls === 4 ? "残りの作業を進めます。" : "";
      s.messages = [
        ...s.messages,
        { role: "user", content: "continue" },
        { role: "assistant", content: [{ type: "text", text }] },
      ];
      return { text };
    });

    const id = await spawnSettled(tools, [
      { role: "user", content: "task" },
      { role: "assistant", content: [{ type: "text", text: "" }] },
    ]);

    // 打ち切り（親通知）までの自動 Steer を数える。
    const deadline = Date.now() + 20000;
    while (resumeCalls < 12 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      await flush();
      if (notificationsFor(pi, id).some((n: any) => JSON.stringify(n).includes("早帰り検知（上限到達）"))) break;
    }

    // 空 3 回（1-3）＋ INCOMPLETE 1 回（4）＋ 空 6 回（5-10）= 10 回。
    // 連続が切られていないと 7 回で打ち切られる（差が 3 回）。
    expect(resumeCalls).toBeGreaterThanOrEqual(9);
    expect(resumeCalls).toBeLessThanOrEqual(11);

    const res = await tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, ctx);
    expect(textOf(res)).toContain("早帰り検知（上限到達）");
    expect(textOf(res)).toContain("連続 7 回");

    await lifecycle.get("session_shutdown")?.({}, ctx);
  }, 20000);

  it("status === \"error\" のレコードはゲートを通らない（即座に return false）", async () => {
    // 実行自体が失敗した（API エラー・終端エラー）ランを System 1 が「未完遂」と見誤って
    // 自動 Steer すると、失敗したランを際限なく焼き直すだけになる。よってエラーは判定に
    // かけず、即座にエラー通知へフォールスルーさせる。
    systemOneChoice = "INCOMPLETE"; // もし判定に行けば、System 1 は未完遂と返すはず。
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    // runAgent を reject させる → manager が record.status = "error" を立てる。
    vi.mocked(runAgent).mockImplementation(async () => {
      throw new Error("provider exploded");
    });

    const res = await tools.get("Agent").execute(
      "spawn-call",
      { prompt: "task", description: "d", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    const id = agentIdOf(res);
    await new Promise((r) => setTimeout(r, 150));
    await flush();

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    // error はゲートを通さない → INCOMPLETE でも通知が届く（fail-fast で親へエラー通知）。
    expect(notificationsFor(pi, id)).toHaveLength(1);
    // System 1 による自動 Steer は発火しない。
    expect(vi.mocked(resumeAgent)).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.({}, ctx);
  });
});
