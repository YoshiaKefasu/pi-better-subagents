/**
 * running-progress.test.ts — 未コミットの現行ターン（liveProgress）から
 * 進捗ブロックを即組み立てられることの検証。
 *
 * pi は assistant メッセージを `message_end` まで `session.messages` に
 * コミットしないため、1 ターン目のストリーミング中は messages にassistant の
 * 痕跡が無い。従来はここで hasWork=false になり固定文言になっていた。
 *
 *   - buildRunningProgressBlock: messages が空でも liveProgress から即ブロック。
 *   - createLiveProgressTracker: セッションイベント → liveProgress の反映と
 *     コミット時のクリア（重複防止）。
 */
import { describe, expect, it } from "vitest";
import { createLiveProgressTracker } from "../src/agent-runner.js";
import { buildRunningProgressBlock, DEFAULT_PROGRESS_LINES } from "../src/running-progress.js";
import type { LiveProgress } from "../src/types.js";

/** assistant 未コミット（＝初回タスク指示のみ）のセッションを模す。 */
const onlyUserSession = {
  messages: [{ role: "user", content: "全体を調査せよ" }],
} as any;

const emptySession = { messages: [] } as any;

describe("buildRunningProgressBlock: liveProgress から即時進捗", () => {
  it("messages に assistant が無くても currentText（ストリーミング中）でブロックを返す", () => {
    const live: LiveProgress = { currentText: "ソースを確認しています" };
    const out = buildRunningProgressBlock({ session: onlyUserSession, liveProgress: live });
    expect(out).toContain("--- Current Progress (running) ---");
    expect(out).toContain("[Assistant]: ソースを確認しています");
    expect(out).toContain("[User]: 全体を調査せよ");
  });

  it("session 自体が未設定でも liveProgress だけでブロックを返す", () => {
    const out = buildRunningProgressBlock({
      liveProgress: { currentText: "書き出し中" },
    });
    expect(out).toContain("[Assistant]: 書き出し中");
  });

  it("messages 完全空でも recentToolCalls（生成中のツール呼び出し）でブロックを返す", () => {
    const live: LiveProgress = {
      recentToolCalls: [{ name: "bash", input: "command: ls -la src" }],
    };
    const out = buildRunningProgressBlock({ session: emptySession, liveProgress: live });
    expect(out).toContain("--- Current Progress (running) ---");
    expect(out).toContain("[Tool: bash] command: ls -la src");
  });

  it("activeTool（実行中ツール）を [Running Tool] として末尾に載せる", () => {
    const live: LiveProgress = { activeToolName: "bash", activeToolInput: "command: npm test" };
    const out = buildRunningProgressBlock({ session: onlyUserSession, liveProgress: live });
    expect(out).toContain("[Running Tool] bash command: npm test");
  });

  it("currentText + recentToolCalls + activeTool を時系列で合成する", () => {
    const live: LiveProgress = {
      currentText: "まず一覧を確認",
      recentToolCalls: [{ name: "read", input: "path: src/index.ts" }],
      activeToolName: "grep",
      activeToolInput: "pattern: TODO",
    };
    const out = buildRunningProgressBlock({ session: emptySession, liveProgress: live })!;
    const iT = out.indexOf("[Assistant]: まず一覧を確認");
    const iR = out.indexOf("[Tool: read] path: src/index.ts");
    const iRun = out.indexOf("[Running Tool] grep pattern: TODO");
    expect(iT).toBeGreaterThan(-1);
    expect(iR).toBeGreaterThan(iT);
    expect(iRun).toBeGreaterThan(iR);
  });

  it("確定済み messages と liveProgress の両方を載せる（live は末尾）", () => {
    const session = {
      messages: [
        { role: "user", content: "調査せよ" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "確定済みの発言" },
            { type: "toolCall", name: "bash", arguments: { command: "ls" } },
          ],
        },
      ],
    } as any;
    const live: LiveProgress = { currentText: "まだ途中の発言" };
    const out = buildRunningProgressBlock({ session, liveProgress: live })!;
    const iCommit = out.indexOf("[Assistant]: 確定済みの発言");
    const iLive = out.indexOf("[Assistant]: まだ途中の発言");
    expect(iCommit).toBeGreaterThan(-1);
    expect(iLive).toBeGreaterThan(iCommit);
  });

  it("作業痕跡も live も無ければ undefined（従来どおり still-running 文言）", () => {
    expect(buildRunningProgressBlock({ session: onlyUserSession, liveProgress: {} })).toBeUndefined();
    expect(buildRunningProgressBlock({ session: onlyUserSession })).toBeUndefined();
    expect(buildRunningProgressBlock({ session: emptySession })).toBeUndefined();
    expect(buildRunningProgressBlock(undefined)).toBeUndefined();
  });

  it("live の長文にも limit / offset が効く（未指定なら既定行数で畳む）", () => {
    // 60 行のテキスト → 既定 50 行で窓が切り、注記が付く。
    const many = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join("\n");
    const out = buildRunningProgressBlock({ liveProgress: { currentText: many } })!;
    expect(out).toContain(`line-60`);
    expect(out).not.toContain("line-1\n");
    expect(out).toContain(`[Showing lines 11-60 of 60 lines (offset: 1, limit: ${DEFAULT_PROGRESS_LINES})]`);

    // limit:2 → 最新2行のみ。
    const win = buildRunningProgressBlock(
      { liveProgress: { currentText: many } },
      { limit: 2 },
    )!;
    expect(win).toContain("line-59\nline-60");
    expect(win).not.toContain("line-58");
  });
});

