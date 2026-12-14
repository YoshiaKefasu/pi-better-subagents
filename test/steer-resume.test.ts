
import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { ctx, flush, makePi, textOf } from "./helpers/boot-extension.js";

function neverSettling<T>(_value: T) {
  return new Promise<T>(() => {});
}

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(steerAgent).mockReset();
});

/** runAgent that settles successfully and hands the manager its session. */
function fakeSession() {
  return {
    steer: vi.fn(async () => {}),
    dispose: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    messages: [],
    getActiveToolNames: vi.fn(() => []),
  } as any;
}

async function spawnAndSettle(tools: Map<string, any>) {
  const session = fakeSession();
  vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
    await Promise.resolve();
    options.onSessionCreated?.(session);
    return { responseText: "done", session, aborted: false, steered: false };
  });
  const r = await tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "first task", description: "steer resume agent", subagent_type: "general-purpose", run_in_background: true },
    undefined,
    undefined,
    ctx(),
  );
  await new Promise((res) => setTimeout(res, 150));
  await flush();
  return /Agent ID: (\S+)/.exec(textOf(r))![1];
}

const steer = (tools: Map<string, any>, agent_id: string, message: string) =>
  tools.get("steer_subagent").execute("tc-steer", { agent_id, message }, undefined, undefined, ctx());

describe("steer_subagent on a finished agent", () => {
  it("resumes a completed agent in the background instead of refusing", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const id = await spawnAndSettle(tools);
    // Keep the resumed turn unresolved so the record stays "running" and the
    // resume path itself is what we observe.
    vi.mocked(resumeAgent).mockImplementation((() => neverSettling({ text: "" })) as any);

    const result = await steer(tools, id, "now do the other half");

    expect(textOf(result)).toContain("Steering message sent to agent");
    expect(textOf(result)).toContain("has resumed work");
    expect(textOf(result)).not.toContain("Cannot steer");
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    expect(resumeAgent.mock.calls[0][1]).toBe("now do the other half");
    expect(steerAgent).not.toHaveBeenCalled();
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:steered", { id, message: "now do the other half" });
    expect(tools.get("steer_subagent").execute).toBeTruthy();

    await lifecycle.get("session_shutdown")?.();
  });

  it("delivers through the session when the agent is still running", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    let createSession: ((s: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation(
      (_c: any, _t: any, _p: any, options: any) =>
        new Promise(() => {
          createSession = (s: any) => options.onSessionCreated?.(s);
        }) as any,
    );
    const spawnRes = await tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "running steer", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx(),
    );
    const id = /Agent ID: (\S+)/.exec(textOf(spawnRes))![1];
    createSession?.(fakeSession());
    await flush();

    vi.mocked(steerAgent).mockResolvedValue(undefined as any);
    const result = await steer(tools, id, "refocus");

    expect(textOf(result)).toContain("Steering message sent");
    expect(steerAgent).toHaveBeenCalledTimes(1);
    expect(resumeAgent).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.();
  });

  it("reports an unknown id", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    const result = await steer(tools, "no-such-agent", "hello");

    expect(textOf(result)).toContain('Agent not found: "no-such-agent"');
    expect(resumeAgent).not.toHaveBeenCalled();

    await lifecycle.get("session_shutdown")?.();
  });
});

describe("steer_subagent — allowGit が全経路に届く", () => {
  /** A session whose beforeToolCall is wrapped by the real git guard. */
  async function guardedSession() {
    const { installGitGuard, grantGitAllowance } = await import("../src/git-guard.js");
    const session = fakeSession();
    // The guard wraps `agent.beforeToolCall`; a bare fake has no `agent`.
    session.agent = { beforeToolCall: undefined };
    installGitGuard(session, true);
    grantGitAllowance(session, undefined);
    return session;
  }

  /** Drive the installed hook the way the runtime would. */
  const runGit = (session: any, command: string) =>
    session.agent.beforeToolCall({ toolCall: { name: "bash", arguments: { command } } }, undefined);

  it("running 中の steer でも allowGit: true で次の書き込みが1回通る", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    let createSession: ((s: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation(
      (_c: any, _t: any, _p: any, options: any) =>
        new Promise(() => {
          createSession = (s: any) => options.onSessionCreated?.(s);
        }) as any,
    );
    const spawnRes = await tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "allow git steer", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx(),
    );
    const id = /Agent ID: (\S+)/.exec(textOf(spawnRes))![1];

    const session = await guardedSession();
    createSession?.(session);
    await flush();

    vi.mocked(steerAgent).mockResolvedValue(undefined as any);
    expect((await runGit(session, "git commit -m x"))?.block).toBe(true);

    await tools.get("steer_subagent").execute(
      "tc-steer",
      { agent_id: id, message: "commit it", allowGit: true },
      undefined,
      undefined,
      ctx(),
    );

    expect(await runGit(session, "git commit -m x")).toBeUndefined();
    expect((await runGit(session, "git push"))?.block).toBe(true);

    await lifecycle.get("session_shutdown")?.();
  });

  it("allowGit を渡さない steer は、前回の未消費許可を消す", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    let createSession: ((s: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation(
      (_c: any, _t: any, _p: any, options: any) =>
        new Promise(() => {
          createSession = (s: any) => options.onSessionCreated?.(s);
        }) as any,
    );
    const spawnRes = await tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "allow git stale", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx(),
    );
    const id = /Agent ID: (\S+)/.exec(textOf(spawnRes))![1];

    const session = await guardedSession();
    createSession?.(session);
    await flush();

    vi.mocked(steerAgent).mockResolvedValue(undefined as any);
    await tools.get("steer_subagent").execute(
      "tc-steer",
      { agent_id: id, message: "commit it", allowGit: true },
      undefined,
      undefined,
      ctx(),
    );
    await tools.get("steer_subagent").execute(
      "tc-steer2",
      { agent_id: id, message: "just look" },
      undefined,
      undefined,
      ctx(),
    );

    // 前回の許可は残っていない。
    expect((await runGit(session, "git commit -m x"))?.block).toBe(true);

    await lifecycle.get("session_shutdown")?.();
  });
});

