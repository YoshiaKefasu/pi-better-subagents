import { describe, expect, it } from "vitest";
import { buildResolvedModelAndFallbacks, guardModelLock, resolveAgentInvocationConfig, resolveChainModel, resolveModelWithFrontmatterFallbacks } from "../src/invocation-config.js";
import type { ModelRegistry } from "../src/model-resolver.js";
import type { AgentConfig } from "../src/types.js";

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "Explore",
    description: "Explore",
    builtinToolNames: ["read"],
    extensions: false,
    skills: false,
    systemPrompt: "Test agent",
    promptMode: "replace",
    inheritContext: false,
    isolated: false,
    ...overrides,
  };
}

describe("resolveAgentInvocationConfig", () => {
  it("prefers agent config over tool-call params for locked fields", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        model: "provider/config-model",
        thinking: "high",
        maxTurns: 42,
        inheritContext: false,
        isolated: false,
        isolation: "worktree",
      }),
      {
        model: "provider/param-model",
        thinking: "minimal",
        max_turns: 1,
        inherit_context: true,
        isolated: true,
        isolation: "worktree",
      },
    );

    expect(resolved.modelInput).toBe("provider/param-model");
    expect(resolved.modelFromParams).toBe(true);
    expect(resolved.thinking).toBe("minimal");
    expect(resolved.maxTurns).toBe(42);
    expect(resolved.inheritContext).toBe(false);
    expect(resolved.isolated).toBe(false);
    expect(resolved.isolation).toBe("worktree");
  });

  it("uses tool-call params when no agent config is available", () => {
    const resolved = resolveAgentInvocationConfig(undefined, {
      model: "provider/param-model",
      thinking: "minimal",
      max_turns: 3,
      inherit_context: true,
      isolated: true,
      isolation: "worktree",
    });

    expect(resolved.modelInput).toBe("provider/param-model");
    expect(resolved.modelFromParams).toBe(true);
    expect(resolved.thinking).toBe("minimal");
    expect(resolved.maxTurns).toBe(3);
    expect(resolved.inheritContext).toBe(true);
    expect(resolved.isolated).toBe(true);
    expect(resolved.isolation).toBe("worktree");
  });

  it("lets parent fill in booleans when config leaves them undefined", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        inheritContext: undefined,
        isolated: undefined,
      }),
      {
        inherit_context: true,
        isolated: true,
      },
    );

    expect(resolved.inheritContext).toBe(true);
    expect(resolved.isolated).toBe(true);
  });

  it("defaults booleans to false when neither config nor params set them", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({
        inheritContext: undefined,
        isolated: undefined,
      }),
      {},
    );

    expect(resolved.inheritContext).toBe(false);
    expect(resolved.isolated).toBe(false);
  });

  // "off" exists so a model that cannot bring itself to omit an optional field
  // has a legal way to say no (#231). It is an input spelling only — the
  // resolver collapses it to undefined so no consumer downstream grows a branch.
  it('collapses a param isolation of "off" to undefined', () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: undefined }), { isolation: "off" });
    expect(resolved.isolation).toBeUndefined();
  });

  // Agent config outranks tool-call params, so "off" in frontmatter is the only
  // way to veto a caller's worktree — before #231 no value could do this.
  it('lets a config isolation of "off" veto a param "worktree"', () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: "off" }), { isolation: "worktree" });
    expect(resolved.isolation).toBeUndefined();
  });

  it('still honours a param "worktree" when the config leaves isolation unset', () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: undefined }), { isolation: "worktree" });
    expect(resolved.isolation).toBe("worktree");
  });

  it("drops worktree isolation when the project disallows it", () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: "worktree" }), { isolation: "worktree" }, { worktreeAllowed: false });
    expect(resolved.isolation).toBeUndefined();
  });

  it("keeps worktree isolation when the project allows it", () => {
    const resolved = resolveAgentInvocationConfig(makeConfig({ isolation: "worktree" }), {}, { worktreeAllowed: true });
    expect(resolved.isolation).toBe("worktree");
  });
});


