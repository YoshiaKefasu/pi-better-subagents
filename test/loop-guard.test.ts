import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  CYCLE_TERMINATE_BLOCKS,
  consumeLoopTermination,
  installLoopGuard,
  LOOP_GUARD_EXEMPT_TOOLS,
  LOOP_TERMINATE_THRESHOLD,
  LOOP_THRESHOLD,
  LoopGuard,
  type LoopVerdict,
  MAX_HISTORY,
  resetLoopGuard,
  SEQUENCE_MAX_PERIOD,
  SEQUENCE_MIN_PERIOD,
  SEQUENCE_REPEATS,
} from "../src/loop-guard.js";

/** Shorthand: observe a `read` on a fixed path, the canonical looping call. */
function read(guard: LoopGuard, path = "a.ts"): LoopVerdict | undefined {
  return guard.observe("read", { path });
}

/** Observe a call `n` times, returning the first block verdict (or undefined). The `fn` closure captures the guard. */
function repeat(fn: () => LoopVerdict | undefined, n: number): LoopVerdict | undefined {
  let last: LoopVerdict | undefined;
  for (let i = 0; i < n; i++) {
    const v = fn();
    if (v) return v;
    last = v;
  }
  return last;
}

/** A minimal session stub exposing only the `agent.beforeToolCall` hook the guard wraps. */
function mockSession(prior?: (name: string, input: unknown) => { block: true; reason: string } | undefined): {
  session: AgentSession;
  calls: () => { name: string; input: unknown }[];
  aborts: () => number;
} {
  const seen: { name: string; input: unknown }[] = [];
  let abortCount = 0;
  const session = {
    agent: {
      beforeToolCall: prior
        ? async (context: { toolCall: { name: string; arguments: unknown } }) => prior(context.toolCall.name, context.toolCall.arguments)
        : undefined,
    },
    // The guard hard-aborts the session when a loop survives its block(s).
    abort: () => {
      abortCount++;
      return Promise.resolve();
    },
  } as unknown as AgentSession;
  return {
    session,
    calls: () => seen,
    aborts: () => abortCount,
  };
}

/** Drive the installed hook directly (the way the agent runtime would). */
async function callHook(
  session: AgentSession,
  name: string,
  input: unknown,
): Promise<{ block: true; reason: string } | undefined> {
  const hook = session.agent.beforeToolCall;
  if (!hook) return undefined;
  return (await hook({ toolCall: { name, arguments: input } } as never, undefined as never)) as
    | { block: true; reason: string }
    | undefined;
}

describe("LoopGuard — single-call streak", () => {
  it(`allows the same call up to ${LOOP_THRESHOLD - 1} times`, () => {
    const guard = new LoopGuard();
    expect(read(guard)).toBeUndefined();
    expect(read(guard)).toBeUndefined();
    expect(read(guard)).toBeUndefined();
  });

  it(`blocks on the ${LOOP_THRESHOLD}th identical call`, () => {
    const guard = new LoopGuard();
    read(guard);
    read(guard);
    read(guard);
    const verdict = read(guard);
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).toContain("【⚠️ループ検知】");
  });

  it("does not count a changed argument as part of the streak", () => {
    const guard = new LoopGuard();
    read(guard, "a.ts");
    read(guard, "a.ts");
    read(guard, "a.ts");
    // A different file is a different fingerprint — exploration, not a loop.
    expect(read(guard, "b.ts")).toBeUndefined();
  });

  it("treats reordered object keys as the same call", () => {
    const guard = new LoopGuard();
    guard.observe("read", { path: "a.ts", limit: 10 });
    guard.observe("read", { limit: 10, path: "a.ts" });
    guard.observe("read", { path: "a.ts", limit: 10 });
    // 4th call with the same logical args (order-independent) trips the streak.
    const verdict = guard.observe("read", { limit: 10, path: "a.ts" });
    expect(verdict?.block).toBe(true);
  });

  it("resets the streak after a different call intervenes", () => {
    const guard = new LoopGuard();
    read(guard);
    read(guard);
    read(guard);
    read(guard, "other.ts"); // breaks the streak
    expect(read(guard, "a.ts")).toBeUndefined();
    expect(read(guard, "a.ts")).toBeUndefined();
  });
});

