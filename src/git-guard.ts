/**
 * git-guard.ts — refuses a subagent's git write/destroy command before it runs.
 *
 * Subagents are trusted to read the repository, not to rewrite it. An agent that
 * runs `git stash`, `git checkout .` or `git reset --hard` to "clean up after
 * itself" destroys the parent's uncommitted work, and `git commit` / `git push`
 * writes history the user owns. Neither is recoverable from the agent's
 * transcript, so the guard is structural: the call never reaches the shell.
 *
 * The verdict comes out of `beforeToolCall` (the same hook the loop guard uses),
 * so the model sees the refusal as a tool error and can pick a read-only
 * alternative — `git status` instead of `git checkout -- .`.
 *
 * What is allowed is a WHITELIST, not a denylist: `status`, `diff`, `log`,
 * `show`, `rev-parse`, `describe`, and the read-only spellings of `branch`,
 * `remote` and `tag`. Everything else is refused, including subcommands that
 * happen to be read-only but are not listed (`ls-files`, `blame`) — a denylist
 * would have to enumerate git's whole surface, and every future addition to it,
 * to stay safe; a whitelist only has to stay honest about what an agent needs.
 *
 * Parsing is a small shell tokenizer rather than a substring match, because the
 * naive version is wrong in both directions:
 *   - `grep git README.md` and `echo "git commit"` mention git without running
 *     it; blocking those would break ordinary work.
 *   - `cd repo && git reset --hard`, `git push | tee log`, `$(git commit -m x)`
 *     and `bash -c "git push"` all hide a git call behind a shell construct.
 * So the command is split into segments at `;`, `&&`, `||`, `|`, `&`, newlines,
 * `(`, `)`, `{`, `}`, backticks and `$(`, with quotes respected, and a segment
 * counts as a git call only when `git` is the command word — after skipping env
 * assignments (`FOO=1 git log`) and wrappers (`sudo`, `timeout 30`, `xargs`).
 * Shell wrappers (`bash -c "…"`, `powershell -Command "…"`, `cmd /c "…"`) are
 * re-parsed recursively, so the wrapper is judged by what it actually runs.
 *
 * Scope: `bash` and `powershell` tool calls, in subagent sessions only (the
 * parent installs no guard). It is an accident boundary, not a sandbox: an
 * agent that deliberately routes around it — base64 `-EncodedCommand`, git
 * invoked from inside a script file, a `codemode` script calling the bash tool
 * — can. The failure it exists for is an agent doing the obvious destructive
 * thing, not an adversary.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Tools whose `command` argument is a shell command line. */
export const GIT_GUARD_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

/** Subcommands that only read repository state or history. */
export const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "describe",
]);

/** What `beforeToolCall` returns to refuse a call. */
export interface GitVerdict {
  block: true;
  reason: string;
}

/** The block message the model sees. One string, so the tone stays consistent. */
export const GIT_BLOCK_REASON =
  "【⚠️git操作ブロック】サブエージェントによる git 変更・破壊操作は禁止されています" +
  "（許可されているのは status, diff, log, show などの読み取りのみです）。";

/** How deep a nested shell wrapper (`bash -c "…"`) is followed. */
const MAX_NESTED_DEPTH = 3;

/** Cap on the command echoed back in the block reason. */
const MAX_DETECTED_CHARS = 160;

/**
 * Characters that end a segment (one command). `(`/`)`/`{`/`}` cover subshells,
 * command substitution and `${…}`; a backtick covers the POSIX form of the same.
 */
const SEGMENT_BREAKS: ReadonlySet<string> = new Set([
  ";",
  "&",
  "|",
  "\n",
  "(",
  ")",
  "{",
  "}",
  "`",
]);

/** Leading `NAME=value` environment assignment, e.g. `FOO=1 git log`. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * A leading redirection, e.g. `>/dev/null`, `2>/dev/null`, `&>/dev/null`, `<in`.
 * The shell runs it, so it is not the command word; the word follows it.
 */
const REDIRECTION = /^(?:[0-9]?>>?|<|&>)/;

/**
 * Whether the `&` at `i` is the `&` of a redirection rather than a background
 * operator: true for the `2>&1` shape, where the `&` sits directly after a `>`.
 * A bare `&` separating two commands (`echo hi & git push`) is a real segment
 * break and must NOT match.
 */
