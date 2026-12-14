import { readFileSync } from "node:fs";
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
  TARGET_REPEAT_BLOCK,
  TARGET_REPEAT_TERMINATE,
  TARGET_WINDOW,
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
  expect(TARGET_REPEAT_BLOCK).toBe(12);
  expect(TARGET_REPEAT_TERMINATE).toBe(15);
  // The block must fire before the terminate, or the model never gets a chance
  // to change course.
  expect(TARGET_REPEAT_BLOCK).toBeLessThan(TARGET_REPEAT_TERMINATE);
  });
});

describe("LoopGuard — same target, changing arguments", () => {
  /** The screenshot case: one file grepped with a new `pattern` every turn. */
  const grepSamePath = (guard: LoopGuard, i: number): LoopVerdict | undefined =>
    guard.observe("grep", { path: "src/renderer/win32/candidate_like_box.h", pattern: `symbol_${i}` });

  it(`allows ${TARGET_REPEAT_BLOCK - 1} different-argument calls on one target`, () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(grepSamePath(guard, i)).toBeUndefined();
    }
  });

  it(`blocks on the ${TARGET_REPEAT_BLOCK}th call on the same target`, () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) grepSamePath(guard, i);
    const v = grepSamePath(guard, TARGET_REPEAT_BLOCK);
    expect(v?.block).toBe(true);
    expect(v?.reason).toContain("同じ対象");
    expect(v?.terminate).toBeUndefined();
  });

  it(`hard-terminates on the ${TARGET_REPEAT_TERMINATE}th call on the same target`, () => {
    const guard = new LoopGuard();
    let terminate: LoopVerdict | undefined;
    for (let i = 0; i < TARGET_REPEAT_TERMINATE; i++) {
      const v = grepSamePath(guard, i);
      if (v?.terminate) terminate = v;
    }
    expect(terminate?.terminate).toBe(true);
    expect(terminate?.terminationInfo?.count).toBe(TARGET_REPEAT_TERMINATE);
  });

  it("does not accumulate across different targets (varied exploration)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK * 2; i++) {
      expect(guard.observe("grep", { path: `file_${i}.ts`, pattern: "x" })).toBeUndefined();
    }
  });

  it("does not reset on a single unrelated call (window, not streak)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) grepSamePath(guard, i);
    // One stray call must not erase the evidence — that is exactly how the real
    // dead end stayed invisible.
    guard.observe("bash", { command: "echo hi" });
    expect(grepSamePath(guard, 99)?.block).toBe(true);
  });

  it("lets old calls age out of the window", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) grepSamePath(guard, i);
    // Push the earlier greps past the window with other *targeted* work.
    for (let i = 0; i < TARGET_WINDOW; i++) {
      guard.observe("read", { path: `other_${i}.ts` });
    }
    expect(grepSamePath(guard, 99)).toBeUndefined();
  });

  it("applies to any tool, not a fixed name list (edit on one file is counted)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(guard.observe("edit", { path: "a.ts", oldText: `a${i}`, newText: `b${i}` })).toBeUndefined();
    }
    expect(guard.observe("edit", { path: "a.ts", oldText: "x", newText: "y" })?.block).toBe(true);
  });

  it("catches MCP tools without knowing their names (path arg)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(
        guard.observe("mcp__fs__read_multiple_files", { path: "src/app.ts", query: `q${i}` }),
      ).toBeUndefined();
    }
    expect(
      guard.observe("mcp__fs__read_multiple_files", { path: "src/app.ts", query: "last" })?.block,
    ).toBe(true);
  });

  it("catches MCP tools whose locator sits in a nested object", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(
        guard.observe("mcp__ctx7__query_docs", { request: { library: "react", file_path: "docs.md", n: i } }),
      ).toBeUndefined();
    }
    expect(
      guard.observe("mcp__ctx7__query_docs", { request: { library: "vue", file_path: "docs.md", n: 99 } })?.block,
    ).toBe(true);
  });

  it("catches a locator given only as a path-like value under a generic key", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(guard.observe("custom_tool", { arg: "src/deep/file.ts", extra: i })).toBeUndefined();
    }
    expect(guard.observe("custom_tool", { arg: "src/deep/file.ts", extra: 99 })?.block).toBe(true);
  });

  it("counts read on one file with a shifting offset as the same target", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(guard.observe("read", { path: "big.ts", offset: i * 100, limit: 100 })).toBeUndefined();
    }
    expect(guard.observe("read", { path: "big.ts", offset: 9999, limit: 100 })?.block).toBe(true);
  });

  it("reset clears the target streak", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) grepSamePath(guard, i);
    guard.reset();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(grepSamePath(guard, i)).toBeUndefined();
    }
  });
});