describe("LoopGuard — forced termination (streak survives its blocks)", () => {
  it(`blocks (no abort) on the ${LOOP_THRESHOLD}th and ${LOOP_THRESHOLD + 1}th identical call`, () => {
    const guard = new LoopGuard();
    read(guard);
    read(guard);
    read(guard); // 3 — still allowed
    // 4th and 5th: block only, no terminate flag.
    const fourth = read(guard);
    expect(fourth?.block).toBe(true);
    expect(fourth?.terminate).toBeUndefined();
    const fifth = read(guard);
    expect(fifth?.block).toBe(true);
    expect(fifth?.terminate).toBeUndefined();
  });

  it(`hard-terminates on the ${LOOP_TERMINATE_THRESHOLD}th identical call`, () => {
    const guard = new LoopGuard();
    for (let i = 0; i < LOOP_TERMINATE_THRESHOLD - 1; i++) read(guard);
    const sixth = read(guard);
    expect(sixth?.block).toBe(true);
    expect(sixth?.terminate).toBe(true);
    expect(sixth?.reason).toContain("強制終了");
  });

  it("aborts the session and stages a parent report on the terminating call", async () => {
    const { session, aborts } = mockSession();
    installLoopGuard(session, true);
    // 1..3 pass, 4..5 block (no abort yet).
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) {
      await expect(callHook(session, "read", { path: "a.ts" })).resolves.toBeUndefined();
    }
    for (let i = 0; i < 2; i++) {
      await expect(callHook(session, "read", { path: "a.ts" })).resolves.toMatchObject({ block: true });
    }
    expect(aborts()).toBe(0);
    // 6th: block AND abort.
    const sixth = await callHook(session, "read", { path: "a.ts" });
    expect(sixth?.block).toBe(true);
    expect(aborts()).toBe(1);
    // The parent report is staged for the runner to pick up.
    expect(consumeLoopTermination(session)).toBeDefined();
    // One-shot: a second read returns nothing.
    expect(consumeLoopTermination(session)).toBeUndefined();
  });

  it("does not abort on a block-only call (4th/5th)", async () => {
    const { session, aborts } = mockSession();
    installLoopGuard(session, true);
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) await callHook(session, "read", { path: "a.ts" });
    await callHook(session, "read", { path: "a.ts" }); // 4th — block only
    await callHook(session, "read", { path: "a.ts" }); // 5th — block only
    expect(aborts()).toBe(0);
    expect(consumeLoopTermination(session)).toBeUndefined();
  });

  // Regression: a real run kept hammering the same `bash` call 60+ times PAST
  // the terminate threshold. `session.abort()` is fire-and-forget, so the
  // model squeezed in more turns before the abort landed. The latch must
  // refuse every call after the terminating one — unconditionally.
  it("refuses every call after the terminating one (double lock)", async () => {
    const guard = new LoopGuard();
    for (let i = 0; i < LOOP_TERMINATE_THRESHOLD - 1; i++) read(guard);
    const sixth = read(guard);
    expect(sixth?.terminate).toBe(true);
    // Turns 7..N (however many slip through before abort lands) all block.
    for (let i = 0; i < 60; i++) {
      const v = read(guard);
      expect(v?.block).toBe(true);
      expect(v?.terminate).toBe(true);
    }
  });

  it("keeps refusing after terminate even when the tool or args change", async () => {
    const guard = new LoopGuard();
    for (let i = 0; i < LOOP_TERMINATE_THRESHOLD - 1; i++) read(guard);
    expect(read(guard)?.terminate).toBe(true);
    // Switching tools/args cannot reset the latch.
    expect(guard.observe("bash", { command: "ls" })?.block).toBe(true);
    expect(guard.observe("read", { path: "totally-different.ts" })?.block).toBe(true);
  });
});