function isRedirectionAmpersand(command: string, i: number): boolean {
  return i > 0 && (command[i - 1] === ">" || command[i - 1] === "<");
}

/** Commands that only wrap another command; the real command word follows. */
const WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "env",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "nice",
  "ionice",
  "stdbuf",
  "timeout",
  "xargs",
  "call",
  "start-process",
]);

/**
 * Shells that take a command STRING behind `-c`/`/c`/`-Command`, whose combined
 * short flags may carry the `c` (`-lc`, `-ec`). The command flag scan in
 * {@link nestedCommands} is gated on this set.
 */
const POSIX_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

/**
 * Evaluators that run the NEXT argument directly — no `-c` between them and the
 * command, unlike the shells above. `eval "git push"`, `iex "git push"` and
 * `Invoke-Expression "git reset --hard"` execute the string verbatim, so it is
 * judged the same way a `-c` argument is.
 */
const DIRECT_EVALUATORS: ReadonlySet<string> = new Set(["eval", "iex", "invoke-expression"]);

/** Everything whose next argument (behind `-c` for the shells) is a command string. */
const STRING_EVALUATORS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "pwsh",
  "powershell",
  "cmd",
  ...DIRECT_EVALUATORS,
]);

/** git global options that take their value from the NEXT word (`-C <path>`). */
const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
]);

/** `branch` flags that delete, move, copy or retarget a branch. */
const BRANCH_MUTATING: ReadonlySet<string> = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "-t",
  "--track",
  "--edit-description",
  "--create-reflog",
]);

/** `branch` flags that only list or filter. */
const BRANCH_READ: ReadonlySet<string> = new Set([
  "-v",
  "-vv",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-l",
  "--list",
  "--show-current",
  "--no-color",
  "--color",
  "--column",
  "--no-column",
  "--omit-empty",
  "-i",
  "--ignore-case",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--abbrev",
  "--no-abbrev",
  "-q",
  "--quiet",
]);

/** `branch` flags after which a positional word is a filter, not a new branch. */
const BRANCH_LIST_OR_FILTER: ReadonlySet<string> = new Set([
  "-l",
  "--list",
  "-i",
  "--ignore-case",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--column",
  "--omit-empty",
]);

/** The only `remote` subcommands that read (`git remote`, `remote -v`, `remote show origin`). */
const REMOTE_READ_HEADS: ReadonlySet<string> = new Set(["show", "get-url"]);

/** `tag` flags that create, sign, move or delete a tag. */
const TAG_MUTATING: ReadonlySet<string> = new Set([
  "-d",
  "--delete",
  "-a",
  "--annotate",
  "-s",
  "--sign",
  "-u",
  "--local-user",
  "-f",
  "--force",
  "-m",
  "--message",
  "-F",
  "--file",
  "-e",
  "--edit",
]);

/** `tag` flags that only list or filter. */
const TAG_READ: ReadonlySet<string> = new Set([
  "-l",
  "--list",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "-i",
  "--ignore-case",
  "--column",
  "--no-column",
  "-q",
  "--quiet",
  "--omit-empty",
  "--no-color",
  "--color",
]);

/** `tag` flags after which a positional word is a pattern, not a new tag. */
const TAG_LIST_OR_FILTER: ReadonlySet<string> = new Set([
  "-l",
  "--list",
  "-i",
  "--ignore-case",
  "--contains",
  "--no-contains",
  "--merged",
  "--no-merged",
  "--points-at",
  "--sort",
  "--format",
  "--column",
  "--omit-empty",
]);

/**
 * Split a shell command line into segments of words, quotes respected.
 *
 * A segment is one command — what a `|`, `&&`, `;` or newline starts. Quoted
 * text stays inside its word (so `echo "git commit"` is one word, never a git
 * call), except that `$(…)` and backticks are expanded even inside double
 * quotes, which is exactly what a shell does: those DO run.
 *
 * Backslashes are literal inside quotes on purpose — honouring `\"` would let a
 * Windows path ending in a backslash (`"C:\repo\"`) swallow the rest of the
 * command line, and a missed git call is the failure that costs work.
 */
