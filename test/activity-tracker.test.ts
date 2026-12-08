/**
 * `createActivityTracker` transition + repaint wiring.
 *
 * The tracker is the single source of the `AgentActivity` state that the widget
 * and the conversation viewer render, so a stale `responseText` from an earlier
 * turn can permanently mask the next turn's reasoning stream (the visible bug:
 * a bare "thinking…" row that never shows the streaming reasoning tail).
 * These tests pin the specific transitions and the per-delta repaint hook.
 */
import { describe, expect, it, vi } from "vitest";
import { createActivityTracker } from "../src/index.js";
import { describeActivity } from "../src/ui/agent-widget.js";

describe("createActivityTracker transitions", () => {
  it("clears responseText on thinking_delta, so a new turn's reasoning is live", () => {
    const { state, callbacks } = createActivityTracker();

    // Turn 1: a short visible answer streamed before a tool call.
    callbacks.onTextDelta?.("確認", "確認します");
    expect(state.responseText).toBe("確認します");
    expect(describeActivity(state.activeTools, state.responseText, state.thinkingText)).toBe("確認します");

    // Turn 2: a tool ran, then the model started reasoning again. The stale
    // response must not mask the fresh thinking stream.
    callbacks.onToolActivity?.({ type: "start", toolName: "read" });
    expect(state.responseText).toBe("");
    expect(state.thinkingText).toBe("");

    callbacks.onThinkingDelta?.("let me ", "let me check the file");
    expect(state.thinkingText).toBe("let me check the file");
    expect(state.responseText).toBe("");
    // While the tool is still up, its name leads the line (priority order in
    // `describeActivity`) — but the stale response is what must be gone, so
    // nothing old can resurface once the tool window ends.
    expect(describeActivity(state.activeTools, state.responseText, state.thinkingText)).toContain("read");

    callbacks.onToolActivity?.({ type: "end", toolName: "read" });
    expect(describeActivity(state.activeTools, state.responseText, state.thinkingText)).toBe("let me check the file");
  });

  it("drops back to the thinking tail after the tool window ends", () => {
    const { state, callbacks } = createActivityTracker();

    callbacks.onTextDelta?.("done", "done");
    callbacks.onToolActivity?.({ type: "start", toolName: "edit" });
    callbacks.onToolActivity?.({ type: "end", toolName: "edit" });
    callbacks.onThinkingDelta?.("now ", "now wrapping up");

    expect(state.activeTools.size).toBe(0);
    expect(describeActivity(state.activeTools, state.responseText, state.thinkingText)).toBe("now wrapping up");
  });

  it("switches from thinking to the response line as soon as text streams", () => {
    const { state, callbacks } = createActivityTracker();

    callbacks.onThinkingDelta?.("hmm ", "hmm let me think");
    expect(describeActivity(state.activeTools, state.responseText, state.thinkingText)).toBe("hmm let me think");

    callbacks.onTextDelta?.("Here is ", "Here is the answer");
    expect(state.responseText).toBe("Here is the answer");
    expect(state.thinkingText).toBe("");
    expect(describeActivity(state.activeTools, state.responseText, state.thinkingText)).toBe("Here is the answer");
  });

  it("keeps tool names dominant while a tool is active, regardless of streamed text", () => {
    const { state, callbacks } = createActivityTracker();

    callbacks.onToolActivity?.({ type: "start", toolName: "read" });
    // Stale text from before the call must not surface over the tool.
    callbacks.onTextDelta?.("leftover", "leftover");

    const line = describeActivity(state.activeTools, state.responseText, state.thinkingText);
    expect(line).toContain("read");
  });
});

describe("createActivityTracker onStreamUpdate wiring", () => {
  it("fires the repaint hook on every streaming callback", () => {
    const onStreamUpdate = vi.fn();
    const { callbacks } = createActivityTracker(undefined, onStreamUpdate);

    callbacks.onThinkingDelta?.("a", "a");
    expect(onStreamUpdate).toHaveBeenCalledTimes(1);
    callbacks.onTextDelta?.("b", "b");
    expect(onStreamUpdate).toHaveBeenCalledTimes(2);
    callbacks.onToolActivity?.({ type: "start", toolName: "read" });
    expect(onStreamUpdate).toHaveBeenCalledTimes(3);
    callbacks.onTurnEnd?.(2);
    expect(onStreamUpdate).toHaveBeenCalledTimes(4);
  });

  it("is a safe no-op when no repaint hook is supplied", () => {
    const { callbacks } = createActivityTracker();
    expect(() => {
      callbacks.onThinkingDelta?.("a", "a");
      callbacks.onTextDelta?.("b", "b");
      callbacks.onToolActivity?.({ type: "start", toolName: "read" });
      callbacks.onTurnEnd?.(2);
    }).not.toThrow();
  });
});
