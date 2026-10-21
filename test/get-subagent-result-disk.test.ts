/**
 * get-subagent-result-disk.test.ts — メモリから消えたエージェントを、ディスクに
 * 残ったセッションファイルから復元して答える経路。
 *
 * ここが壊れると「PC再起動 / セッション切替の後、`.jsonl` は残っているのに
 * `get_subagent_result` が `Agent not found` を返す」という症状に戻る。
 *
 * 3つの層を別々に固定する:
 *   (1) `readSessionResultFromDisk` — セッションファイル → 表示用の結果ビュー
 *   (2) `scanSessionDirNames` — 歴代 session_info 名でのディスク検索
 *   (3) 実拡張の `get_subagent_result` — レコードが消えた状態での disk 復元
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn() };
});

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runAgent } from "../src/agent-runner.js";
import subagentsExtension, { scanSessionDirNames } from "../src/index.js";
import { readSessionResultFromDisk } from "../src/session-result.js";
import { ctx, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let hermetic: Hermetic | undefined;
let booted: Map<string, any> | undefined;
/** このファイルが作った一時ディレクトリ（afterEach で消す）。 */
const tempDirs: string[] = [];

beforeEach(() => {
  vi.mocked(runAgent).mockReset();
});

afterEach(async () => {
  await booted?.get("session_shutdown")?.({}, ctx());
  delete (globalThis as any)[MANAGER_KEY];
  booted = undefined;
  hermetic?.restore();
  hermetic = undefined;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const AGENT_ID = "f2907f56-f460-4f4a-b241-6f4f87189b0b";
const SHORT_ID = AGENT_ID.slice(0, 8);

/**
 * 実運用のセッションファイルを模して書き出す。
 *
 * `names` は時系列順: 初回起動の名前 → resume のたびに追記された名前。
 * pi 本体も runner も「最後の session_info」を現在名として読むので、ここで
 * 過去名が先頭に埋もれる形がそのまま再現になる。
 *
 * `preCompaction` を渡すと、compaction エントリの前に「要約された古いターン」を
 * 書き込む — 集計が raw entries 全体を見ているか（過小になっていないか）を
 * 確かめるためのもの。`firstKeptEntryId` を compaction 以降の先頭に合わせるので、
 * `buildSessionContext()` からは古いターンが見えなくなる。
 */
function writeSessionFile(
  path: string,
  opts: {
    id?: string;
    names: string[];
    assistantText?: string;
    stopReason?: string;
    errorMessage?: string;
    todoText?: string;
    /** compaction で要約される側のターン（assistant の発言と usage）。 */
    preCompaction?: { assistantText: string; toolCalls?: number; usage?: Record<string, unknown> };
    /** compaction エントリの usage（要約生成そのものの支出）。 */
    compactionUsage?: Record<string, unknown>;
  },
): void {
  const now = new Date(Date.now() - 60_000).toISOString();
  const later = new Date().toISOString();
  let parentId: string | null = null;
  const lines: string[] = [
    JSON.stringify({ type: "session", version: 3, id: opts.id ?? AGENT_ID, timestamp: now, cwd: process.cwd() }),
  ];
  const push = (entry: Record<string, unknown>) => {
    const id = `e${lines.length.toString().padStart(6, "0")}`;
    lines.push(JSON.stringify({ ...entry, id, parentId, timestamp: later }));
    parentId = id;
    return id;
  };
  for (const name of opts.names) push({ type: "session_info", name });
  push({
    type: "message",
    message: { role: "user", content: [{ type: "text", text: "レビューして" }], timestamp: 0 },
  });

  if (opts.preCompaction) {
    const content: Record<string, unknown>[] = [{ type: "text", text: opts.preCompaction.assistantText }];
    for (let i = 0; i < (opts.preCompaction.toolCalls ?? 0); i++) {
      content.push({ type: "toolCall", id: `old-tc-${i}`, name: "read", arguments: { path: `old${i}.ts` } });
    }
    push({
      type: "message",
      message: {
        role: "assistant",
        content,
        stopReason: "toolUse",
        usage: opts.preCompaction.usage ?? {
          input: 1000,
          output: 200,
          cacheRead: 5000,
          cacheWrite: 0,
          totalTokens: 1200,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 2.5 },
        },
        timestamp: 0,
      },
    });
  }

  if (opts.todoText) {
    push({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-todo",
        toolName: "subagent_todo",
        content: [{ type: "text", text: opts.todoText }],
        isError: false,
        timestamp: 0,
      },
    });
  }

  // compaction は「次のエントリから先を残す」と宣言する。
  const nextId = `e${(lines.length + 1).toString().padStart(6, "0")}`;
  if (opts.preCompaction) {
    push({
      type: "compaction",
      summary: "ここまでの要約",
      firstKeptEntryId: nextId,
      tokensBefore: 1200,
      ...(opts.compactionUsage ? { usage: opts.compactionUsage } : {}),
    });
  }

  push({
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: opts.assistantText ?? "DISK-RESULT" },
        { type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } },
      ],
      stopReason: opts.stopReason ?? "stop",
      ...(opts.errorMessage ? { errorMessage: opts.errorMessage } : {}),
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 } },
      timestamp: 0,
    },
  });
  writeFileSync(path, `${lines.join("\n")}\n`, "utf-8");
}

