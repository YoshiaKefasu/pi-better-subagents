/**
 * steer-resume-cancel-nudge.test.ts — steer / resume は古いターン終了通知を消す。
 *
 * 現象: 完了したエージェントは settle 時に `scheduleNudge(record.id, …)`
 * （200ms ホールド）で完了通知を積む。その保留窓内で resume（や steer）すると、
 * 再開後も「前回ターン終端」の完了通知が別途届き、二重報告になる。
 *
 * 仕様:
 * - resume 経路（Agent ツール）→ 再開対象 id の保留中 nudge を cancelNudge する。
 * - steer_subagent（session 既存 / pendingSteers キュー / ask_user 回答の各分岐）
 *   → 同様に cancelNudge する。running 中は nudge が無いのが普通なので、こちらは
 *   stop ツールと同じ「settle との競合に備える保険」。
 *
 * REAL 拡張（src/index.ts）を通す wiring テスト。runAgent / resumeAgent のみモック。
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

import { resumeAgent, runAgent, steerAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { makePi } from "./helpers/boot-extension.js";

// NUDGE_HOLD_MS（200ms）より十分長い固定待機。通知の「不在」はポーリングで
// 証明できないため、ホールド時間を上回る単発スリープで見る。
const LONGER_THAN_NUDGE_HOLD_MS = 600;

function makeCtx(cwd: string) {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd,
    model: undefined,
    modelRegistry: { find: vi.fn((p: string, m: string) => ({ provider: p, id: m, name: m })), getAvailable: vi.fn(() => [{ provider: "anthropic", id: "claude-haiku-4-5", name: "claude-haiku-4-5" }]), getAll: vi.fn(() => [{ provider: "anthropic", id: "claude-haiku-4-5", name: "claude-haiku-4-5" }]) },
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

describe("resume / steer cancel the held completion notification", () => {
  let cwd: string;
  let agentDir: string;
  let previousCwd: string;
  let previousAgentDir: string | undefined;
  let previousHome: string | undefined;
  let session: any;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "pi-nudge-cancel-cwd-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-nudge-cancel-agent-"));
    previousCwd = process.cwd();
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    previousHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    mkdirSync(join(agentDir, "agents"), { recursive: true });
    process.chdir(cwd);

    session = {
      messages: [{ role: "user", content: "first task" }],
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
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  /** 自然終了まで進め、settle 時に完了 nudge が積まれた直後（保留窓内）を返す。 */
  async function spawnSettledWithinHoldWindow(tools: Map<string, any>, ctx: any): Promise<string> {
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
      await Promise.resolve();
      options.onSessionCreated?.(session);
      return { responseText: "done", session, aborted: false, steered: false };
    });
    const res = await tools.get("Agent").execute(
      "spawn-call",
      { prompt: "first task", description: "nudge test", subagent_type: "general-purpose", run_in_background: true },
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

  it("resume は保留中の完了通知を出さずに再開する", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const ctx = makeCtx(cwd);
    const id = await spawnSettledWithinHoldWindow(tools, ctx);

    // 再開先の run は未解決に保つ（re-run 自身の完了通知を排除し、
    // 再開前のターン終端通知だけを観察する）。
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}) as any);
    const resumeRes = await tools.get("Agent").execute(
      "resume-call",
      { prompt: "keep going", description: "Keep going", subagent_type: "general-purpose", resume: id, run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    expect(textOf(resumeRes)).toContain("resumed in background");

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();

    expect(notificationsFor(pi, id)).toHaveLength(0);
    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("resume しなければ従来通り完了通知が出る（対照ケース）", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const ctx = makeCtx(cwd);
    const id = await spawnSettledWithinHoldWindow(tools, ctx);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();

    expect(notificationsFor(pi, id).length).toBeGreaterThan(0);
    await lifecycle.get("session_shutdown")?.({}, ctx);
  });

  it("steer_subagent は running 中の agent を横取りしても余計な通知を出さない", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const ctx = makeCtx(cwd);

    // runAgent を未解決にして agent を running のまま保つ（steer は running のみ）。
    let createSession: ((s: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation(
      (_c: any, _t: any, _p: any, options: any) =>
        new Promise(() => {
          createSession = (s: any) => options.onSessionCreated?.(s);
        }) as any,
    );
    const spawnRes = await tools.get("Agent").execute(
      "spawn-call",
      { prompt: "first task", description: "steer nudge", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    const id = agentIdOf(spawnRes);
    createSession?.(session);
    await flush();

    vi.mocked(steerAgent).mockResolvedValue(undefined as any);
    const steerRes = await tools.get("steer_subagent").execute(
      "steer-call",
      { agent_id: id, message: "focus on X" },
      undefined,
      undefined,
      ctx,
    );
    expect(textOf(steerRes)).toContain("Steering message sent");
    expect(vi.mocked(steerAgent)).toHaveBeenCalledTimes(1);

    await new Promise((r) => setTimeout(r, LONGER_THAN_NUDGE_HOLD_MS));
    await flush();

    // running 中なので完了通知は出ない（cancelNudge は settle 競合の保険）。
    expect(notificationsFor(pi, id)).toHaveLength(0);
    await lifecycle.get("session_shutdown")?.({}, ctx);
  });
});