describe("installLoopGuard — E2E: the 1,600-grep dead end", () => {
  it("blocks then aborts a run that greps one file with a new pattern every turn", async () => {
    const { session, aborts } = mockSession();
    installLoopGuard(session, true);

    let firstBlockAt = 0;
    for (let i = 1; i <= TARGET_REPEAT_TERMINATE; i++) {
      const v = await callHook(session, "grep", {
        path: "src/renderer/win32/candidate_like_box.h",
        pattern: `symbol_${i}`,
      });
      if (v?.block && firstBlockAt === 0) firstBlockAt = i;
    }

    // Blocked exactly at the coarse threshold, aborted at the terminate one.
    expect(firstBlockAt).toBe(TARGET_REPEAT_BLOCK);
    expect(aborts()).toBe(1);

    // The parent-facing facts were staged for the runner to report.
    const info = consumeLoopTermination(session);
    expect(info?.count).toBe(TARGET_REPEAT_TERMINATE);
    expect(info?.detail).toContain("同じ対象");
  });

  it("never blocks a run that explores many different files", async () => {
    const { session, aborts } = mockSession();
    installLoopGuard(session, true);
    for (let i = 0; i < 60; i++) {
      await expect(callHook(session, "grep", { path: `src/file_${i}.ts`, pattern: "x" })).resolves.toBeUndefined();
    }
    expect(aborts()).toBe(0);
  });
});

describe("LoopGuard — locator precision (false-positive guards)", () => {
  it("ignores payload keys that merely contain a locator token (profileId)", () => {
    const guard = new LoopGuard();
    // `profileId` must not read as `profile` + locator; every sql differs.
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 3; i++) {
      expect(guard.observe("db_query", { profileId: "user-42", sql: `select ${i}` })).toBeUndefined();
    }
  });

  it("ignores fileContent / sourceCode (payload, not a place)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 3; i++) {
      expect(guard.observe("write", { fileContent: "x", sourceCode: "y", n: i })).toBeUndefined();
    }
  });

  it("still counts filePath (locator token, no payload token)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(guard.observe("tool", { filePath: "a.ts", n: i })).toBeUndefined();
    }
    expect(guard.observe("tool", { filePath: "a.ts", n: 99 })?.block).toBe(true);
  });

  it("does not file a cwd-only bash call under the directory (varied commands stay free)", () => {
    const guard = new LoopGuard();
    const commands = [
      "git status",
      "git log --oneline -5",
      "git diff",
      "git show HEAD",
      "git blame a.ts",
      "git branch -a",
      "git tag",
      "git remote -v",
      "git stash list",
      "git fetch",
      "git gc",
      "git fsck",
      "git reflog",
      "git shortlog -sn",
      "git count-objects -v",
    ];
    for (const command of commands) {
      expect(guard.observe("bash", { command, cwd: "/repo" })).toBeUndefined();
    }
  });

  it("does not treat a version or decimal as a locator", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 3; i++) {
      expect(guard.observe("deploy", { version: "1.5", attempt: i })).toBeUndefined();
      expect(guard.observe("deploy", { version: "v1.2", attempt: i })).toBeUndefined();
    }
  });

  it("normalizes separators so src\\a.ts and src/a.ts are one target", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
      expect(guard.observe("read", { path: i % 2 === 0 ? "src\\a.ts" : "src/a.ts", offset: i })).toBeUndefined();
    }
    expect(guard.observe("read", { path: "src/a.ts", offset: 999 })?.block).toBe(true);
  });

  it("does not let exempt polling prime the target streak", async () => {
    const { session } = mockSession();
    installLoopGuard(session, true);
    // A long wait loop on one result path must not arm a block for the real call.
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 5; i++) {
      await expect(
        callHook(session, "get_subagent_result", { resultPath: "out.txt", attempt: i }),
      ).resolves.toBeUndefined();
    }
    expect(await callHook(session, "grep", { path: "out.txt", pattern: "first" })).toBeUndefined();
  });

  it("prefers a keyed locator over a value that merely looks like a path", () => {
    const guard = new LoopGuard();
    // Two different files but the same command-shaped payload: the paths win,
    // so this is varied work, not a dead end.
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 3; i++) {
      expect(guard.observe("run", { command: "cd /repo && npm test", path: `src/f${i}.ts` })).toBeUndefined();
    }
  });
});

