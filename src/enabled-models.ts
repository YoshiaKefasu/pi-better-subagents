/**
 * Reads `enabledModels` from pi's settings (global `<agentDir>/settings.json`
 * + project-local `<cwd>/.pi/settings.json`, project wins) and resolves
 * entries to concrete `provider/modelId` keys for scope validation.
 *
 * **Project overrides global**, mirroring pi's own `SettingsManager`
 * deep-merge behavior and matching the precedence we use for our own
 * `subagents.json` settings (see `src/settings.ts:loadSettings`). If
 * project file has `enabledModels` set, it wholly replaces global's
 * (array fields are replaced, not concatenated).
 *
 * **Limited subset of upstream's resolveModelScope.** We support exact
 * `provider/modelId` matching plus `*` / `?` glob patterns
 * (`anthropic/*`, `cli-router/*`). Upstream (pi-coding-agent's
 * `core/model-resolver.ts`) additionally supports bare model IDs without a
 * provider and thinking-level suffixes (`provider/*:high`). Those forms are
 * silently ignored here.
 *
 * Glob semantics deliberately mirror upstream's minimatch usage: a `*` never
 * crosses a `/`. `cli-router/*` therefore matches `cli-router/agy-gemini-3.8-flash`
 * but *not* `cli-router/cb/deepseek-v4.1-flash` — which is why pi's own settings
 * ship both a one-level and a two-level pattern.
 *
 * Example:
 *   enabledModels = ["anthropic/claude-sonnet-4-6", "anthropic/*"]
 *   → resolves to every available anthropic model
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ModelEntry } from "./model-resolver.js";

/** Minimal registry shape — only the methods resolveEnabledModels actually calls. */
export interface ModelRegistryRef {
  getAll(): unknown[];
  getAvailable?(): unknown[];
}

/** Paths to pi's settings.json files: [project, global] (project takes precedence). */
function settingsPaths(cwd: string): [project: string, global: string] {
  return [
    join(cwd, ".pi", "settings.json"),
    join(getAgentDir(), "settings.json"),
  ];
}

/** Read `enabledModels` from a single settings.json file. Undefined when missing or absent. */
function readField(path: string): string[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    if (Array.isArray(raw?.enabledModels)) return raw.enabledModels as string[];
  } catch {
    /* corrupt file — silent */
  }
  return undefined;
}

/**
 * Read enabledModels from pi's settings — project-local overrides global.
 * Mirrors pi's SettingsManager deep-merge for the `enabledModels` field
 * (and matches our own loadSettings precedence in src/settings.ts).
 * Returns undefined when neither file has the field.
 */
export function readEnabledModels(cwd: string): string[] | undefined {
  const [project, global] = settingsPaths(cwd);
  return readField(project) ?? readField(global);
}

/**
 * Resolve enabledModels patterns → Set<"provider/modelId"> (lowercase keys).
 *
 * Patterns are either exact `provider/modelId` or `*`/`?` globs, matched
 * case-insensitively. Patterns without a slash, or with a `:thinking` suffix,
 * are silently dropped. See module-level docstring for rationale.
 *
 * Cache: keyed on JSON.stringify(patterns) + mtime/size of *both*
 * project and global settings.json files. Re-resolves when either file
 * changes or the patterns argument differs.
 *
 * Returns undefined when no patterns are provided or no patterns match
 * (scope check becomes a no-op at the call site).
 */

// Module-level cache — invalidated when either settings.json changes or patterns differ.
let cachedAllowed: Set<string> | undefined;
let cachedHash = "";
let cachedPatternsKey = "";

/** mtime+size hash of one file, or "missing" if absent. */
function hashOf(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}-${s.size}`;
  } catch {
    return "missing";
  }
}

export function resolveEnabledModels(
  patterns: string[] | undefined,
  registry: ModelRegistryRef,
  cwd: string = process.cwd(),
): Set<string> | undefined {
  // Fast path: check cache (stat both project and global settings.json files)
  const patternsKey = JSON.stringify(patterns);
  const [project, global] = settingsPaths(cwd);
  const fileHash = `${hashOf(project)};${hashOf(global)}`;

  if (fileHash === cachedHash && patternsKey === cachedPatternsKey) {
    return cachedAllowed;
  }

  // Cache miss — resolve
  if (!patterns || patterns.length === 0) {
    cachedHash = fileHash;
    cachedPatternsKey = patternsKey;
    cachedAllowed = undefined;
    return undefined;
  }

  const available = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
  const allowed = new Set<string>();

  for (const pattern of patterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;  // skip empty/whitespace
    resolvePattern(trimmed, available, allowed);
  }

  const result = allowed.size > 0 ? allowed : undefined;
  cachedHash = fileHash;
  cachedPatternsKey = patternsKey;
  cachedAllowed = result;
  return result;
}



/**
 * True when `model` is in the allowed set. Centralizes the key format
 * (`provider/id` lowercase) so callers don't have to reproduce it —
 * both set-building (resolvePattern) and lookup go through `modelKey`.
 */
export function isModelInScope(
  model: { provider: string; id: string },
  allowed: Set<string>,
): boolean {
  return allowed.has(modelKey(model));
}

/** Canonical lowercase `provider/id` key for the allowed set. */
function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`.toLowerCase();
}

/**
 * Resolve one pattern into the allowed set.
 *
 * Delegates the match itself to `matchesEnabledModelPattern` so set-building
 * and the scope lookup in model-resolver.ts can never disagree about what a
 * pattern means.
 */
function resolvePattern(
  pattern: string,
  available: ModelEntry[],
  allowed: Set<string>,
): void {
  for (const m of available) {
    if (matchesEnabledModelPattern(pattern, m.provider, m.id)) allowed.add(modelKey(m));
  }
}

/** True when the pattern carries `*`/`?` wildcards (upstream treats these as globs). */
function isGlobPattern(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

/**
 * True when `provider`/`modelId` is selected by `pattern`.
 *
 * Single source of truth for enabledModels matching — used both to build the
 * allowed set here and to scope resolveModel's fuzzy candidates and its
 * "Available models:" error listing.
 *
 * A pattern without a `/` is never a match: bare model ids are ambiguous across
 * providers, and pi's picker always writes `provider/...`.
 */
export function matchesEnabledModelPattern(
  pattern: string,
  provider: string,
  modelId: string,
): boolean {
  const trimmed = pattern.trim();
  if (trimmed.indexOf("/") === -1) return false; // bare modelId not supported

  const fullId = `${provider}/${modelId}`;
  if (!isGlobPattern(trimmed)) return fullId.toLowerCase() === trimmed.toLowerCase();

  // Same two-step test as upstream: the full `provider/id` first, then the bare
  // id (which only helps for slash-containing ids like `cb/deepseek-v4.1-flash`).
  const re = globToRegExp(trimmed);
  return re.test(fullId) || re.test(modelId);
}

/**
 * Compile a glob pattern, cached because every registry entry is tested against
 * the same handful of patterns.
 *
 * `*` becomes `[^/]*` (not `.*`) to match upstream's minimatch semantics, where
 * a wildcard never crosses a `/`.
 */
const globCache = new Map<string, RegExp>();

function globToRegExp(pattern: string): RegExp {
  const cached = globCache.get(pattern);
  if (cached) return cached;
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  const re = new RegExp(`^${source}$`, "i");
  globCache.set(pattern, re);
  return re;
}