describe("createLiveProgressTracker: セッションイベント → liveProgress", () => {
  /** emit は同じ参照を渡すので、最終的な live オブジェクトを返す。 */
  function makeTracker() {
    let captured: LiveProgress | undefined;
    const tracker = createLiveProgressTracker((live) => {
      captured = live;
    });
    return { tracker, get: () => captured! };
  }

  it("text_delta で currentText が累積し、message_end でクリアされる", () => {
    const { tracker, get } = makeTracker();
    tracker.handle({ type: "message_start", message: { role: "assistant" } } as any);
    tracker.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hello " } } as any);
    tracker.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world" } } as any);
    expect(get().currentText).toBe("hello world");

    // コミット（message_end）でクリア → messages 側に載るため重複しない。
    tracker.handle({ type: "message_end", message: { role: "assistant" } } as any);
    expect(get().currentText).toBeUndefined();
    expect(get().recentToolCalls).toBeUndefined();
  });

  it("toolcall_end で recentToolCalls に未コミットのツール呼び出しを積む", () => {
    const { tracker, get } = makeTracker();
    tracker.handle({ type: "message_start", message: { role: "assistant" } } as any);
    tracker.handle({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_end",
        toolCall: { name: "bash", arguments: { command: "ls -la src" } },
      },
    } as any);
    expect(get().recentToolCalls).toEqual([{ name: "bash", input: "command: ls -la src" }]);
    // message_end でクリアされる。
    tracker.handle({ type: "message_end", message: { role: "assistant" } } as any);
    expect(get().recentToolCalls).toBeUndefined();
  });

  it("tool_execution_start/_end で activeTool が設定・解除される", () => {
    const { tracker, get } = makeTracker();
    tracker.handle({ type: "tool_execution_start", toolName: "grep", args: { pattern: "TODO" } } as any);
    expect(get().activeToolName).toBe("grep");
    expect(get().activeToolInput).toBe("pattern: TODO");

    tracker.handle({ type: "tool_execution_end", toolName: "grep" } as any);
    expect(get().activeToolName).toBeUndefined();
    expect(get().activeToolInput).toBeUndefined();
  });

  it("message_start は user メッセージではリセットしない", () => {
    const { tracker, get } = makeTracker();
    tracker.handle({ type: "message_start", message: { role: "assistant" } } as any);
    tracker.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "作業中" } } as any);
    // user メッセージの message_start は assistant の進行中テキストを消さない。
    tracker.handle({ type: "message_start", message: { role: "user", content: "steer" } } as any);
    expect(get().currentText).toBe("作業中");
  });

  it("turn_end で発言・ツール・実行中ツールをすべてクリアする", () => {
    const { tracker, get } = makeTracker();
    tracker.handle({ type: "message_start", message: { role: "assistant" } } as any);
    tracker.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "途中" } } as any);
    tracker.handle({ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } } as any);
    tracker.handle({ type: "turn_end" } as any);
    expect(get().currentText).toBeUndefined();
    expect(get().recentToolCalls).toBeUndefined();
    expect(get().activeToolName).toBeUndefined();
    expect(get().activeToolInput).toBeUndefined();
  });

  it("emit は毎回同一参照を渡す（record がポインタとして保持できる）", () => {
    const refs: LiveProgress[] = [];
    const tracker = createLiveProgressTracker((live) => refs.push(live));
    tracker.handle({ type: "message_start", message: { role: "assistant" } } as any);
    tracker.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } } as any);
    tracker.handle({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" } } as any);
    expect(refs.length).toBeGreaterThanOrEqual(3);
    // すべて同一オブジェクト参照。
    expect(refs.every((r) => r === refs[0])).toBe(true);
    expect(refs[0].currentText).toBe("ab");
  });
});