export function splitCommandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;

  const endWord = () => {
    if (!inWord) return;
    words.push(word);
    word = "";
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length > 0) segments.push(words);
    words = [];
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;

    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < command.length) {
        const c = command[j]!;
        if (c === ch) {
          closed = true;
          break;
        }
        // `$(…)` and backticks run even inside double quotes; stop here and let
        // the outer scan break the segment at `(` / the backtick so the
        // substitution is judged as the command it is.
        if (ch === '"' && (c === "`" || (c === "$" && command[j + 1] === "("))) break;
        word += c;
        j++;
      }
      inWord = true;
      i = closed ? j + 1 : j;
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      // Escaped whitespace / separator outside quotes (`git\ commit`).
      word += command[i + 1];
      inWord = true;
      i += 2;
      continue;
    }

    if (ch === "#" && !inWord) {
      // A comment runs to end of line; nothing in it executes.
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }

    if (ch === "&" && isRedirectionAmpersand(command, i)) {
      // `2>&1`, `&>/dev/null`: this `&` is part of a redirection, not a segment
      // break — splitting here would sever `2>&1 git push` into `2>` and
      // `1 git push` and lose the git call. Absorb it into the current word.
      word += ch;
      inWord = true;
      i++;
      continue;
    }

    if (SEGMENT_BREAKS.has(ch)) {
      endSegment();
      i++;
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      i++;
      continue;
    }

    word += ch;
    inWord = true;
    i++;
  }

  endSegment();
  return segments;
}

/** The last path component of a word, lowercased, without a Windows `.exe`. */
function binaryName(word: string): string {
  const cut = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  const base = cut === -1 ? word : word.slice(cut + 1);
  return base.toLowerCase().replace(/\.exe$/, "");
}

/** The flag part of a word, without its `=value`, lowercased (`--sort=x` → `--sort`). */
function flagName(word: string): string {
  return word.split("=")[0]!.toLowerCase();
}

/**
 * Index of the command word in a segment, so a wrapper's arguments are judged on
 * what they wrap. Skips, in this order:
 *
 *   - leading redirections (`>/dev/null git push`, `2>/dev/null git commit`) and
 *     a negation prefix (`! git push`) — the shell runs these before the word that
 *     follows, which is the command word;
 *   - environment assignments (`FOO=1 git log`);
 *   - wrapper commands (`sudo`, `timeout 30`, `xargs -0`) with their own flags and
 *     numeric operands.
 *
 * When the command word IS `find`, the `-exec`/`-execdir` operand is the command
 * word actually run — `find . -exec git checkout {} \;` runs `git checkout` — so
 * that operand's index is returned instead. Otherwise returns the index of the
 * first word that is the command itself, or `words.length` when the segment is
 * nothing but prefixes (there is no command word to judge).
 */
function commandWordIndex(words: string[]): number {
  let i = 0;
  while (i < words.length) {
    const word = words[i]!;
    // A leading redirection consumes only itself; `>/dev/null git push` runs git.
    if (REDIRECTION.test(word)) {
      i++;
      continue;
    }
    // Negation prefix (`! git push`, `! true || git push`): the next word is the
    // command word, `!` never is.
    if (word === "!") {
      i++;
      continue;
    }
    if (!WRAPPERS.has(binaryName(word)) && !ENV_ASSIGNMENT.test(word)) {
      // `find -exec <cmd> …` runs `<cmd>`; its other arguments are not commands.
      if (binaryName(word) === "find") {
        for (let j = i + 1; j < words.length; j++) {
          if (words[j]! === "-exec" || words[j]! === "-execdir") {
            return Math.min(j + 1, words.length);
          }
        }
      }
      return i;
    }
    i++;
    // The wrapper's own flags and numeric operands belong to the wrapper.
    while (i < words.length && (/^-/.test(words[i]!) || /^\d+$/.test(words[i]!))) i++;
  }
  return i;
}

/** The command string a string evaluator was asked to run (`bash -c "…"`, `eval "…"`). */
function nestedCommands(words: string[]): string[] {
  const start = commandWordIndex(words);
  const head = words[start];
  if (head === undefined) return [];
  const shell = binaryName(head);
  if (!STRING_EVALUATORS.has(shell)) return [];

  // A direct evaluator runs everything after it as one command string (`eval
  // "git push"`, `iex "git reset --hard"`) — there is no `-c` between the name
  // and the string, so the flag scan below would never find it. Unquoted, the
  // words are separate tokens (`eval git push`), so the whole tail is joined
  // back into the single string the evaluator was handed and parsed recursively.
  if (DIRECT_EVALUATORS.has(shell)) {
    const command = words.slice(start + 1).join(" ");
    return command === "" ? [] : [command];
  }

  const found: string[] = [];
  for (let i = start + 1; i < words.length; i++) {
    const flag = words[i]!.toLowerCase();
    const isCommandFlag =
      flag === "-c" ||
      flag === "/c" ||
      flag === "-command" ||
      flag === "--command" ||
      // `-lc`, `-ec`: combined short flags on a POSIX shell.
      (POSIX_SHELLS.has(shell) && /^-[a-z]{2,5}$/.test(flag) && flag.includes("c"));
    const command = words[i + 1];
    if (isCommandFlag && command !== undefined) found.push(command);
  }
  return found;
}

