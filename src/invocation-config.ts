import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { parseModelChain } from "./model-fallback-chain.js";
import { describeModel, type ModelRegistry, resolveModel } from "./model-resolver.js";
import { checkModelScope } from "./model-scope.js";
import { isAllowModelFallback } from "./settings.js";
import type { AgentConfig, AgentInvocation, IsolationMode, ThinkingLevel } from "./types.js";

/**
 * The model-facing `isolation` parameter, shared by the `Agent` tool and the
 * nested delegation tool so the two cannot drift.
 *
 * Shape matters more than wording here. As a single-value optional literal,
 * models that fill every optional parameter — the transcript on #231 shows one
 * emitting `resume: ""`, `schedule: ""` and `model: "default"` alongside it —
 * had only `"worktree"` available to fill it with, and kept spawning worktrees
 * across three turns while their own reasoning said to omit the field. Every
 * other optional parameter has an inert filler; this one did not. `"off"` is
 * listed first and described as the default so the harmless value is the
 * obvious one to reach for.
 *
 * The wording tracks Claude Code's own `isolation` parameter, whose phrasing
 * models have the most exposure to: one description on the union rather than
 * per-value ones, opening "Isolation mode.", then a sentence per value in
 * schema order, each with its caveats in a trailing parenthetical. Two clauses
 * are ours, because our shape is not theirs — `"off"` has no counterpart there
 * (their enum is `worktree | remote`, so both of their values do something),
 * and neither does the uncommitted-work warning, which is the specific trap
 * #231 fell into. Deliberately absent is any "only use a worktree when…"
 * restriction: Claude Code's `Agent` tool states the capability and stops, and
 * a second legal value is what lets a model decline one, not being told to.
 */
const isolationParamShape = {
  isolation: Type.Optional(
    Type.Union([Type.Literal("off"), Type.Literal("worktree")], {
      description:
        'Isolation mode. Default "off". "off" runs the agent in the current checkout, the same as omitting the field. "worktree" creates a temporary git worktree so the agent works on an isolated copy of the repo (a copy cannot see uncommitted or staged changes in the main checkout).',
    }),
  ),
};

/**
 * Build the `isolation` parameter for a tool schema, or nothing when the
 * project disabled worktrees (`worktreeIsolation: false`).
 *
 * Dropping the field beats accepting it and quietly downgrading. The setting is
 * for a project whose model passes `"worktree"` on *every* call, so a
 * per-result "isolation was disabled" note would be noise on every result and
 * would keep raising the salience of a capability that isn't there. With no
 * field there is nothing to pass, nothing to drop, and nothing to explain — the
 * same trade `scheduleParam` makes for disabled scheduling, at zero LLM-context
 * cost. The resolver gate and the `agent-manager` check still cover the paths a
 * schema can't reach: agent files, the scheduler, and cross-extension RPC.
 *
 * Like `scheduleParam`, this is read once at tool registration — flipping the
 * setting needs a new pi session for the schema to change.
 */
export function isolationParam(enabled: boolean): Partial<typeof isolationParamShape> {
  return enabled ? isolationParamShape : {};
}

interface AgentInvocationParams {
  model?: string;
  thinking?: string;
  max_turns?: number;
  inherit_context?: boolean;
  isolated?: boolean;
  /**
   * Untyped on purpose. Both tool schemas now build this field conditionally
   * and spread it, which erases TypeBox's literal inference to `unknown` (the
   * `schedule` param has the same shape). The resolver below narrows by
   * comparison rather than trusting the declaration, which also makes it safe
   * for the cross-extension RPC path, where options arrive unvalidated.
   */
  isolation?: unknown;
}

interface ResolveOptions {
  /**
   * Whether worktree isolation is permitted at all. False when the project set
   * `worktreeIsolation: false`, which drops a requested worktree rather than
   * failing the call: the fail-loud precedent covers spawns that *cannot* work,
   * while this one is the user opting out, and throwing would break exactly the
   * calls the `"off"` value exists to tolerate. Defaults to allowed.
   */
  worktreeAllowed?: boolean;
}

