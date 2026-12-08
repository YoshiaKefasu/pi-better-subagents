/**
 * get-subagent-result-display.test.ts — top-level get_subagent_result:
 * (A) subagent_todo の ToDo 一覧をステータスヘッダー直後に自動表示する
 * (B) limit / offset で結果を最新行基準に窓分けする（未指定なら全文＝後方互換）
 * (C) running 中でも ToDo と tail 進捗（Current Progress）を返す
 *
 * REAL Agent tool + REAL get_subagent_result (foreground-result-retrieval
 * harness): the todo block is keyed off the live record (handle ?? id), which
 * only exists through a real spawn.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { type RunResult, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { createNestedTodoTool, dropNestedTodos, resolveNestedTodoKey } from "../src/nested-todos.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

function makePi() {
  const tools = new Map<string, any>();
  const lifecycle = new Map<string, any>();
  const pi = {
    registerMessageRenderer: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerTool: vi.fn((t: any) => tools.set(t.name, t)),
    registerCommand: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    on: vi.fn((event: string, handler: any) => lifecycle.set(event, handler)),
    events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
  } as any;
  return { pi, tools, lifecycle };
}

function ctx() {
  return {
    hasUI: false,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    cwd: process.cwd(),
    model: undefined,
    modelRegistry: { find: vi.fn((p: string, m: string) => ({ provider: p, id: m, name: m })), getAvailable: vi.fn(() => [{ provider: "anthropic", id: "claude-haiku-4-5", name: "claude-haiku-4-5" }]), getAll: vi.fn(() => [{ provider: "anthropic", id: "claude-haiku-4-5", name: "claude-haiku-4-5" }]) },
    sessionManager: { getSessionId: vi.fn(() => "s1"), getBranch: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "parent"),
  } as any;
}

const textOf = (r: any): string => r.content[0].text;

/** 後段の get_subagent_result が実レコードを解決できるよう、background spawn で ID を受け取る。 */
async function spawnBackground(tools: Map<string, any>, responseText: string) {
  vi.mocked(runAgent).mockResolvedValue({
    responseText,
    session: { dispose: vi.fn() } as any,
    aborted: false,
    steered: false,
  });
  const res = await tools.get("Agent").execute(
    "tc-spawn",
    {
      prompt: "Perform a very thorough read-only codebase exploration.",
      description: "Locate things",
      subagent_type: "Explore",
      run_in_background: true,
    },
    undefined,
    undefined,
    ctx(),
  );
  const id = /Agent ID: (\S+)/.exec(textOf(res))?.[1];
  expect(id, "background spawn should return an agent id").toBeTruthy();
  return id as string;
}

/** running のまま止まらないレコードを background spawn し、tail 観測用に session を差し込む。 */
async function spawnRunning(tools: Map<string, any>, messages: unknown[]) {
  // resolve しない promise ＝ 終わらないエージェント（常に running のまま）。
  vi.mocked(runAgent).mockImplementation(() => new Promise<RunResult>(() => {}));
  const res = await tools.get("Agent").execute("tc-spawn", {
    prompt: "Perform a very thorough read-only codebase exploration.",
    description: "Locate things",
    subagent_type: "Explore",
    run_in_background: true,
  }, undefined, undefined, ctx());
  const id = /Agent ID: (\S+)/.exec(textOf(res))?.[1];
  expect(id, "background spawn should return an agent id").toBeTruthy();
  const record = (globalThis as any)[MANAGER_KEY].getRecord(id);
  record.session = { dispose: vi.fn(), messages };
  return id as string;
}