interface GitCall {
  /** The subcommand, lowercased — undefined when `git` was called with only options. */
  sub: string | undefined;
  /** Everything after the subcommand. */
  rest: string[];
}

/** Read the subcommand and arguments out of the words after `git`. */
function parseGitCall(args: string[]): GitCall {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    const flag = args[i]!;
    // `--git-dir=/x` carries its value; `-C <path>` takes the next word.
    i += !flag.includes("=") && GIT_GLOBAL_VALUE_FLAGS.has(flag) ? 2 : 1;
  }
  return { sub: args[i]?.toLowerCase(), rest: args.slice(i + 1) };
}

/** `git branch` — listing only; creating, deleting, moving or copying is not. */
function isReadOnlyBranch(rest: string[]): boolean {
  let listOrFilter = false;
  for (const word of rest) {
    if (!word.startsWith("-")) {
      // `git branch <name> [<start-point>]` creates; a filter word is only a
      // filter once a listing flag asked for one.
      if (!listOrFilter) return false;
      continue;
    }
    const flag = flagName(word);
    if (BRANCH_MUTATING.has(flag)) return false;
    if (!BRANCH_READ.has(flag)) {
      // Combined short read flags: `-vv`, `-av`, `-rl`.
      const combined = /^-[a-z]+$/.test(flag) && [...flag.slice(1)].every((c) => "varlqi".includes(c));
      if (!combined) return false;
    }
    if (BRANCH_LIST_OR_FILTER.has(flag)) listOrFilter = true;
  }
  return true;
}

/** `remote` flags that only read; they come BEFORE the subcommand (`git remote -v`). */
const REMOTE_READ_FLAGS: ReadonlySet<string> = new Set(["-v", "--verbose"]);

/**
 * `git remote` — listing and `show`/`get-url` only; add/remove/rename/prune/
 * set-url are not. `-v`/`--verbose` precede the subcommand (`git remote -v`),
 * so they are skipped here rather than treated as the verb: reading `rest[0]`
 * as the verb would let `git remote -v add origin url` and
 * `git remote --verbose set-url origin url` through on the strength of the
 * flag alone.
 */
function isReadOnlyRemote(rest: string[]): boolean {
  let i = 0;
  while (i < rest.length && REMOTE_READ_FLAGS.has(flagName(rest[i]!))) i++;
  if (i >= rest.length) return true;
  return REMOTE_READ_HEADS.has(flagName(rest[i]!));
}

/** `git tag` — listing only; creating, signing, moving or deleting a tag is not. */
function isReadOnlyTag(rest: string[]): boolean {
  if (rest.length === 0) return true;
  let listOrFilter = false;
  for (const word of rest) {
    if (!word.startsWith("-")) {
      // `git tag <name>` creates; a pattern is only a pattern in listing mode.
      if (!listOrFilter) return false;
      continue;
    }
    const flag = flagName(word);
    if (TAG_MUTATING.has(flag)) return false;
    if (/^-n\d*$/.test(flag)) {
      listOrFilter = true;
      continue;
    }
    if (!TAG_READ.has(flag)) return false;
    if (TAG_LIST_OR_FILTER.has(flag)) listOrFilter = true;
  }
  return true;
}

/** Whether a git call only reads. A whitelist: unknown subcommands and flags are refused. */
export function isReadOnlyGitCall(sub: string, rest: string[]): boolean {
  if (GIT_READ_SUBCOMMANDS.has(sub)) return true;
  switch (sub) {
    case "branch":
      return isReadOnlyBranch(rest);
    case "remote":
      return isReadOnlyRemote(rest);
    case "tag":
      return isReadOnlyTag(rest);
    default:
      return false;
  }
}

