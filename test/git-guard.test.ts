import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkGitCommand,
  findBlockedGitCall,
  GIT_BLOCK_REASON,
  GIT_GUARD_TOOLS,
  GIT_READ_SUBCOMMANDS,
  type GitVerdict,
  grantGitAllowance,
  installGitGuard,
  isReadOnlyGitCall,
  splitCommandSegments,
} from "../src/git-guard.js";
import { isGitProtectionEnabled, setGitProtectionEnabled } from "../src/settings.js";

/** Assert a command is refused; returns the verdict for reason assertions. */
function expectBlocked(command: string, tool = "bash"): GitVerdict {
  const verdict = checkGitCommand(tool, { command });
  if (!verdict) throw new Error(`expected BLOCKED, got allowed: ${command}`);
  return verdict;
}

/** Assert a command runs. */
function expectAllowed(command: string, tool = "bash"): void {
  const verdict = checkGitCommand(tool, { command });
  if (verdict) throw new Error(`expected ALLOWED, got blocked: ${command} (${verdict.reason})`);
}

/** A minimal session stub exposing only the `agent.beforeToolCall` hook the guard wraps. */
function mockSession(prior?: (name: string, input: unknown) => { block: true; reason: string } | undefined): {
  session: AgentSession;
  calls: () => { name: string; input: unknown }[];
} {
  const seen: { name: string; input: unknown }[] = [];
  const session = {
    agent: {
      beforeToolCall: prior
        ? async (context: { toolCall: { name: string; arguments: unknown } }) => {
            seen.push({ name: context.toolCall.name, input: context.toolCall.arguments });
            return prior(context.toolCall.name, context.toolCall.arguments);
          }
        : undefined,
    },
  } as unknown as AgentSession;
  return { session, calls: () => seen };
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

describe("git guard — reads are allowed", () => {
  const ALLOWED = [
    "git status",
    "git status --porcelain",
    "git diff",
    "git diff --stat HEAD~1",
    "git diff --name-only",
    "git log --oneline -5",
    "git log --graph --all",
    "git show HEAD",
    "git show --stat HEAD~2",
    "git rev-parse HEAD",
    "git rev-parse --abbrev-ref HEAD",
    "git describe --tags --always",
    // Listing spellings of branch / remote / tag.
    "git branch",
    "git branch -a",
    "git branch -v",
    "git branch -vv",
    "git branch -r",
    "git branch --list 'feat/*'",
    "git branch --show-current",
    "git remote -v",
    "git remote show origin",
    "git tag -l",
    "git tag -l 'v1.*'",
    "git tag",
    // Global options and harmless prefixes.
    "git -C repo status",
    "git --no-pager log -1",
    "git -c core.pager=cat log -1",
    "FOO=1 git log -1",
    "sudo git status",
    "git --version",
    // Composed but still read-only.
    "cd repo && git status",
    "git status | head -20",
    "git log -1 && git diff",
    "bash -c \"git status\"",
    "powershell -Command \"git log -1\"",
  ];

  for (const command of ALLOWED) {
    it(`allows: ${command}`, () => {
      expectAllowed(command);
    });
  }

  it("allows the same read commands through the powershell tool", () => {
    expectAllowed("git status", "powershell");
    expectAllowed("git diff --stat", "powershell");
  });
});

describe("git guard — writes and destroys are blocked", () => {
  const BLOCKED = [
    "git commit",
    "git commit -m \"x\"",
    "git commit --amend",
    "git push",
    "git push origin main",
    "git push --force",
    "git pull",
    "git fetch",
    "git reset --hard",
    "git reset --soft HEAD~1",
    "git restore .",
    "git restore --staged src/a.ts",
    "git checkout .",
    "git checkout -- .",
    "git checkout -b feat",
    "git checkout main",
    "git switch main",
    "git stash",
    "git stash pop",
    "git clean -fd",
    "git rebase -i HEAD~3",
    "git merge feature",
    "git cherry-pick abc123",
    "git revert HEAD",
    "git rm src/a.ts",
    "git mv a.ts b.ts",
    "git add .",
    "git tag v1.0.0",
    "git tag -d v1.0.0",
    "git tag -a v1 -m msg",
    "git branch -d feat",
    "git branch -D feat",
    "git branch -m old new",
    "git branch new-branch",
    "git remote add origin url",
    "git remote remove origin",
    "git remote prune origin",
    "git config user.name x",
    "git gc",
    "git worktree add ../x",
    "git submodule update --init",
    // Read-only in fact, but not on the whitelist: refused on purpose.
    "git ls-files",
    "git blame src/a.ts",
  ];

  for (const command of BLOCKED) {
    it(`blocks: ${command}`, () => {
      expectBlocked(command);
    });
  }

  it("carries the required banner and the detected call", () => {
    const verdict = expectBlocked("git reset --hard");
    expect(verdict.block).toBe(true);
    expect(verdict.reason).toContain(GIT_BLOCK_REASON);
    expect(verdict.reason).toContain("【⚠️git操作ブロック】");
    expect(verdict.reason).toContain("検出: git reset --hard");
  });

  it("blocks the same writes through the powershell tool", () => {
    expectBlocked("git commit -m \"x\"", "powershell");
    expectBlocked("git checkout .", "powershell");
    expectBlocked("git reset --hard", "powershell");
  });
});

describe("git guard — hidden behind shell syntax", () => {
  const HIDDEN = [
    "echo hello && git reset --hard",
    "git status && git push",
    "true || git clean -fd",
    "cd repo; git commit -m y",
    "git status\ngit commit -m y",
    "git push | tee log",
    "git log -1 | xargs git checkout",
    "echo $(git commit -m x)",
    "echo \"$(git reset --hard)\"",
    "`git push`",
    "( git stash )",
    "{ git checkout .; }",
    "timeout 30 git push",
    "sudo git reset --hard",
    "env GIT_AUTHOR_NAME=x git commit -m y",
    "git -C repo reset --hard",
    "git --git-dir=.git reset --hard",
  ];

  for (const command of HIDDEN) {
    it(`blocks: ${command}`, () => {
      expectBlocked(command);
    });
  }

  it("reports the git call, not the wrapper", () => {
    expect(findBlockedGitCall("echo hi && timeout 30 git push origin main")).toBe("git push origin main");
    expect(findBlockedGitCall("cd repo; git commit -m y")).toBe("git commit -m y");
  });

  it("sees through a leading redirection or negation", () => {
    expectBlocked(">/dev/null git push");
    expectBlocked("2>/dev/null git commit -m x");
    expectBlocked("&>/dev/null git reset --hard");
    expectBlocked("<in git checkout .");
    expectBlocked("! git push");
    expectBlocked("! true || git stash");
  });

  it("sees through a leading `2>&1`", () => {
    // The `&` of `2>&1` is part of the redirection, not a segment break, so it
    // must not split the line into `2>` and `1 git push`.
    expectBlocked("2>&1 git push");
    expectBlocked("2>&1 git commit -m x");
    expectBlocked("2>&1 git reset --hard");
    expectBlocked("git log -1 2>&1 && git stash");
    expectAllowed("2>&1 git status");
    expectAllowed("2>&1 git diff --stat");
    // A bare `&` IS still a segment break.
    expectBlocked("echo hi & git push");
  });

  it("sees through find -exec", () => {
    expectBlocked("find . -exec git checkout {} \\;");
    expectBlocked("find . -execdir git reset --hard {} \\;");
    expectBlocked("find . -name '*.ts' -exec git stash {} +");
    // Read-only through -exec still runs.
    expectAllowed("find . -exec git log -1 {} \\;");
  });
});

describe("git guard — nested shell wrappers", () => {
  const NESTED = [
    ["bash -c \"git reset --hard\"", "bash"],
    ["sh -c 'git push origin main'", "bash"],
    ["sh -lc 'git commit -m y'", "bash"],
    ["bash -c \"echo hi && git stash\"", "bash"],
    ["powershell -Command \"git checkout .\"", "powershell"],
    ["powershell -NoProfile -Command \"git restore .\"", "powershell"],
    ["pwsh -Command \"git clean -fd\"", "powershell"],
    ["cmd /c \"git reset --hard\"", "powershell"],
    ["powershell -Command \"bash -c 'git push'\"", "powershell"],
  ] as const;

  for (const [command, tool] of NESTED) {
    it(`blocks: ${command} (${tool})`, () => {
      expectBlocked(command, tool);
    });
  }

  it("follows a nested wrapper down to the read command it runs", () => {
    expectAllowed("bash -c \"git status\"");
    expectAllowed("powershell -Command \"git log -1\"");
  });

  it("blocks eval and Invoke-Expression", () => {
    expectBlocked('eval "git push"', "bash");
    expectBlocked('eval "git commit -m x"', "bash");
    expectBlocked('iex "git reset --hard"', "powershell");
    expectBlocked('Invoke-Expression "git restore ."', "powershell");
    expectBlocked('Invoke-Expression "git checkout ."', "powershell");
    expectBlocked('eval "git -C repo reset --hard"', "bash");
    // An UNQUOTED argument is multiple words, not one string — the whole tail
    // is the command the evaluator was handed.
    expectBlocked("eval git push", "bash");
    expectBlocked("eval git reset --hard", "bash");
    expectBlocked('bash -c "eval git push"', "bash");
    // A leading redirection inside the evaluated string is judged too.
    expectBlocked('eval ">/dev/null git push"', "bash");
    // Reads through the evaluators still run.
    expectAllowed('eval "git status"', "bash");
    expectAllowed('iex "git log -1"', "powershell");
  });

  it("sees through a verbose remote and still blocks its subcommand (BLOCKER)", () => {
    expectBlocked("git remote -v add origin url");
    expectBlocked("git remote --verbose add origin url");
    expectBlocked("git remote -v set-url origin url");
    expectBlocked("git remote --verbose set-url origin url");
    expectBlocked("git remote -v remove origin");
    expectBlocked("git remote -v prune origin");
    expectBlocked("git remote -v rename origin upstream");
    // Reads unaffected.
    expectAllowed("git remote -v");
    expectAllowed("git remote");
    expectAllowed("git remote show origin");
    expectAllowed("git remote get-url origin");
  });
});

describe("git guard — no false positives", () => {
  const ALLOWED = [
    "grep git README.md",
    "grep -rn \"git commit\" docs/",
    "rg \"git push\" src/",
    "echo \"git commit -m x\"",
    "echo git is cool",
    "echo \"git status\"",
    "gitk --all",
    "cat .git/config",
    "ls -la .git",
    "# git reset --hard",
    "node -e 'console.log(1)'",
    "npm test",
    "find . -name '*.git'",
    "printf 'git\\n'",
    "gitignore-lint .",
    "echo $HOME",
  ];

  for (const command of ALLOWED) {
    it(`allows: ${command}`, () => {
      expectAllowed(command);
    });
  }
});

describe("git guard — tool scope and arguments", () => {
  it("guards bash and powershell only", () => {
    expect([...GIT_GUARD_TOOLS].sort()).toEqual(["bash", "powershell"]);
    expectBlocked("git push", "bash");
    expectBlocked("git push", "powershell");
    // Tool names arrive as the model wrote them.
    expectBlocked("git push", "PowerShell");
  });

  it("ignores tools that cannot run a shell command", () => {
    for (const tool of ["read", "write", "edit", "grep", "Agent", "codemode", "subagent_todo"]) {
      expect(checkGitCommand(tool, { command: "git reset --hard" })).toBeUndefined();
      expect(checkGitCommand(tool, { path: "git commit" })).toBeUndefined();
    }
  });

  it("ignores a shell call with no usable command string", () => {
    expect(checkGitCommand("bash", {})).toBeUndefined();
    expect(checkGitCommand("bash", undefined)).toBeUndefined();
    expect(checkGitCommand("bash", null)).toBeUndefined();
    expect(checkGitCommand("bash", { command: 42 })).toBeUndefined();
  });

  it("classifies subcommands directly", () => {
    // The whitelist is pinned: widening it is a deliberate edit to this list.
    expect([...GIT_READ_SUBCOMMANDS].sort()).toEqual(["describe", "diff", "log", "rev-parse", "show", "status"]);
    expect(isReadOnlyGitCall("status", [])).toBe(true);
    expect(isReadOnlyGitCall("branch", ["-a"])).toBe(true);
    expect(isReadOnlyGitCall("branch", ["-d", "feat"])).toBe(false);
    expect(isReadOnlyGitCall("remote", ["-v"])).toBe(true);
    expect(isReadOnlyGitCall("remote", ["add", "origin", "url"])).toBe(false);
    expect(isReadOnlyGitCall("tag", ["-l"])).toBe(true);
    expect(isReadOnlyGitCall("tag", ["v1"])).toBe(false);
    expect(isReadOnlyGitCall("commit", [])).toBe(false);
  });

  it("splits a command line into per-command segments, quotes respected", () => {
    expect(splitCommandSegments("cd a && git status | head")).toEqual([["cd", "a"], ["git", "status"], ["head"]]);
    expect(splitCommandSegments("echo \"a && b\"")).toEqual([["echo", "a && b"]]);
    expect(splitCommandSegments("echo $(git log -1)")).toEqual([["echo", "$"], ["git", "log", "-1"]]);
  });
});

describe("installGitGuard", () => {
  afterEach(() => {
    setGitProtectionEnabled(true);
  });

  it("blocks a bash git write and lets a read through", async () => {
    const { session } = mockSession();
    installGitGuard(session, true);

    const blocked = await callHook(session, "bash", { command: "git reset --hard" });
    expect(blocked?.block).toBe(true);
    expect(blocked?.reason).toContain(GIT_BLOCK_REASON);

    expect(await callHook(session, "bash", { command: "git status" })).toBeUndefined();
    expect(await callHook(session, "read", { path: "src/a.ts" })).toBeUndefined();
  });

  it("blocks the powershell tool too", async () => {
    const { session } = mockSession();
    installGitGuard(session, true);

    const blocked = await callHook(session, "powershell", { command: "git commit -m x" });
    expect(blocked?.block).toBe(true);
    expect(await callHook(session, "powershell", { command: "git log --oneline -3" })).toBeUndefined();
  });

  it("delegates to the prior hook first, and its block wins", async () => {
    const { session, calls } = mockSession((name) =>
      name === "bash" ? { block: true, reason: "out of scope" } : undefined,
    );
    installGitGuard(session, true);

    const verdict = await callHook(session, "bash", { command: "git push" });
    expect(verdict).toEqual({ block: true, reason: "out of scope" });
    expect(calls()).toHaveLength(1);
  });

  it("keeps a prior hook's pass-through untouched", async () => {
    const { session } = mockSession(() => undefined);
    installGitGuard(session, true);
    expect(await callHook(session, "bash", { command: "git status" })).toBeUndefined();
    expect((await callHook(session, "bash", { command: "git clean -fd" }))?.block).toBe(true);
  });

  it("installs nothing when disabled", () => {
    const { session } = mockSession();
    installGitGuard(session, false);
    expect(session.agent.beforeToolCall).toBeUndefined();
  });

  it("is off when gitProtectionEnabled is false, on by default", async () => {
    expect(isGitProtectionEnabled()).toBe(true);

    setGitProtectionEnabled(false);
    const off = mockSession();
    installGitGuard(off.session, isGitProtectionEnabled());
    expect(off.session.agent.beforeToolCall).toBeUndefined();
    // The setting alone does not weaken the parser; it only removes the hook.
    expect(checkGitCommand("bash", { command: "git push" })?.block).toBe(true);

    setGitProtectionEnabled(true);
    const on = mockSession();
    installGitGuard(on.session, isGitProtectionEnabled());
    expect((await callHook(on.session, "bash", { command: "git push" }))?.block).toBe(true);
  });
});

describe("installGitGuard — allowGit (spawn / resume / steer の一回許可)", () => {
  it("既定では従来どおりブロックする", async () => {
    const { session } = mockSession();
    installGitGuard(session, true);
    // allowGit を渡していない = 許可なし。
    grantGitAllowance(session, undefined);
    expect((await callHook(session, "bash", { command: "git commit -m x" }))?.block).toBe(true);
  });

  it("allowGit: true なら次の書き込みが 1 回だけ通る", async () => {
    const { session } = mockSession();
    installGitGuard(session, true);
    grantGitAllowance(session, true);

    expect(await callHook(session, "bash", { command: "git commit -m x" })).toBeUndefined();
    // 許可は 1 回で消費される。
    expect((await callHook(session, "bash", { command: "git push" }))?.block).toBe(true);
  });

  it("読み取りの呼び出しでは許可を消費しない", async () => {
    const { session } = mockSession();
    installGitGuard(session, true);
    grantGitAllowance(session, true);

    // 途中の read は許可を持っていかない。
    expect(await callHook(session, "read", { path: "src/a.ts" })).toBeUndefined();
    expect(await callHook(session, "bash", { command: "git status" })).toBeUndefined();
    expect(await callHook(session, "bash", { command: "git reset --hard" })).toBeUndefined();
    expect((await callHook(session, "bash", { command: "git checkout ." }))?.block).toBe(true);
  });

  it("許可はセッションごとに独立している", async () => {
    const a = mockSession();
    const b = mockSession();
    installGitGuard(a.session, true);
    installGitGuard(b.session, true);
    grantGitAllowance(a.session, true);

    expect(await callHook(a.session, "bash", { command: "git commit -m x" })).toBeUndefined();
    expect((await callHook(b.session, "bash", { command: "git commit -m x" }))?.block).toBe(true);
  });
});