describe("top-level get_subagent_result: todo block and result range", () => {
  let tmpDir: string;
  let agentDir: string;
  let prevCwd: string;
  let prevAgentDir: string | undefined;
  let prevHome: string | undefined;
  /** このファイルが seed した ToDo キー（afterEach で破棄）。 */
  const seededKeys: string[] = [];

  beforeEach(() => {
    // Hermetic cwd + global dir, scheduling off — same isolation as
    // clear-completed-wiring.test.ts.
    tmpDir = mkdtempSync(join(tmpdir(), "pi-gsr-"));
    agentDir = mkdtempSync(join(tmpdir(), "pi-gsr-agentdir-"));
    prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    prevHome = process.env.HOME;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HOME = agentDir;
    prevCwd = process.cwd();
    mkdirSync(join(tmpDir, ".pi"), { recursive: true });
    writeFileSync(join(tmpDir, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: false }));
    process.chdir(tmpDir);
    // registry は factory 時に「無ければ自分が所有」なので、前テストのマネージャを
    // 拾わないよう毎回消す（agent-mention-wiring と同一の扱い）。
    delete (globalThis as any)[MANAGER_KEY];
  });

  afterEach(async () => {
    for (const key of seededKeys.splice(0)) dropNestedTodos(key);
    process.chdir(prevCwd);
    if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    if (prevHome == null) delete process.env.HOME;
    else process.env.HOME = prevHome;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
    delete (globalThis as any)[MANAGER_KEY];
    vi.restoreAllMocks();
  });

  /** 子の subagent_todo を模して、実レコードのキーに ToDo を seed する。 */
  async function seedTodos(id: string, todos: { content: string; status?: string }[]) {
    const registry = (globalThis as any)[MANAGER_KEY];
    const record = registry.getRecord(id);
    expect(record, "spawned record should be in the manager registry").toBeTruthy();
    const key = resolveNestedTodoKey(record);
    seededKeys.push(key);
    const todoTool = createNestedTodoTool({
      manager: { getRecord: () => record } as never,
      parentAgentId: id,
    });
    await todoTool.execute("t-set", { op: "set", todos } as never, undefined, undefined, {} as never);
  }

  const getResult = (tools: Map<string, any>, params: Record<string, unknown>) =>
    tools.get("get_subagent_result").execute("tc-read", { wait: true, ...params }, undefined, undefined, ctx());

  it("(A) 使用済みエージェントではステータスヘッダー直後に ToDo 一覧が出る", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnBackground(tools, "RESULT-BODY");
    await seedTodos(id, [
      { content: "タスク1", status: "completed" },
      { content: "タスク2", status: "in_progress" },
      { content: "タスク3" },
    ]);

    const out = textOf(await getResult(tools, { agent_id: id }));
    expect(out).toContain("--- Subagent Todos ---\nTodos (3):\n[x] (t1) タスク1\n[~] (t2) タスク2\n[ ] (t3) タスク3");
    // ステータスヘッダー（Description 行）直後・本文 result の前。
    expect(out.indexOf("--- Subagent Todos ---")).toBeGreaterThan(out.indexOf("Description:"));
    expect(out.indexOf("--- Subagent Todos ---")).toBeLessThan(out.indexOf("RESULT-BODY"));

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(A) ToDo 未使用なら従来どおりの出力のまま（ブロック無し・全文）", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnBackground(tools, "PLAIN-BODY");

    const out = textOf(await getResult(tools, { agent_id: id }));
    expect(out).not.toContain("Subagent Todos");
    expect(out).toContain("PLAIN-BODY");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(B) limit / offset で最新行基準に窓分け、未指定なら全文（後方互換）", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const body = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n");
    const id = await spawnBackground(tools, body);

    // offset:1, limit:3 → 最新3行。
    const tail = textOf(await getResult(tools, { agent_id: id, limit: 3 }));
    expect(tail).toContain("line-8\nline-9\nline-10");
    expect(tail).not.toContain("line-7\n");
    expect(tail).toContain("[Showing lines 8-10 of 10 lines (offset: 1, limit: 3)]");

    // offset:4, limit:2 → 最新3行をスキップしてその手前2行。
    const mid = textOf(await getResult(tools, { agent_id: id, offset: 4, limit: 2 }));
    expect(mid).toContain("line-6\nline-7");
    expect(mid).not.toContain("line-8");
    expect(mid).toContain("[Showing lines 6-7 of 10 lines (offset: 4, limit: 2)]");

    // 両方未指定 → 全文そのまま・注記なし。
    const full = textOf(await getResult(tools, { agent_id: id }));
    expect(full).toContain(body);
    expect(full).not.toContain("[Showing");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(C) running 中でも ToDo 一覧と Current Progress（tail 進捗）が出る", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnRunning(tools, [
      { role: "user", content: "全体を調査せよ" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "まずソースを確認します" },
          { type: "toolCall", name: "bash", arguments: { command: "ls -la src" } },
        ],
      },
    ]);
    await seedTodos(id, [{ content: "調査", status: "in_progress" }]);

    // wait は付けない（実行中のまま観測するケース）。
    const out = textOf(await getResult(tools, { agent_id: id, wait: false }));

    expect(out).toContain("Status: running");
    expect(out).toContain("--- Subagent Todos ---\nTodos (1):\n[~] (t1) 調査");
    expect(out).toContain("--- Current Progress (running) ---");
    expect(out).toContain("[Assistant]: まずソースを確認します");
    expect(out).toContain("[Tool: bash] command: ls -la src");
    // ToDo → 進捗 → still-running 注記の順。
    expect(out.indexOf("--- Subagent Todos ---")).toBeLessThan(out.indexOf("--- Current Progress (running) ---"));
    expect(out.indexOf("--- Current Progress (running) ---")).toBeLessThan(out.indexOf("(Agent is still running"));
    expect(out).toContain("(Agent is still running. Use wait: true or check back later.)");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(C) running の Current Progress にも limit / offset が効く（未指定なら注記なし）", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnRunning(tools, [
      { role: "assistant", content: [{ type: "text", text: "step one" }] },
      { role: "assistant", content: [{ type: "text", text: "step two" }] },
      { role: "assistant", content: [{ type: "text", text: "step three" }] },
    ]);

    // limit:1 → 進捗の最新1行だけ + 窓注記。
    const win = textOf(await getResult(tools, { agent_id: id, wait: false, limit: 1 }));
    expect(win).toContain("[Assistant]: step three");
    expect(win).not.toContain("step two");
    expect(win).toContain("[Showing lines 3-3 of 3 lines (offset: 1, limit: 1)]");

    // 未指定 → 進捗の全区間そのまま（注記なし）。
    const full = textOf(await getResult(tools, { agent_id: id, wait: false }));
    expect(full).toContain("[Assistant]: step one");
    expect(full).toContain("[Assistant]: step three");
    expect(full).not.toContain("[Showing");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(C) offset/limit 未指定の running 進捗は末尾 50 行に既定で畳まれる", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    // 12 メッセージ × 6 行 = 72 行 → 既定上限 50 行で窓が切り、注記が付く。
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: "assistant",
      content: [{ type: "text", text: Array.from({ length: 6 }, (_, j) => `m${i + 1}-l${j + 1}`).join("\n") }],
    }));
    const id = await spawnRunning(tools, messages);

    const out = textOf(await getResult(tools, { agent_id: id, wait: false }));
    expect(out).toContain("m12-l6");
    expect(out).not.toContain("m1-l1");
    expect(out).toContain("[Showing lines 23-72 of 72 lines (offset: 1, limit: 50)]");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(C) 作業痕跡が無い running では従来どおりの still-running 文言のみ", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    const id = await spawnRunning(tools, [{ role: "user", content: "まだ何も始めていない" }]);

    const out = textOf(await getResult(tools, { agent_id: id, wait: false }));
    expect(out).not.toContain("Current Progress");
    expect(out).toContain("Agent is still running. Use wait: true or check back later.");

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });

  it("(C) 応答1件目ストリーミング中（assistant 未コミット）でも liveProgress から進捗が出る", async () => {
    const { pi, tools, lifecycle } = makePi();
    subagentsExtension(pi);
    // messages には最初の [User] しかない（assistant はまだ message_end 前）。
    const id = await spawnRunning(tools, [{ role: "user", content: "全体を調査せよ" }]);
    // record.liveProgress に未コミットの現行ターンを載せる（ストリーミング中）。
    const record = (globalThis as any)[MANAGER_KEY].getRecord(id);
    record.liveProgress = {
      currentText: "ソースを確認しています",
      recentToolCalls: [{ name: "bash", input: "command: ls -la src" }],
    };

    const out = textOf(await getResult(tools, { agent_id: id, wait: false }));
    expect(out).toContain("Status: running");
    expect(out).toContain("--- Current Progress (running) ---");
    expect(out).toContain("[Assistant]: ソースを確認しています");
    expect(out).toContain("[Tool: bash] command: ls -la src");
    // まだ assistant が無い＝従来は still-running 固定文言になっていたはず。
    expect(out.indexOf("--- Current Progress (running) ---")).toBeLessThan(out.indexOf("(Agent is still running"));

    await lifecycle.get("session_shutdown")?.({}, ctx());
  });
});