describe("steer_subagent — session 未初期化（pendingSteers）経路の allowGit", () => {
  it("セッション初期化前に積んだ allowGit が flush 時に反映される", async () => {
    const { installGitGuard, grantGitAllowance } = await import("../src/git-guard.js");
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);

    let createSession: ((s: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation(
      (_c: any, _t: any, _p: any, options: any) =>
        new Promise(() => {
          createSession = (s: any) => options.onSessionCreated?.(s);
        }) as any,
    );
    const spawnRes = await tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "pending allow git", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
      ctx(),
    );
    const id = /Agent ID: (\S+)/.exec(textOf(spawnRes))![1];

    // Session はまだ無い → steer は pendingSteers に積まれる。
    const steerRes = await tools.get("steer_subagent").execute(
      "tc-steer",
      { agent_id: id, message: "commit it", allowGit: true },
      undefined,
      undefined,
      ctx(),
    );
    expect(textOf(steerRes)).toContain("queued");

    // ここで初めてセッションが生まれる（flush が走る）。
    const session = fakeSession();
    session.agent = { beforeToolCall: undefined };
    installGitGuard(session, true);
    grantGitAllowance(session, undefined);
    createSession?.(session);
    await flush();

    const runGit = (command: string) =>
      session.agent.beforeToolCall({ toolCall: { name: "bash", arguments: { command } } }, undefined);

    // 積んだ許可が flush で適用されている。
    expect(await runGit("git commit -m x")).toBeUndefined();
    expect((await runGit("git push"))?.block).toBe(true);

    await lifecycle.get("session_shutdown")?.();
  });
});


describe("AgentManager.resume — worktree を復元できない時は再開しない", () => {
  it("ディレクトリが消えていて作り直しもできなければ undefined を返し、status は error になる", async () => {
    const { AgentManager } = await import("../src/agent-manager.js");
    vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
      await Promise.resolve();
      options.onSessionCreated?.(fakeSession());
      return { responseText: "done", session: fakeSession(), aborted: false, steered: false };
    });

    const manager = new AgentManager();
    const pi = {
      exec: async () => ({ code: 1, stdout: "", stderr: "fatal: not a git repository" }),
      events: { emit: vi.fn(), on: vi.fn() },
    } as any;
    const ctxStub = { cwd: "C:\\repo", sessionManager: { getSessionId: () => "s1" } } as any;

    const id = manager.spawn(pi, ctxStub, "general-purpose", "go", {
      description: "worktree gone",
      isBackground: true,
    } as any);
    await manager.awaitStartup(id);
    const record = manager.getRecord(id)!;
    await record.promise;

    // spawn 自体は成功している（worktree は作られていないが record はある）。
    record.worktree = {
      path: "C:\\repo\\.pi\\wt-gone",
      branch: "pi-agent/gone",
      baseSha: "deadbeef",
      workPath: "C:\\repo\\.pi\\wt-gone",
    };
    record.worktreeBase = "C:\\repo";
    record.pi = pi;

    const resumed = await manager.resume(id, "again", undefined, { isBackground: true });

    // 存在しないパスに書かせない: 再開しない。
    expect(resumed).toBeUndefined();
    expect(record.status).toBe("error");
    expect(record.error).toContain("could not be rebuilt");

    manager.dispose();
  });
});