export function resolveAgentInvocationConfig(
  agentConfig: AgentConfig | undefined,
  params: AgentInvocationParams,
  opts?: ResolveOptions,
): {
  modelInput?: string;
  modelFromParams: boolean;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  inheritContext: boolean;
  isolated: boolean;
  isolation?: IsolationMode;
  /**
   * Caller parameters an agent file's frontmatter outranked, so the surfaces can
   * say "(asked X)" instead of presenting the effective value as the requested
   * one (#182). Populated only where both sides named something and they
   * disagree — a caller who asked for what they got was still honored.
   *
   * `max_turns` is deliberately absent: no surface renders a requested-vs-
   * effective turn limit, so recording one would be dead data.
   */
  overridden?: { thinking?: ThinkingLevel; model?: string };
} {
  // Precedence first, collapse second — reversing these loses the veto, since
  // an agent file's "off" only outranks a caller's "worktree" while it is still
  // a value. Everything downstream then sees "worktree" or nothing at all.
  const requested = agentConfig?.isolation ?? params.isolation;
  const isolation = requested === "worktree" && opts?.worktreeAllowed !== false ? "worktree" : undefined;

  // Caller parameters (params.model / params.thinking) outrank the agent file's
  // frontmatter, allowing temporary model/thinking overrides at spawn time.
  const modelInput = params.model ?? agentConfig?.model;
  const modelFromParams = params.model != null;
  const thinking = (params.thinking ?? agentConfig?.thinking) as ThinkingLevel | undefined;

  return {
    modelInput,
    modelFromParams,
    thinking,
    maxTurns: agentConfig?.maxTurns ?? params.max_turns,
    inheritContext: agentConfig?.inheritContext ?? params.inherit_context ?? false,
    isolated: agentConfig?.isolated ?? params.isolated ?? false,
    isolation,
    overridden: undefined,
  };
}

/**
 * モデル連鎖（カンマ区切り）を先頭から順に resolveModel し、最初に解決できた
 * モデルと残りのフォールバック候補を返す。全員解決不能なら undefined。
 *
 * #2564 の「未登録モデルで即死しない」要件のための共通 helper:
 * - 先頭（params.model または frontmatter の第1モデル）が未登録でも、
 *   連鎖内の後続モデル（例: sensenova-6.8-flash）が登録済みならそれを採用する。
 * - 連鎖全体が失敗した場合のみ undefined を返し、呼び出し側がエラー化または
 *   resolveDefaultModel（親モデル）へのフォールバックを判断する。
 *
 * resolved !== undefined のとき fallbacks は「採用モデルより後ろの全候補」。
 * 採用モデルより前の未解決モデルはスキップされ、fallbacks には含まれない。
 * （既に解決失敗したモデルへ切替時に再挑戦しても無駄なため）。
 */
export function resolveChainModel(
  modelInput: string,
  modelRegistry: ModelRegistry,
): { resolved: Model<any>; fallbacks: string[] } | undefined {
  const chain = parseModelChain(modelInput);
  if (chain.length === 0) return undefined;
  for (let i = 0; i < chain.length; i++) {
    const resolved = resolveModel(chain[i], modelRegistry);
    if (typeof resolved !== "string") {
      return { resolved, fallbacks: chain.slice(i + 1) };
    }
  }
  return undefined;
}

/**
 * resolveChainModel の結果から最終的な実行モデルとフォールバック連鎖を組み立てる。
 *
 * - 採用モデルより後ろの連鎖残りをフォールバック先にする。
 * - frontmatter `model:` 連鎖も重複排除して足す（params.model が modelInput に
 *   優先された場合、frontmatter 連鎖は modelInput に現れないため）。
 * - 空になった場合は undefined（呼び出し側は「フォールバック無し」扱い）。
 */
export function buildResolvedModelAndFallbacks(
  chainResolved: { resolved: Model<any>; fallbacks: string[] },
  modelInput: string,
  frontmatterModel: string | undefined,
): { model: Model<any>; fallbacks: string[] | undefined } {
  const seen = new Set<string>(parseModelChain(modelInput));
  const tail = [...chainResolved.fallbacks];
  for (const entry of parseModelChain(frontmatterModel ?? "")) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    tail.push(entry);
  }
  return {
    model: chainResolved.resolved,
    fallbacks: tail.length > 0 ? tail : undefined,
  };
}