describe("LoopGuard — repeating-sequence cycle", () => {
  it(`blocks a period-2 cycle after ${SEQUENCE_REPEATS} full cycles`, () => {
    const guard = new LoopGuard();
    // A B A B A B — 6 calls = 3 cycles of period 2.
    const seq = () => {
      read(guard, "a.ts");
      return read(guard, "b.ts");
    };
    const verdict = repeat(seq, 3);
    expect(verdict?.block).toBe(true);
    expect(verdict?.reason).toContain("【⚠️ループ検知】");
  });

  it("does not block an incomplete period-2 cycle", () => {
    const guard = new LoopGuard();
    // A B A B A — 5 calls = 2.5 cycles, one short.
    read(guard, "a.ts");
    read(guard, "b.ts");
    read(guard, "a.ts");
    read(guard, "b.ts");
    expect(read(guard, "a.ts")).toBeUndefined();
  });

  it("blocks a period-3 cycle", () => {
    const guard = new LoopGuard();
    const seq = () => {
      read(guard, "a.ts");
      read(guard, "b.ts");
      return read(guard, "c.ts");
    };
    const verdict = repeat(seq, SEQUENCE_REPEATS);
    expect(verdict?.block).toBe(true);
  });

  it(`blocks a cycle at the longest considered period (${SEQUENCE_MAX_PERIOD})`, () => {
    const guard = new LoopGuard();
    const paths = Array.from({ length: SEQUENCE_MAX_PERIOD }, (_, i) => `f${i}.ts`);
    const verdict = repeat(() => {
      // Return the last call's verdict so the detector's block surfaces.
      let v: LoopVerdict | undefined;
      for (const p of paths) v = read(guard, p);
      return v;
    }, SEQUENCE_REPEATS);
    expect(verdict?.block).toBe(true);
  });

  it(`ignores a cycle longer than the max period (${SEQUENCE_MAX_PERIOD})`, () => {
    const guard = new LoopGuard();
    const period = SEQUENCE_MAX_PERIOD + 1;
    const paths = Array.from({ length: period }, (_, i) => `f${i}.ts`);
    // 3 full cycles of a period-9 sequence — beyond the detector's window.
    const verdict = repeat(() => {
      let v: LoopVerdict | undefined;
      for (const p of paths) v = read(guard, p);
      return v;
    }, SEQUENCE_REPEATS);
    expect(verdict).toBeUndefined();
  });

  it("reports the smallest period when a sequence has multiple periods", () => {
    const guard = new LoopGuard();
    // A B A B … is period 2, even though a longer window could read as period 4.
    const verdict = repeat(() => {
      read(guard, "a.ts");
      return read(guard, "b.ts");
    }, SEQUENCE_REPEATS);
    expect(verdict?.reason).toContain("周期 2");
  });

  it(`hard-terminates a cycle that keeps cycling after its block (${CYCLE_TERMINATE_BLOCKS} consecutive firings)`, () => {
    const guard = new LoopGuard();
    // 3 cycles (6 calls) trip the first block; keep cycling — the detector
    // re-fires each subsequent call until it escalates to a termination.
    let fired: LoopVerdict | undefined;
    for (let i = 0; i < 20; i++) {
      read(guard, "a.ts");
      const v = read(guard, "b.ts");
      if (v?.terminate) {
        fired = v;
        break;
      }
    }
    expect(fired?.terminate).toBe(true);
    expect(fired?.reason).toContain("強制終了");
  });

  it("does not terminate a cycle on its first block", () => {
    const guard = new LoopGuard();
    // Exactly 3 cycles — the first block, which is block-only (no terminate).
    const seq = () => {
      read(guard, "a.ts");
      return read(guard, "b.ts");
    };
    const verdict = repeat(seq, SEQUENCE_REPEATS);
    expect(verdict?.block).toBe(true);
    expect(verdict?.terminate).toBeUndefined();
  });
});

describe("LoopGuard — exempt tools", () => {
  it("never blocks the exempt tool itself, even on a long streak", () => {
    const guard = new LoopGuard();
    const poll = () => guard.observe("get_subagent_result", { agent_id: "x" });
    expect(LOOP_GUARD_EXEMPT_TOOLS.has("get_subagent_result")).toBe(true);
    // Far more than LOOP_THRESHOLD polls — all pass.
    expect(repeat(poll, LOOP_THRESHOLD + 4)).toBeUndefined();
  });

  it("still records exempt calls, so a cycle around them is caught", () => {
    const guard = new LoopGuard();
    // read → poll → read → poll → read → poll → read: the read cycle trips.
    const verdict = repeat(() => {
      guard.observe("get_subagent_result", { agent_id: "x" });
      return read(guard, "a.ts");
    }, 4);
    expect(verdict?.block).toBe(true);
  });
});