describe("LoopGuard — compound locator keys (soft payload tokens)", () => {
  const cases: [string, string][] = [
    ["sourcePath", "docs"],
    ["fileName", "docs"],
    ["file_name", "docs"],
    ["pattern_path", "docs"],
    ["queryPath", "docs"],
  ];

  for (const [key, value] of cases) {
    it(`treats ${key} as a locator even when the value is not path-shaped`, () => {
      const guard = new LoopGuard();
      for (let i = 0; i < TARGET_REPEAT_BLOCK - 1; i++) {
        expect(guard.observe("search", { [key]: value, query: `q${i}` })).toBeUndefined();
      }
      expect(guard.observe("search", { [key]: value, query: "last" })?.block).toBe(true);
    });
  }

  it("still ignores a soft payload token used on its own (query / name)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 3; i++) {
      expect(guard.observe("search", { query: "react hooks", page: i })).toBeUndefined();
      expect(guard.observe("lookup", { name: "react", page: i })).toBeUndefined();
    }
  });

  it("still ignores hard payload tokens inside compounds (fileContent / sourceCode)", () => {
    const guard = new LoopGuard();
    for (let i = 0; i < TARGET_REPEAT_TERMINATE + 3; i++) {
      expect(guard.observe("write", { fileContent: "x", sourceCode: "y", n: i })).toBeUndefined();
    }
  });
});

describe("installLoopGuard — E2E: the real 1,600-grep shape (4 parallel greps per turn)", () => {
  const FILE = "src/renderer/win32/candidate_like_box.h";
  const DIR = "src/renderer/win32";

  /** One model turn: four parallel greps on the same file, new pattern each. */
  const turn = (session: AgentSession, t: number, dirFirst = false) => {
    const calls: Promise<{ block: true; reason: string } | undefined>[] = [];
    for (let k = 0; k < 4; k++) {
      const path = dirFirst && k === 0 ? DIR : FILE;
      calls.push(callHook(session, "grep", { path, pattern: `sym_${t}_${k}` }));
    }
    return Promise.all(calls);
  };

  it("blocks by the third turn and aborts by the fourth, even with a stray directory grep", async () => {
    const { session, aborts } = mockSession();
    installLoopGuard(session, true);

    const blockedAt: number[] = [];
    let aborted = false;
    for (let t = 0; t < 6 && !aborted; t++) {
      // Every other turn sends one call to the parent directory instead of the
      // file — the real run did exactly this, and it is what reset the old
      // consecutive counter to zero.
      const results = await turn(session, t, t % 2 === 1);
      results.forEach((r, k) => {
        if (r?.block) blockedAt.push(t * 4 + k);
      });
      if (aborts() > 0) aborted = true;
    }

    expect(blockedAt.length).toBeGreaterThan(0);
    expect(aborts()).toBe(1);
    const info = consumeLoopTermination(session);
    expect(info?.detail).toContain("直近");
  });

  it("still allows 4-per-turn work spread across many different files", async () => {
    const { session, aborts } = mockSession();
    installLoopGuard(session, true);
    for (let t = 0; t < 8; t++) {
      const results = await Promise.all(
        [0, 1, 2, 3].map(k => callHook(session, "grep", { path: `src/m${t}_${k}.ts`, pattern: "x" })),
      );
      expect(results.every(r => r === undefined)).toBe(true);
    }
    expect(aborts()).toBe(0);
  });
});

describe("LoopGuard — replay of the real 1,657-call dead end", () => {
  // Extracted from subagent session 01a26f80 (executor-5, JustType, 2026-12-13):
  // 1,584 greps, 1,415 of them on src/renderer/win32/candidate_like_box.h, with
  // the pattern changed every turn and the parent directory mixed in every few
  // turns. This is the shape that ran for 7,065 s and 3.9M tokens.
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/loop-real-180-calls.json", import.meta.url), "utf8"),
  ) as { calls: { name: string; arguments: unknown }[] };

  /** Replay the recorded calls through one guard, reporting where it first fires. */
  function replay(calls: { name: string; arguments: unknown }[]): {
    firstBlock: number;
    firstTerminate: number;
  } {
    const guard = new LoopGuard();
    let firstBlock = -1;
    let firstTerminate = -1;
    for (let i = 0; i < calls.length; i++) {
      const v = guard.observe(calls[i].name, calls[i].arguments);
      if (v?.block && firstBlock === -1) firstBlock = i + 1;
      if (v?.terminate && firstTerminate === -1) {
        firstTerminate = i + 1;
        break;
      }
    }
    return { firstBlock, firstTerminate };
  }

  it("stops the real run within the first 200 calls instead of 1,657", () => {
    const { firstBlock, firstTerminate } = replay(fixture.calls);
    // The recorded run burned 1,657 calls; the guard must cut it far earlier.
    expect(firstBlock).toBeGreaterThan(0);
    expect(firstBlock).toBeLessThanOrEqual(200);
    expect(firstTerminate).toBeGreaterThan(firstBlock);
    expect(firstTerminate).toBeLessThanOrEqual(210);
  });

  it("does not fire on the same run with the targets shuffled (no dead end)", () => {
    // Same call shapes, but every call aims at a different file: this is the
    // exploration the guard must never punish.
    const scattered = fixture.calls.map((call, i) => ({
      name: call.name,
      arguments: { path: `src/renderer/win32/file_${i}.h`, pattern: `p${i}` },
    }));
    expect(replay(scattered).firstBlock).toBe(-1);
  });
});