function boot(settings: Record<string, unknown> = {}) {
  hermetic = hermeticDir({ settings });
  const b = makePi();
  subagentsExtension(b.pi);
  booted = b.lifecycle;
  return b;
}

/** pi が使う既定セッションディレクトリ（`<agentDir>/sessions/--<encoded>--`）。 */
function piSessionDir(): string {
  const encoded = `--${process.cwd().replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(process.env.PI_CODING_AGENT_DIR!, "sessions", encoded);
}

// ---------------------------------------------------------------------------
// (1) セッションファイル → 結果ビュー
// ---------------------------------------------------------------------------

describe("readSessionResultFromDisk", () => {
  it("最終 assistant の発言・ステータス・トークン・所要時間を組み立てる", () => {
    const dir = tempDir("pi-disk-result-");
    const file = join(dir, "s.jsonl");
    writeSessionFile(file, { names: [`code-reviewer#${SHORT_ID}`], assistantText: "APPROVED: clean" });

    const restored = readSessionResultFromDisk(file);

    expect(restored).toBeDefined();
    expect(restored!.status).toBe("completed");
    expect(restored!.result).toBe("APPROVED: clean");
    expect(restored!.type).toBe("code-reviewer");
    expect(restored!.tokens).toBe(120);
    expect(restored!.toolUses).toBe(1);
    expect(restored!.cost).toBeCloseTo(0.25);
    expect(restored!.durationMs).toBeGreaterThan(0);
    expect(restored!.description).toBe("レビューして");
  });

  it("最後のターンが error なら status=error と errorMessage を返す", () => {
    const dir = tempDir("pi-disk-result-");
    const file = join(dir, "s.jsonl");
    writeSessionFile(file, { names: ["Explore#abc12345"], stopReason: "error", errorMessage: "provider exploded" });

    const restored = readSessionResultFromDisk(file);

    expect(restored!.status).toBe("error");
    expect(restored!.error).toBe("provider exploded");
    // 途中までの本文は捨てない（partial output として親に見せる）。
    expect(restored!.result).toBe("DISK-RESULT");
  });

  it("aborted は stopped（途中で止まった）として扱う", () => {
    const dir = tempDir("pi-disk-result-");
    const file = join(dir, "s.jsonl");
    writeSessionFile(file, { names: ["Explore"], stopReason: "aborted" });

    expect(readSessionResultFromDisk(file)!.status).toBe("stopped");
  });

  it("compaction 済みでも tokens / cost / toolUses は全履歴の累計", () => {
    // buildSessionContext() は compaction 前のターンを要約に置き換えるので、
    // それを集計元にすると checkpoint 以降しか数えられず過小になる。
    // raw entries 全体（pi 本体の getSessionStats() と同じ範囲）で数える。
    const dir = tempDir("pi-disk-result-");
    const file = join(dir, "s.jsonl");
    writeSessionFile(file, {
      names: [`Explore#${SHORT_ID}`],
      assistantText: "FINAL-ANSWER",
      preCompaction: { assistantText: "old turn", toolCalls: 3 },
      compactionUsage: {
        input: 50,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 60,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.05 },
      },
    });

    const restored = readSessionResultFromDisk(file)!;

    // 前提の確認: compaction が効いていて、古いターンは現在の会話から消えている。
    // （消えていないならこのテストは「全履歴集計」を何も証明していない。）
    const contextText = SessionManager.open(file)
      .buildSessionContext()
      .messages.map(m => JSON.stringify(m.content))
      .join("\n");
    expect(contextText).not.toContain("old turn");

    // 古いターン: input 1000 + output 200 + cacheWrite 0 = 1200 token / $2.50
    // compaction:  50 + 10 = 60 token / $0.05
    // 最新ターン:  100 + 20 = 120 token / $0.25
    // cacheRead（5000）は live の getLifetimeTotal と同じく除外。
    expect(restored.tokens).toBe(1380);
    expect(restored.cost).toBeCloseTo(2.8);
    // 古いターンの 3 件 + 最新ターンの 1 件
    expect(restored.toolUses).toBe(4);
    // 本文とステータスは「現在の会話」から: 要約前の古い発言を拾わない。
    expect(restored.result).toBe("FINAL-ANSWER");
    expect(restored.status).toBe("completed");
  });

  it("最後の subagent_todo 結果を todos として拾う", () => {
    const dir = tempDir("pi-disk-result-");
    const file = join(dir, "s.jsonl");
    writeSessionFile(file, {
      names: ["Explore"],
      todoText: "Todos (2):\n[x] (t1) 済\n[~] (t2) 進行中",
    });

    expect(readSessionResultFromDisk(file)!.todos).toContain("[~] (t2) 進行中");
  });

  it("存在しないファイルと、メッセージの無いファイルは undefined", () => {
    const dir = tempDir("pi-disk-result-");
    expect(readSessionResultFromDisk(join(dir, "missing.jsonl"))).toBeUndefined();

    const empty = join(dir, "empty.jsonl");
    writeFileSync(
      empty,
      `${JSON.stringify({ type: "session", version: 3, id: AGENT_ID, timestamp: new Date().toISOString(), cwd: "/p" })}\n`,
      "utf-8",
    );
    expect(readSessionResultFromDisk(empty)).toBeUndefined();
  });

  it("プロンプトだけで assistant が1件も無いセッションは undefined（完了と誤認させない）", () => {
    const dir = tempDir("pi-disk-result-");
    const file = join(dir, "prompt-only.jsonl");
    const now = new Date().toISOString();
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session", version: 3, id: AGENT_ID, timestamp: now, cwd: "/p" }),
        JSON.stringify({
          type: "message",
          id: "e1",
          parentId: null,
          timestamp: now,
          message: { role: "user", content: [{ type: "text", text: "go" }], timestamp: 0 },
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    expect(readSessionResultFromDisk(file)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (2) 歴代 session_info 名でのディスク検索
// ---------------------------------------------------------------------------

describe("scanSessionDirNames (歴代 session_info 名の走査)", () => {
  /** findSessionOnDisk の matchSession と同じ規約の最小実装。 */
  const match = (want: string) => (s: { name?: string; id?: string; path?: string }) => {
    const norm = want.toLowerCase();
    if (s.id && s.id.toLowerCase() === norm) return { path: s.path!, type: "general-purpose", name: s.name };
    for (const token of (s.name ?? "").toLowerCase().split("#").slice(1)) {
      if (token && (norm.startsWith(token) || (norm.length >= 4 && token.startsWith(norm)))) {
        return { path: s.path!, type: (s.name ?? "").split("#")[0], name: s.name };
      }
    }
    return undefined;
  };

  it("resume で名前が上書きされても、初回の短縮IDでヒットする", () => {
    const dir = tempDir("pi-scan-names-");
    // 初回起動 → resume 2回。最新名には初回の短縮IDが残っていない。
    writeSessionFile(join(dir, "sub.jsonl"), {
      names: [
        `code-reviewer#${SHORT_ID}`,
        "code-reviewer#reviewer-tab#f2907f56#c0ac6ca2",
        "code-reviewer#reviewer-tab#f2907f56#c0ac6ca2#deadbeef",
      ],
    });

    const hits = scanSessionDirNames(dir, match(SHORT_ID));

    expect(hits).toHaveLength(1);
    expect(hits[0].path).toBe(join(dir, "sub.jsonl"));
    expect(hits[0].type).toBe("code-reviewer");
  });

  it("archive/ 配下のファイルも同じ走査で見つける", () => {
    const dir = tempDir("pi-scan-names-");
    mkdirSync(join(dir, "archive"), { recursive: true });
    writeSessionFile(join(dir, "archive", "sub.jsonl"), {
      names: ["Explore#old-id-1234", "Explore#new-id-5678"],
    });

    expect(scanSessionDirNames(dir, match("old-id-1234"))).toHaveLength(1);
    expect(scanSessionDirNames(dir, match("new-id-5678"))).toHaveLength(1);
  });

  it("session_info が1つも無いファイルはヘッダ id で照合する", () => {
    const dir = tempDir("pi-scan-names-");
    writeSessionFile(join(dir, "sub.jsonl"), { names: [] });

    expect(scanSessionDirNames(dir, match(AGENT_ID))).toHaveLength(1);
  });

  it("64KB チャンク境界をまたぐ session_info も読める", () => {
    // ストリーム読みは 64KB ずつ進むので、行がチャンク境界で切れると取りこぼす。
    // ヘッダ直後に大きな発言を置き、名前をその後ろ（2つ目のチャンク以降）に
    // 配置して、持ち越しロジックそのものを固定する。
    const dir = tempDir("pi-scan-names-");
    const big = "x".repeat(200 * 1024);
    const now = new Date().toISOString();
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: AGENT_ID, timestamp: now, cwd: "/p" }),
      JSON.stringify({
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: now,
        message: { role: "user", content: [{ type: "text", text: big }], timestamp: 0 },
      }),
      // 200KB 以上進んだ後にある名前。
      JSON.stringify({ type: "session_info", id: "e2", parentId: "e1", timestamp: now, name: `Explore#${SHORT_ID}` }),
      JSON.stringify({
        type: "message",
        id: "e3",
        parentId: "e2",
        timestamp: now,
        message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 0 },
      }),
    ];
    writeFileSync(join(dir, "big.jsonl"), lines.join("\n") + "\n", "utf-8");

    expect(scanSessionDirNames(dir, match(SHORT_ID))).toHaveLength(1);
    // ヘッダ id でも引ける（早期脱出パス）。
    expect(scanSessionDirNames(dir, match(AGENT_ID))).toHaveLength(1);
  });

  it("該当しない名前・存在しないディレクトリでは空", () => {
    const dir = tempDir("pi-scan-names-");
    writeSessionFile(join(dir, "sub.jsonl"), { names: ["Explore#abc12345"] });

    expect(scanSessionDirNames(dir, match("zzzz9999"))).toHaveLength(0);
    expect(scanSessionDirNames(join(dir, "nope"), match("abc12345"))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// (3) 実拡張の get_subagent_result — レコードが消えた状態
// ---------------------------------------------------------------------------

describe("get_subagent_result の disk フォールバック", () => {
  it("メモリにレコードが無くても disk から completed と本文を返す", async () => {
    const { tools, lifecycle } = boot();
    const sessionDir = piSessionDir();
    mkdirSync(sessionDir, { recursive: true });
    writeSessionFile(join(sessionDir, "sub.jsonl"), {
      names: [`Explore#${SHORT_ID}`],
      assistantText: "DISK-ONLY-RESULT",
    });
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    const result = await tools.get("get_subagent_result").execute(
      "tc-read",
      { agent_id: SHORT_ID },
      undefined,
      undefined,
      sessionCtx,
    );
    const out = textOf(result);

    expect(out).not.toContain("Agent not found");
    expect(out).toContain("Status: completed");
    expect(out).toContain("DISK-ONLY-RESULT");
    expect(out).toContain("Type: Explore");
    expect(out).toContain("Source: recovered from session file");
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });

  it("フル UUID でも引き当てる", async () => {
    const { tools, lifecycle } = boot();
    const sessionDir = piSessionDir();
    mkdirSync(sessionDir, { recursive: true });
    writeSessionFile(join(sessionDir, "sub.jsonl"), { names: [`Explore#${SHORT_ID}`] });
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    const out = textOf(
      await tools.get("get_subagent_result").execute("tc-read", { agent_id: AGENT_ID }, undefined, undefined, sessionCtx),
    );

    expect(out).toContain("Status: completed");
    expect(out).toContain("DISK-RESULT");
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });

  it("offset/limit は disk 復元結果にも効く", async () => {
    const { tools, lifecycle } = boot();
    const sessionDir = piSessionDir();
    mkdirSync(sessionDir, { recursive: true });
    writeSessionFile(join(sessionDir, "sub.jsonl"), {
      names: [`Explore#${SHORT_ID}`],
      assistantText: "line1\nline2\nline3\nline4",
    });
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    const out = textOf(
      await tools.get("get_subagent_result").execute(
        "tc-read",
        { agent_id: SHORT_ID, offset: 1, limit: 2 },
        undefined,
        undefined,
        sessionCtx,
      ),
    );

    expect(out).toContain("line3\nline4");
    expect(out).not.toContain("line1");
    expect(out).toContain("[Showing lines 3-4 of 4 lines");
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });

  it("disk に残った ToDo もヘッダー直後に添える", async () => {
    const { tools, lifecycle } = boot();
    const sessionDir = piSessionDir();
    mkdirSync(sessionDir, { recursive: true });
    writeSessionFile(join(sessionDir, "sub.jsonl"), {
      names: [`Explore#${SHORT_ID}`],
      todoText: "Todos (2):\n[x] (t1) 済\n[~] (t2) 進行中",
    });
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    const out = textOf(
      await tools.get("get_subagent_result").execute("tc-read", { agent_id: SHORT_ID }, undefined, undefined, sessionCtx),
    );

    expect(out).toContain("--- Subagent Todos ---");
    expect(out).toContain("[~] (t2) 進行中");
    expect(out.indexOf("--- Subagent Todos ---")).toBeGreaterThan(out.indexOf("Description:"));
    expect(out.indexOf("--- Subagent Todos ---")).toBeLessThan(out.indexOf("DISK-RESULT"));
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });

  it("error で終わったセッションは Error 行と partial output を返す", async () => {
    const { tools, lifecycle } = boot();
    const sessionDir = piSessionDir();
    mkdirSync(sessionDir, { recursive: true });
    writeSessionFile(join(sessionDir, "sub.jsonl"), {
      names: [`Explore#${SHORT_ID}`],
      stopReason: "error",
      errorMessage: "upstream died",
      assistantText: "half an answer",
    });
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    const out = textOf(
      await tools.get("get_subagent_result").execute("tc-read", { agent_id: SHORT_ID }, undefined, undefined, sessionCtx),
    );

    expect(out).toContain("Status: error");
    expect(out).toContain("Error: upstream died");
    expect(out).toContain("Partial output before the failure:\nhalf an answer");
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });

  it("どこにも無ければ従来どおり Agent not found", async () => {
    const { tools, lifecycle } = boot();
    const sessionDir = tempDir("pi-gsr-empty-");
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    const out = textOf(
      await tools.get("get_subagent_result").execute(
        "tc-read",
        { agent_id: "00000000-0000-0000-0000-000000000000" },
        undefined,
        undefined,
        sessionCtx,
      ),
    );

    expect(out).toContain("Agent not found");
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });

  it("生きている nested レコードは disk に落とさず非表示のまま", async () => {
    // nested の子は top-level のどの面からも見えない設計。disk フォールバックが
    // これを拾ってしまうと、その境界がここで破れる。
    //
    // disk 側には **実際に spawn された ID** のセッションを置く。固定 ID を
    // 使うと、disk フォールバックが誤って発火しても別 ID を探すだけになり、
    // 「レコードがあるので見つからない」のか「disk に無いので見つからない」
    // のかが区別できなくなる。
    const { tools, lifecycle } = boot();
    const sessionDir = piSessionDir();
    mkdirSync(sessionDir, { recursive: true });
    const sessionCtx = ctx({
      sessionManager: { getSessionId: () => "s1", getBranch: () => [], getSessionDir: () => sessionDir },
    });

    // 実レコードを spawn してから nested に付け替える（registry は agents を
    // 公開しないので、公開アクセサ経由でレコードを取って印を付ける）。
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "NESTED-SECRET",
      session: { dispose: vi.fn(), messages: [] } as any,
      aborted: false,
      steered: false,
    });
    const spawned = await tools.get("Agent").execute(
      "tc-spawn",
      { prompt: "go", description: "nested child", subagent_type: "Explore", run_in_background: true },
      undefined,
      undefined,
      sessionCtx,
    );
    const id = /Agent ID: (\S+)/.exec(textOf(spawned))![1];
    const record = (globalThis as any)[MANAGER_KEY].getRecord(id);
    record.parentAgentId = "parent-1";

    // そのIDのセッションファイルを disk に置く。もし nested ガードが無ければ、
    // このファイルが復元されて NESTED-SECRET が漏れる。
    writeSessionFile(join(sessionDir, "nested.jsonl"), {
      id,
      names: [`Explore#${id.slice(0, 8)}`],
      assistantText: "NESTED-SECRET",
    });
    expect(existsSync(join(sessionDir, "nested.jsonl"))).toBe(true);

    const out = textOf(
      await tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, sessionCtx),
    );

    expect(out).toContain("Agent not found");
    expect(out).not.toContain("NESTED-SECRET");
    expect(out).not.toContain("DISK-RESULT");
    await lifecycle.get("session_shutdown")?.({}, sessionCtx);
  });
});

// ---------------------------------------------------------------------------
// (4) resume 後のセッション名は歴代トークンを保持する
// ---------------------------------------------------------------------------
// 注: `setSessionName` を呼ぶのは実 `runAgent` なので、このファイルのように
// runAgent をモックする構成では検証できない。名前の連結自体は
// `test/agent-runner.test.ts`（createAgentSession だけをモックして実 runAgent を
// 走らせる）側で固定している。