/**
 * Find the first git write/destroy call in a command line, returned as a short
 * label for the block reason (`git reset --hard`), or undefined when there is
 * none. Nested shell wrappers are followed recursively.
 */
export function findBlockedGitCall(command: string, depth = 0): string | undefined {
  if (depth > MAX_NESTED_DEPTH) return undefined;
  for (const words of splitCommandSegments(command)) {
    for (const nested of nestedCommands(words)) {
      const hit = findBlockedGitCall(nested, depth + 1);
      if (hit !== undefined) return hit;
    }
    const start = commandWordIndex(words);
    const head = words[start];
    if (head === undefined || binaryName(head) !== "git") continue;
    const call = parseGitCall(words.slice(start + 1));
    // Bare `git` prints usage; `git --version` is likewise harmless.
    if (call.sub === undefined) continue;
    if (isReadOnlyGitCall(call.sub, call.rest)) continue;
    return `git ${[call.sub, ...call.rest].join(" ")}`.slice(0, MAX_DETECTED_CHARS);
  }
  return undefined;
}

/** The command string of a shell tool call, if the input has one. */
function commandArgument(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const command = (input as { command?: unknown }).command;
  return typeof command === "string" ? command : undefined;
}

/** Judge one tool call. Returns a block verdict, or undefined to let the call run. */
export function checkGitCommand(toolName: string, input: unknown): GitVerdict | undefined {
  if (!GIT_GUARD_TOOLS.has(toolName.toLowerCase())) return undefined;
  const command = commandArgument(input);
  if (command === undefined) return undefined;
  const detected = findBlockedGitCall(command);
  if (detected === undefined) return undefined;
  return { block: true, reason: `${GIT_BLOCK_REASON}\n検出: ${detected}` };
}

/**
 * Wrap a session's `beforeToolCall` with the git guard.
 *
 * Delegates to the prior hook FIRST, like `installLoopGuard`: a call another
 * hook already refused is not the git guard's to judge, and the git guard must
 * never turn a scope rejection into a git rejection.
 *
 * No-op when `enabled` is false, so `gitProtectionEnabled: false` leaves the
 * session's `beforeToolCall` chain untouched.
 */
/**
 * Sessions granted a one-shot git allowance by the caller.
 *
 * Keyed by session because that is all the hook sees. The grant is consumed by
 * the first call the guard would otherwise refuse, so the window is exactly one
 * blocked git call: a `read` in between does not burn it, and a second write
 * after it is refused again.
 */
const gitAllowances = new WeakSet<AgentSession>();

/**
 * Set whether this session holds a one-shot git allowance.
 *
 * Used by spawn / resume / steer when the caller passes `allowGit` — the caller
 * is explicitly asking the agent to perform one git write (a commit, a targeted
 * checkout), so refusing it would silently cancel the request.
 *
 * SET semantics, not "grant only": every call site states the intent for the
 * run it is starting, so passing `false` (or omitting the parameter) also
 * **clears** a stale grant. An allowance the previous run never consumed would
 * otherwise sit in the WeakSet and let an unrelated later commit through.
 */
export function grantGitAllowance(session: AgentSession, requested: unknown): void {
  if (requested === true) gitAllowances.add(session);
  else gitAllowances.delete(session);
}

/**
 * Wrap a session's `beforeToolCall` with the git guard.
 *
 * Delegates to the prior hook FIRST, like `installLoopGuard`: a call another
 * hook already refused is not the git guard's to judge, and the git guard must
 * never turn a scope rejection into a git rejection.
 *
 * No-op when `enabled` is false, so `gitProtectionEnabled: false` leaves the
 * session's `beforeToolCall` chain untouched.
 */
export function installGitGuard(session: AgentSession, enabled: boolean): void {
  if (!enabled) return;
  const prior = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    const outer = await prior?.(context, signal);
    if (outer?.block === true) return outer;
    const verdict = checkGitCommand(context.toolCall.name, context.toolCall.arguments);
    if (verdict === undefined) return outer;
    // A one-shot allowance lets exactly this blocked call through, then closes
    // again. Only a call the guard would refuse consumes it, so ordinary reads
    // between the grant and the git write do not burn the grant.
    if (gitAllowances.has(session)) {
      gitAllowances.delete(session);
      return outer;
    }
    return verdict;
  };
}