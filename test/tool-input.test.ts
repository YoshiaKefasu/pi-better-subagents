import { describe, expect, it } from "vitest";
import { describeToolInput } from "../src/tool-input.js";

describe("describeToolInput", () => {
  it("prefers well-known keys in order (command > path > pattern)", () => {
    expect(describeToolInput({ command: "ls -la", path: "/tmp" })).toBe("command: ls -la");
    expect(describeToolInput({ path: "/tmp/a.ts", pattern: "*.ts" })).toBe("path: /tmp/a.ts");
    expect(describeToolInput({ pattern: "**/*.md" })).toBe("pattern: **/*.md");
  });

  it("collapses newlines so the summary stays one line", () => {
    expect(describeToolInput({ command: "echo a\necho b" })).toBe("command: echo a echo b");
  });

  it("clips values past 120 chars", () => {
    const out = describeToolInput({ command: "x".repeat(200) });
    expect(out).toBe(`command: ${"x".repeat(120)}...`);
  });

  it("falls back to a clipped JSON snippet for unknown keys", () => {
    expect(describeToolInput({ foo: "bar" })).toBe('{"foo":"bar"}');
    const long = describeToolInput({ foo: "x".repeat(300) });
    expect(long!.length).toBe(123); // 120 chars + "..."
    expect(long!.startsWith('{"foo":"')).toBe(true);
  });

  it("returns undefined for empty / absent arguments", () => {
    expect(describeToolInput(undefined)).toBeUndefined();
    expect(describeToolInput(null)).toBeUndefined();
    expect(describeToolInput("string")).toBeUndefined();
    expect(describeToolInput({})).toBeUndefined();
    // A known key that is blank matches no summary line — the JSON fallback
    // still reports the object rather than pretending there were no args.
    expect(describeToolInput({ command: "   " })).toBe('{"command":"   "}');
  });
});
