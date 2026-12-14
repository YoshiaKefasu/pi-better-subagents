/**
 * nudge-defer.test.ts — 親ラン中の完了通知は保留され、get_subagent_result での
 * 消費後に古い通知が降ってこないこと（#nudge-defer）。
 *
 * 現象: scheduleNudge は NUDGE_HOLD_MS（200ms）後に即 send していた。親がツールを
 * 連続実行している最中だと、完了から 200ms で followUp キューに入ってしまい、その後
 * get_subagent_result で結果を読んでも cancelNudge が空振りし、親が idle になった
 * 瞬間に古い完了通知が降ってくる。
 *
 * 修正後の仕様:
 * - 親ラン中（agent_start〜agent_settled）にタイマーが発火したら、send を
 *   deferredNudges に保留する（送信しない）。
 * - get_subagent_result で消費されたら cancelNudge が deferredNudges からも削除し、
 *   通知は消える。
 * - get_subagent_result を呼ばずに親が idle（agent_settled）になったら
 *   flushDeferredNudges で保留していた通知を送る。
 * - 親がアイドルの間に完了したら、従来通り 200ms 後に即送信する。
 *
 * REAL 拡張（src/index.ts）を通す wiring テスト。runAgent のみモックし、
 * manager・settle・通知ルーティングは本物を使う。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

// NUDGE_HOLD_MS（200ms）より十分長い固定待機。通知の「不在」はポーリングで
// 証明できないため、ホールド時間を上回る単発スリープで見る。
const LONGER_THAN_NUDGE_HOLD_MS = 600;

function notificationsFor(pi: any, id: string) {
  return vi
    .mocked(pi.sendMessage)
    .mock.calls.filter(
      (c: any[]) => c[0]?.customType === "subagent-notification" && JSON.stringify(c[0]).includes(id),
    );
}

async function spawnBackground(tools: Map<string, any>): Promise<string> {
  const r = await tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "go", description: "nudge-defer test agent", subagent_type: "general-purpose", run_in_background: true },
    undefined,
    undefined,
    ctx(),
  );
  const id = /Agent ID: (\S+)/.exec(textOf(r))?.[1];
  expect(id, "background spawn should surface an agent id").toBeTruthy();
  return id as string;
}

/** runAgent を手動解決式にし、resolver を返す（完了タイミングを制御するため）。 */
function deferredRun() {
  let resolveRun: (v: any) => void = () => {};
  vi.mocked(runAgent).mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveRun = resolve;
      }) as any,
  );
  return (v: any) => resolveRun(v);
}

const settledPayload = {
  responseText: "partial work",
  session: { dispose: vi.fn() },
  aborted: false,
  steered: false,
};

describe("completion nudges are deferred while the parent is running", () => {
  // このテスト群は早帰りゲートを通さない（System 1 未設定で fail-open する前提）。
  // 開発機の実 ~/.pi/agent/subagents.json に systemOne があるとそれを拾ってしまい、
  // 外部 HTTP 依存で結果がブレるため、cwd も agent dir も一時ディレクトリに隔離する。
  let hermetic: Hermetic;
  beforeEach(() => {
    hermetic = hermeticDir({});
  });
  afterEach(() => {
    hermetic.restore();
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
    vi.restoreAllMocks();
  });

  it("親ラン中に完了 → get_subagent_result で消費 → agent_settled 後も通知 0 件", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const resolveRun = deferredRun();

    // 親がラン中（ツール連続実行中）であることを立てる。
    lifecycle.get("agent_start")?.();

    const id = await spawnBackground(tools);
    // 100ms の batch debounce を確実に過ぎさせる（単発 spawn はグループ化されない）。
    await new Promise((r) => setTimeout(r, 150));
    resolveRun({ ...settledPayload });
    await flush();

    // ホールド時間を過ぎても、親ラン中なので送信されない（deferredNudges に保留）。
    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(0);

    // get_subagent_result で結果を消費 → cancelNudge が保留済み通知も取り消す。
    await tools
      .get("get_subagent_result")
      .execute("tc-res", { agent_id: id }, undefined, undefined, ctx());

    // 親が idle になった瞬間（agent_settled）でも、消費済みの通知は降ってこない。
    lifecycle.get("agent_settled")?.();
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(0);

    await lifecycle.get("session_shutdown")?.();
  });

  it("親ラン中に完了 → get_subagent_result を呼ばずに agent_settled → 通知 1 件", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const resolveRun = deferredRun();

    lifecycle.get("agent_start")?.();

    const id = await spawnBackground(tools);
    await new Promise((r) => setTimeout(r, 150));
    resolveRun({ ...settledPayload });
    await flush();

    // ホールド時間を過ぎても親ラン中なので保留される。
    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(0);

    // 結果を消費せずに親が idle になった → 保留していた通知が届く。
    lifecycle.get("agent_settled")?.();
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(1);

    await lifecycle.get("session_shutdown")?.();
  });

  it("親がアイドルの間に完了 → 200ms 後に即通知 1 件", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const resolveRun = deferredRun();

    // agent_start を立てない＝親はアイドル。
    const id = await spawnBackground(tools);
    await new Promise((r) => setTimeout(r, 150));
    resolveRun({ ...settledPayload });
    await flush();

    // ホールド時間経過後に即送信される（従来通り）。
    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();
    expect(notificationsFor(pi, id)).toHaveLength(1);

    await lifecycle.get("session_shutdown")?.();
  });
});