/**
 * 実行モデルの後ろへフォールバック候補を連結する（全 spawn 経路共通の helper）。
 *
 * `modelInput`（params.model が優先された実効連鎖）の先頭が実行モデル、残りが
 * フォールバック先。ここへフロントマター `model:` の連鎖を重複排除して足す —
 * params.model が指定された瞬間、frontmatter 連鎖は modelInput に現れず
 * 完全に落ちていた（明示モデルの即死でフォールバック不能になる原因）。
 *
 * パラメータ未指定時は modelInput がすでに frontmatter 連鎖なので全員が
 * seen に吸收され、従来の `chain.slice(1)` と同値になる（挙動変化なし）。
 * 実行モデル自身（chain[0]）も候補から除外する — 既に死んだ同じモデルへは
 * 降りない。空になる場合は undefined（呼び出し側は「フォールバック無し」扱い）。
 */
export function resolveModelWithFrontmatterFallbacks(
  modelInput: string | undefined,
  frontmatterModel: string | undefined,
): string[] | undefined {
  const chain = parseModelChain(modelInput ?? "");
  const seen = new Set<string>(chain.length > 0 ? [chain[0]] : []);
  const fallbacks: string[] = [];
  for (const entry of [...chain.slice(1), ...parseModelChain(frontmatterModel ?? "")]) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    fallbacks.push(entry);
  }
  return fallbacks.length > 0 ? fallbacks : undefined;
}

/**
 * Enforce the `allowModelFallback: false` hard lock (the "Allow agent switching
 * model: off" setting).
 *
 * When model switching is disallowed and an agent's frontmatter pins a model,
 * that pinned model becomes a lock: a caller-supplied override that would run
 * the agent on a *different* model is refused with an error naming the locked
 * model. This is the user-level counterpart to `checkModelScope` — scopeModels
 * validates against pi's `enabledModels` allowlist, while this pins a specific
 * agent to the model its author chose.
 *
 * Passes through (returns undefined) when:
 *   - switching is allowed (`allowFallback: true`) — the common case, zero cost;
 *   - the frontmatter pins no model — there is nothing to lock, and refusing
 *     here would break every parent-inherited-model agent;
 *   - no model was resolved for the request — nothing to compare;
 *   - the frontmatter model fails to resolve — a broken pin must not hard-fail
 *     a resume that would otherwise work, so it is left to the caller's own
 *     frontmatter handling (which proceeds on the parent model);
 *   - the requested model IS the locked model — no switch, no refusal.
 *
 * Returns an error string only when a real switch to a different model is
 * attempted while locked. The caller turns that into a textResult so the
 * orchestrator sees why the spawn/resume did not proceed.
 */
export function guardModelLock(args: {
  allowFallback: boolean;
  modelRegistry: ModelRegistry;
  /** The agent's frontmatter `model:` (raw chain string). This is what gets locked. */
  frontmatterModel?: string;
  /** The model the request would run on (already resolved). */
  requestedModel?: Model<any>;
  /** Display name used in the refusal message. */
  agentLabel: string;
}): string | undefined {
  if (args.allowFallback) return undefined;
  if (!args.frontmatterModel) return undefined;
  if (!args.requestedModel) return undefined;
  const head = parseModelChain(args.frontmatterModel)[0] ?? args.frontmatterModel;
  const locked = resolveModel(head, args.modelRegistry);
  if (typeof locked === "string") return undefined;
  if (locked.provider === args.requestedModel.provider && locked.id === args.requestedModel.id) {
    return undefined;
  }
  const lockedLabel = `${locked.provider}/${locked.id}`;
  const requestedLabel = `${args.requestedModel.provider}/${args.requestedModel.id}`;
  return (
    `Model is locked to ${lockedLabel} for "${args.agentLabel}" ` +
    `(Allow agent switching model: off). Switching to ${requestedLabel} was refused.`
  );
}