describe("resolveAgentInvocationConfig — model and thinking overrides", () => {
  it("allows caller parameters to outrank agent file frontmatter", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({ model: "provider/config-model", thinking: "low" }),
      { model: "provider/param-model", thinking: "max" },
    );

    expect(resolved.modelInput).toBe("provider/param-model");
    expect(resolved.modelFromParams).toBe(true);
    expect(resolved.thinking).toBe("max");
  });

  it("uses agent config when caller does not specify model/thinking", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({ model: "provider/config-model", thinking: "low" }),
      {},
    );

    expect(resolved.modelInput).toBe("provider/config-model");
    expect(resolved.modelFromParams).toBe(false);
    expect(resolved.thinking).toBe("low");
  });

  it("records nothing in overridden", () => {
    const resolved = resolveAgentInvocationConfig(
      makeConfig({ model: "provider/same", thinking: "high" }),
      { model: "provider/same", thinking: "high" },
    );

    expect(resolved.overridden).toBeUndefined();
  });
});

describe("resolveModelWithFrontmatterFallbacks", () => {
  // params.model 明示時は modelInput が frontmatter を含まないため、
  // frontmatter 連鎖が丸ごと落ちて pendingFallbacks が空になる（即死原因）。
  // helper は実行モデルの後ろへ frontmatter 連鎖を重複排除して連結する。
  it("appends the frontmatter chain after a single explicit model", () => {
    expect(
      resolveModelWithFrontmatterFallbacks("provider/A", "provider/B, provider/C"),
    ).toEqual(["provider/B", "provider/C"]);
  });

  it("dedupes frontmatter entries already present in the explicit chain", () => {
    // 呼び出し側 "A, B" + frontmatter "B, C" → ["B", "C"]（B は2回目を skip）。
    expect(
      resolveModelWithFrontmatterFallbacks(
        "provider/A, provider/B",
        "provider/B, provider/C",
      ),
    ).toEqual(["provider/B", "provider/C"]);
  });

  it("never falls back to the model that is already executing", () => {
    // frontmatter 先頭が実行モデルと同一でも候補に入らない。
    expect(
      resolveModelWithFrontmatterFallbacks("provider/A", "provider/A, provider/C"),
    ).toEqual(["provider/C"]);
  });

  it("keeps the legacy slice(1) behavior when no param model was given", () => {
    // params 未指定時は modelInput が frontmatter 連鎖そのもの → 従来同様 tail のみ。
    expect(
      resolveModelWithFrontmatterFallbacks(
        "provider/B, provider/C",
        "provider/B, provider/C",
      ),
    ).toEqual(["provider/C"]);
  });

  it("returns undefined when there is nothing to fall back to", () => {
    expect(resolveModelWithFrontmatterFallbacks("provider/A", undefined)).toBeUndefined();
    expect(resolveModelWithFrontmatterFallbacks("provider/A", "")).toBeUndefined();
    expect(resolveModelWithFrontmatterFallbacks(undefined, undefined)).toBeUndefined();
  });
});