describe("LoopGuard — history cap", () => {
  it("keeps history bounded at MAX_HISTORY", () => {
    const guard = new LoopGuard();
    // Enough distinct calls to overflow the ring buffer; must not throw.
    for (let i = 0; i < MAX_HISTORY + 20; i++) {
      guard.observe("read", { path: `f${i}.ts` });
    }
    // And the guard still works afterwards.
    expect(read(guard, "a.ts")).toBeUndefined();
  });
});

describe("installLoopGuard", () => {
  it("passes through when the prior hook allows and counts the call", async () => {
    const { session } = mockSession();
    installLoopGuard(session, true);
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) {
      await expect(callHook(session, "read", { path: "a.ts" })).resolves.toBeUndefined();
    }
    await expect(callHook(session, "read", { path: "a.ts" })).resolves.toMatchObject({ block: true });
  });

  it("does not count calls the prior hook blocked", async () => {
    const { session } = mockSession(() => ({ block: true, reason: "out of scope" }));
    installLoopGuard(session, true);
    // Every call is refused by the prior hook, so the guard never sees a pass.
    for (let i = 0; i < LOOP_THRESHOLD + 2; i++) {
      const v = await callHook(session, "read", { path: "a.ts" });
      expect(v?.reason).toBe("out of scope");
    }
  });

  it("returns the prior hook's block without recording the call", async () => {
    let priorCalls = 0;
    const { session } = mockSession(() => {
      priorCalls++;
      return priorCalls <= 3 ? undefined : { block: true, reason: "prior block" };
    });
    installLoopGuard(session, true);
    for (let i = 0; i < 3; i++) await callHook(session, "read", { path: "a.ts" });
    const v = await callHook(session, "read", { path: "a.ts" });
    expect(v?.reason).toBe("prior block");
  });

  it("is a no-op when disabled", async () => {
    const { session } = mockSession();
    installLoopGuard(session, false);
    // Without the guard, the same call never blocks no matter how many times.
    for (let i = 0; i < LOOP_THRESHOLD + 4; i++) {
      await expect(callHook(session, "read", { path: "a.ts" })).resolves.toBeUndefined();
    }
  });

  it("shares one guard across calls for the same session (streak persists)", async () => {
    const { session } = mockSession();
    installLoopGuard(session, true);
    // Two separate hook invocations of the same session advance one streak.
    await callHook(session, "read", { path: "a.ts" });
    await callHook(session, "read", { path: "a.ts" });
    await callHook(session, "read", { path: "a.ts" });
    await expect(callHook(session, "read", { path: "a.ts" })).resolves.toMatchObject({ block: true });
  });
});

describe("resetLoopGuard", () => {
  it("clears the streak so a resumed session starts fresh", async () => {
    const { session } = mockSession();
    installLoopGuard(session, true);
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) await callHook(session, "read", { path: "a.ts" });
    resetLoopGuard(session);
    // After reset, it takes a full LOOP_THRESHOLD again to block.
    for (let i = 0; i < LOOP_THRESHOLD - 1; i++) {
      await expect(callHook(session, "read", { path: "a.ts" })).resolves.toBeUndefined();
    }
    await expect(callHook(session, "read", { path: "a.ts" })).resolves.toMatchObject({ block: true });
  });

  it("clears cycle history so a stale sequence cannot block", async () => {
    const guard = new LoopGuard();
    read(guard, "a.ts");
    read(guard, "b.ts");
    read(guard, "a.ts");
    read(guard, "b.ts");
    read(guard, "a.ts");
    guard.reset();
    // One more B is no longer a completed cycle — history was wiped.
    expect(read(guard, "b.ts")).toBeUndefined();
  });
});

describe("constants", () => {
  it("exposes the documented thresholds", () => {
    expect(LOOP_THRESHOLD).toBe(4);
    expect(LOOP_TERMINATE_THRESHOLD).toBe(6);
    expect(SEQUENCE_MIN_PERIOD).toBe(2);
    expect(SEQUENCE_MAX_PERIOD).toBe(8);
    expect(SEQUENCE_REPEATS).toBe(3);
    expect(MAX_HISTORY).toBe(64);
  });
});