/**
 * resume 時に live session のモデルを有効値へ合わせる。優先順位は新規 spawn
 * （agent-runner の resolveDefaultModel）と同じ: 明示指定 > frontmatter > 親モデル。
 * thinking が無条件に再適用されるのと対称にするためのもので、これが無いと
 * 前回実行時のモデルが残り続ける。
 *
 * 安全条件:
 * - 解決結果が undefined なら setModel しない
 * - 既に同じモデル（provider + id）ならスキップ
 *   （無駄な model_change 追記とプロンプトキャッシュ破壊を避ける）
 * - frontmatter 由来の失敗は握って続行（resume を失敗させない）。
 *   明示指定の失敗だけエラー文字列で返し、呼び出し元が textResult 化する。
 * - allowModelFallback === false で frontmatter がモデルを固定している場合、
 *   別モデルへの明示指定は guardModelLock が拒否する（spawn / resume 両方で
 *   フロントマター固定をハードロックするため）。
 */
export async function applyResumeModel(args: {
  modelRegistry: ModelRegistry;
  parentModel?: Model<any>;
  cwd: string;
  notifyWarning?: (msg: string) => void;
  /** 呼び出し元の明示指定 (params.model)。無ければ frontmatterModel を使う。 */
  modelInput?: string;
  /** resume 対象レコードの型の frontmatter `model:`。 */
  frontmatterModel?: string;
  session?: AgentSession;
  invocation?: AgentInvocation;
  agentLabel: string;
}): Promise<string | undefined> {
  const fromParams = args.modelInput != null;
  const input = args.modelInput ?? args.frontmatterModel;
  let target: Model<any> | undefined;
  if (input) {
    // resume は既存セッションへの切替のため連鎖は使わず先頭のみ。
    const resolved: Model<any> | string = resolveModel(
      parseModelChain(input)[0] ?? input,
      args.modelRegistry,
    );
    if (typeof resolved === "string") {
      // 明示指定の解決失敗は従来通り呼び出し元へ返す。
      // frontmatter 由来は spawn 経路と同様に親モデルのまま続行。
      if (fromParams) return resolved;
      target = args.parentModel;
    } else {
      target = resolved;
    }
  } else {
    target = args.parentModel;
  }
  if (!target) return undefined;
  // allowModelFallback === false で frontmatter がモデルを固定しているなら、
  // 明示指定による別モデルへの切替を拒否する。frontmatter 由来（!fromParams）
  // の場合は固定モデルそのものへ戻るのでロックは関係ない。
  if (fromParams) {
    const lockMsg = guardModelLock({
      allowFallback: isAllowModelFallback(),
      modelRegistry: args.modelRegistry,
      frontmatterModel: args.frontmatterModel,
      requestedModel: target,
      agentLabel: args.agentLabel,
    });
    if (lockMsg) return lockMsg;
  }
  const scopeVerdict = checkModelScope({
    model: target,
    cwd: args.cwd,
    modelRegistry: args.modelRegistry,
    callerSupplied: fromParams,
    agentLabel: args.agentLabel,
    modelInput: input,
  });
  if (scopeVerdict.kind === "error") {
    // kind:"error" は callerSupplied(= fromParams) が true のときだけ返る
    // （model-scope.ts）。!fromParams では到達不能のため分岐を持たない。
    if (fromParams) return scopeVerdict.message;
  }
  if (scopeVerdict.kind === "warn") args.notifyWarning?.(scopeVerdict.message);
  const session = args.session;
  if (!session) return undefined;
  try {
    if (session.model?.provider === target.provider && session.model?.id === target.id) {
      return undefined;
    }
    await session.setModel(target);
    if (args.invocation) {
      const { modelName, modelId } = describeModel(target);
      args.invocation.modelName = modelName;
      args.invocation.modelId = modelId;
    }
  } catch (err) {
    if (fromParams) {
      return `Failed to switch model on resume: ${err instanceof Error ? err.message : String(err)}`;
    }
    /* frontmatter への復帰失敗は握って続行 */
  }
  return undefined;
}