describe("resolveChainModel", () => {
  // Haiku is the common frontmatter head that has no auth in the target env;
  // flash is a registered model the chain should resolve to instead (#2564).
  const HAIKU = { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku" };
  const FLASH = { provider: "cli-router", id: "sensenova-6.8-flash", name: "SenseNova Flash" };
  const OPUS = { provider: "anthropic", id: "claude-opus-4-6", name: "Opus" };

  /** Registry that only knows the given models. */
  function registryOf(models: any[]): ModelRegistry {
    const byKey = new Map(models.map(m => [`${m.provider}/${m.id}`, m]));
    return {
      find: (_p: string, _id: string) => byKey.get(`${_p}/${_id}`) ?? undefined,
      getAvailable: () => models,
    } as ModelRegistry;
  }

  it("resolves the head when it is available", () => {
    const r = registryOf([HAIKU]);
    expect(resolveChainModel("anthropic/claude-haiku-4-5, cli-router/sensenova-6.8-flash", r))
      .toEqual({ resolved: HAIKU, fallbacks: ["cli-router/sensenova-6.8-flash"] });
  });

  it("skips an unregistered head and adopts the next available chain entry", () => {
    // The branch the requirement is about: an unresolvable head must not fail
    // the whole call when a later chain entry is registered.
    const r = registryOf([FLASH]);
    expect(resolveChainModel("anthropic/claude-haiku-4-5, cli-router/sensenova-6.8-flash", r))
      .toEqual({ resolved: FLASH, fallbacks: [] });
  });

  it("returns undefined when no chain entry is available", () => {
    const r = registryOf([HAIKU]);
    expect(resolveChainModel("openai/gpt-9, anthropic/nope", r)).toBeUndefined();
  });

  it("does not include entries before the adopted one in fallbacks", () => {
    // An entry that already failed to resolve is never retried at switch time.
    const r = registryOf([OPUS]);
    expect(resolveChainModel("anthropic/claude-haiku-4-5, anthropic/claude-opus-4-6", r))
      .toEqual({ resolved: OPUS, fallbacks: [] });
  });

  it("returns undefined for an empty chain", () => {
    expect(resolveChainModel("", registryOf([HAIKU]))).toBeUndefined();
  });
});

describe("buildResolvedModelAndFallbacks", () => {
  const HAIKU = { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku" };

  it("combines the chain tail with a de-duplicated frontmatter chain", () => {
    // params.model "A, B" → A adopted; tail [B]; frontmatter "B, C" → C added (B dup).
    const built = buildResolvedModelAndFallbacks(
      { resolved: HAIKU, fallbacks: ["provider/B"] },
      "provider/A, provider/B",
      "provider/B, provider/C",
    );
    expect(built.model).toBe(HAIKU);
    expect(built.fallbacks).toEqual(["provider/B", "provider/C"]);
  });

  it("omits the frontmatter chain already present in the model input", () => {
    // No params.model → modelInput is the frontmatter chain; A adopted, tail [B];
    // frontmatter "A, B" adds nothing new (both seen) → tail stays [B].
    const built = buildResolvedModelAndFallbacks(
      { resolved: HAIKU, fallbacks: ["provider/B"] },
      "provider/A, provider/B",
      "provider/A, provider/B",
    );
    expect(built.fallbacks).toEqual(["provider/B"]);
  });

  it("returns undefined fallbacks when nothing remains", () => {
    const built = buildResolvedModelAndFallbacks(
      { resolved: HAIKU, fallbacks: [] },
      "provider/A",
      undefined,
    );
    expect(built.fallbacks).toBeUndefined();
  });
});

describe("guardModelLock", () => {
  const LOCKED = { provider: "provider", id: "locked", name: "locked" };
  const OTHER = { provider: "provider", id: "other", name: "other" };

  function makeRegistry(models: { provider: string; id: string; name?: string }[]): ModelRegistry {
    return {
      find: (provider, modelId) => models.find(m => m.provider === provider && m.id === modelId),
      getAll: () => models,
      getAvailable: () => models,
    };
  }

  const registry = makeRegistry([LOCKED, OTHER]);

  it("passes through when fallback is allowed (the default)", () => {
    expect(
      guardModelLock({
        allowFallback: true,
        modelRegistry: registry,
        frontmatterModel: "provider/locked",
        requestedModel: OTHER as never,
        agentLabel: "Explore",
      }),
    ).toBeUndefined();
  });

  it("passes through when the frontmatter pins no model", () => {
    // Nothing to lock — refusing here would break every parent-inherited agent.
    expect(
      guardModelLock({
        allowFallback: false,
        modelRegistry: registry,
        frontmatterModel: undefined,
        requestedModel: OTHER as never,
        agentLabel: "Explore",
      }),
    ).toBeUndefined();
  });

  it("passes through when no model was resolved for the request", () => {
    expect(
      guardModelLock({
        allowFallback: false,
        modelRegistry: registry,
        frontmatterModel: "provider/locked",
        requestedModel: undefined,
        agentLabel: "Explore",
      }),
    ).toBeUndefined();
  });

  it("passes through when the requested model IS the locked model", () => {
    expect(
      guardModelLock({
        allowFallback: false,
        modelRegistry: registry,
        frontmatterModel: "provider/locked",
        requestedModel: LOCKED as never,
        agentLabel: "Explore",
      }),
    ).toBeUndefined();
  });

  it("refuses a switch to a different model while locked", () => {
    const msg = guardModelLock({
      allowFallback: false,
      modelRegistry: registry,
      frontmatterModel: "provider/locked",
      requestedModel: OTHER as never,
      agentLabel: "Explore",
    });
    expect(msg).toBeDefined();
    expect(msg).toContain("provider/locked");
    expect(msg).toContain("provider/other");
    expect(msg).toContain("Explore");
    expect(msg).toContain("Allow agent switching model: off");
  });

  it("passes through when the frontmatter model cannot be resolved", () => {
    // A broken pin must not hard-fail a resume that would otherwise work.
    expect(
      guardModelLock({
        allowFallback: false,
        modelRegistry: registry,
        frontmatterModel: "ghost/nonexistent",
        requestedModel: OTHER as never,
        agentLabel: "Explore",
      }),
    ).toBeUndefined();
  });
});
