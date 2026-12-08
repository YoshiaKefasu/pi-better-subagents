/**
 * thought-loop-guard.ts — detects a subagent stuck repeating the same phrase
 * inside its own `thinking_delta` stream, and breaks it.
 *
 * This is the *thinking* twin of `loop-guard.ts` (which watches TOOL CALLS).
 * They are deliberately separate: a tool loop is judged per `beforeToolCall`
 * fingerprint, while a thinking loop is judged by scanning the accumulated
 * reasoning text. Different signals, different cadence, one responsibility each.
 *
 * The failure it exists for: a model emits `thinking_delta` forever without a
 * tool call or a body token, re-deriving the same sentence again and again (one
 * observed run burned 17 minutes / 65k+ tokens this way). It defeats the
 * {@link StreamIdleTimeoutGuard} because every delta counts as "activity" and
 * resets the silence window — the run looks alive while producing nothing.
 *
 * Detection is deliberately dumb and cheap (KISS): every delta is appended to a
 * running buffer, but the scan only runs every {@link SCAN_CHUNK_CHARS} chars
 * (or when a newline lands) and only over the trailing
 * {@link WINDOW_CHARS} characters. A single regex over a 6k window, ~every 32
 * chars, is O(1) in practice and never per-token.
 *
 * Two repetition shapes, because a stuck model loops in one of two ways:
 *
 *   A. **A repeated line/paragraph.** The same non-trivial line appears four
 *      times running, newline-separated — the classic "I keep re-stating the
 *      plan" loop.
 *   B. **A repeated inline phrase.** The same 25–1000 char phrase is concatenated
 *      four times at the tail with only whitespace/punctuation between — the
 *      "the same clause, no newlines, forever" loop.
 *
 * Both require four IDENTICAL repetitions of a MEANINGFUL unit (≥
 * {@link MIN_UNIT_CHARS} after normalizing whitespace, not pure punctuation),
 * so ordinary reasoning that merely revisits a short phrase — or bullet
 * headings, or symbol runs — never trips it.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Minimum meaningful length (normalized chars) of a unit considered for repetition. */
export const MIN_UNIT_CHARS = 25;
/**
 * Minimum number of words in a unit that carries NO CJK character. Char length
 * alone is too weak a floor (a run of symbols passes it), but for Latin text the
 * reliable signal is WORD count: a real reasoning line is several words long,
 * while a file path (`C:\Users\…`) or a table row (`| a | b | c |`) is one or a
 * few "words" no matter how long. CJK text has no spaces, so for it we fall back
 * to {@link MIN_UNIT_CHARS} instead (see {@link isMeaningful}).
 */
export const MIN_UNIT_WORDS = 4;
/** How many identical repetitions complete a thinking loop. */
export const THOUGHT_LOOP_THRESHOLD = 4;
/** Min length of an inline phrase pattern-B will consider (same floor as a line). */
export const MAX_INLINE_PHRASE_CHARS = 1000;
/**
 * How many lines of the trailing window the block detector ({@link scanLines})
 * considers as a repeating block. k=1 is a single line; k=2..4 catch a multi-line
 * unit (e.g. a 2-line plan) restated verbatim four times. Bounded so the scan
 * stays O(k²) over at most {@link WINDOW_CHARS} of text.
 */
export const MAX_BLOCK_LINES = 4;
/**
 * Only this many chars of the trailing single (newline-free) line are examined
 * by the inline detector. A phrase is 25–1000 chars, so four copies fit in
 * 4000 — this cap keeps the bounded scan from ever running away.
 */
export const INLINE_TAIL_CHARS = MAX_INLINE_PHRASE_CHARS * THOUGHT_LOOP_THRESHOLD;
/** Scan at most this often: run the check every N accumulated chars or on a newline. */
export const SCAN_CHUNK_CHARS = 32;
/** Only the trailing this-many chars are scanned, bounding the work per check. */
export const WINDOW_CHARS = 6000;
/**
 * Auto-resend budget: how many times a single run may fire "KISS…進めなさい"
 * after aborting a thinking loop. The first firing is 1; reaching
 * {@link MAX_THOUGHT_LOOP_RESENDS} + 1 firings means the resends did not break
 * the loop, so the run is terminated with an explicit error instead of burning
 * the budget forever.
 */
export const MAX_THOUGHT_LOOP_RESENDS = 3;

/** The steering prompt re-sent to break a detected thinking loop. */
export const THOUGHT_LOOP_KICK_PROMPT = "KISSで考えすぎるな！進めなさい";

/**
 * Thrown/returned when the KICK resend budget is spent without breaking the loop.
 *
 * Deliberately a DISTINCT error type carrying a FIXED message: it must never be
 * mistaken for a retryable stream/transient failure. `classifyRetryFailureFamily`
 * classifies by substring match over the (cause-flattened, lowercased) message, so
 * embedding the repeated `unit` verbatim would risk a unit that happens to contain
 * "connection reset" / "socket hang up" etc. being swallowed into a stream retry —
 * the one thing a loop exhaustion must never do. So only the unit's LENGTH is
 * reported, never its text, and the class gives callers an `instanceof` test that
 * no substring can spoof.
 */
export class ThoughtLoopExhaustedError extends Error {
  constructor(info: ThoughtLoopInfo | undefined) {
    const chars = info ? info.unit.length : 0;
    super(
      `思考ループが解消せず打ち切り：同じフレーズを${THOUGHT_LOOP_THRESHOLD}回反復（反復ユニット ${chars} 文字）したまま、再送${MAX_THOUGHT_LOOP_RESENDS}回でも抜けられませんでした。`
    );
    this.name = "ThoughtLoopExhaustedError";
  }
}

/**
 * Collapse horizontal whitespace within a line to a single space and trim each
 * line, dropping empty lines. Crucially the NEWLINES are preserved: the detector
 * needs the line structure to judge "the same line four times running". Two
 * lines that differ only in line-wrap or indentation compare equal (same
 * thought), but two genuinely different lines stay different.
 */
function normalize(text: string): string {
  return text
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0)
    .join("\n");
}

/**
 * Characters that may separate two adjacent copies of an inline phrase. A space
 * for Latin text; the CJK/Latin sentence marks for the no-space scripts where
 * copies run together but still end in a period. Zero-width (nothing between
 * copies) is handled separately — see {@link INLINE_SEPARATORS}.
 */
const INLINE_SEPARATORS = " 、。，,.";

function isCjk(text: string): boolean {
  return /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(text);
}

/**
 * A unit is only loop-worthy if it carries real CONTENT, not just structure.
 *
 * Two regimes, because the meaningfulness signal differs by script:
 *   - **CJK text** (no spaces): require {@link MIN_UNIT_CHARS} characters that
 *     are letters/numbers. A 25+ char run of CJK is a real sentence.
 *   - **Latin / symbol text** (space-separated): require at least
 *     {@link MIN_UNIT_WORDS} words that each contain a letter or digit.
 *
 * This is what keeps a file path (`C:\Users\…` — one "word") or a table row
 * (`| a | b | c |` — words with no letters/digits beyond `a`,`b`,`c`) from
 * tripping the guard when a tool-heavy thought happens to echo them four times.
 */
function isMeaningful(unit: string): boolean {
  const norm = normalize(unit);
  if (norm.length < MIN_UNIT_CHARS) return false;
  const stripped = norm.replace(/\s+/g, " ");
  if (isCjk(stripped)) {
    // CJK: a meaningful sentence is a run of CJK chars long enough to be real.
    const cjkish = stripped.replace(/[^\p{L}\p{N}]/gu, "");
    return cjkish.length >= MIN_UNIT_CHARS;
  }
  // Latin / symbol: require MIN_UNIT_WORDS words that each carry a letter/digit.
  const words = stripped.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w));
  return words.length >= MIN_UNIT_WORDS;
}

/** Why the guard fired — surfaced to the parent when the resend budget is exhausted. */
export interface ThoughtLoopInfo {
  /** The phrase that repeated (normalized, trimmed for display). */
  unit: string;
  /** How many identical repetitions were seen (always {@link THOUGHT_LOOP_THRESHOLD}). */
  count: number;
}

/**
 * Per-session thinking-loop detector. One instance per subagent session, held in
 * a {@link WeakMap} so the accumulated buffer survives the many events of a run.
 */
export class ThoughtLoopGuard {
  /** Everything this run has streamed into `thinking_delta`, bounded by the window. */
  private buffer = "";
  /** Chars accumulated since the last scan — the cheap gate on how often we scan. */
  private sinceScan = 0;
  /**
   * Latch: once a loop is detected in the current turn we stop scanning and stop
   * re-firing, because the abort is fire-and-forget — it settles the in-flight
   * prompt asynchronously, and more deltas can still arrive before it lands.
   * Without this, every one of those trailing deltas would re-fire.
   */
  private fired = false;
  /** How many "KISS…進めなさい" resends this run has already spent. */
  private resends = 0;
  /** Set on the firing that exhausted the budget — the runner turns it into an error. */
  private exhaustedInfo: ThoughtLoopInfo | undefined;
  /** The most recent firing — what the last detection saw. Cleared on consume. */
  private lastInfo: ThoughtLoopInfo | undefined;

  /** Whether `loopDetectionEnabled: false` removed this guard. */
  isEnabled(): boolean {
    return this.enabled;
  }

  constructor(private readonly enabled: boolean) {}

  /**
   * Feed one `thinking_delta`. Returns the loop info on the delta that completes
   * a loop (the only delta that fires), otherwise undefined.
   *
   * Cheap by construction: appends always, scans only every
   * {@link SCAN_CHUNK_CHARS} chars or on a newline, and never once latched.
   */
  observe(delta: string): ThoughtLoopInfo | undefined {
    if (!this.enabled || this.fired) return undefined;
    if (delta.length === 0) return undefined;

    this.buffer += delta;
    const hitNewline = delta.includes("\n");
    this.sinceScan += delta.length;
    // Keep the buffer bounded; only the tail is ever examined.
    if (this.buffer.length > WINDOW_CHARS * 2) {
      this.buffer = this.buffer.slice(-WINDOW_CHARS);
    }
    // Not a scan boundary yet — bail before doing any regex work.
    if (!hitNewline && this.sinceScan < SCAN_CHUNK_CHARS) return undefined;
    this.sinceScan = 0;

    const info = this.scan();
    if (info !== undefined) this.markFired();
    return info;
  }

  /**
   * Scan the trailing window for four identical repetitions.
   *
   * A regex-backreference approach is unreliable here — a greedy capture
   * swallows the whole run as ONE unit, so `(?: \1){3}` never matches (the real
   * text is "unit unit unit unit", not "(unit unit unit unit)(...)x3"). So both
   * shapes are checked explicitly and deterministically. The window is split
   * into lines ONCE here and handed to both detectors:
   *
   *   A. **A repeated block of lines** — the last k lines (k = 1..4) repeat four
   *      times running. k=1 is a restated sentence; k=2..4 catch a multi-line
   *      plan restated verbatim.
   *   B. **A repeated inline phrase** — the same phrase ENDING at the tail, four
   *      times, separated by a space/punctuation or by nothing (CJK has no
   *      spaces). End-anchored, so a prefix ("Let me think. " + phrase×N) still
   *      matches.
   */
  private scan(): ThoughtLoopInfo | undefined {
    const window = this.buffer.length > WINDOW_CHARS ? this.buffer.slice(-WINDOW_CHARS) : this.buffer;
    const normalized = normalize(window);
    if (normalized.length < MIN_UNIT_CHARS * THOUGHT_LOOP_THRESHOLD) return undefined;

    const lines = normalized.split("\n");
    const info = this.scanLines(lines) ?? this.scanInline(lines);
    if (info !== undefined) this.lastInfo = info;
    return info;
  }

  /**
   * Pattern A — a block of k consecutive lines (k = {@link MAX_BLOCK_LINES}
   * down to 1) repeated {@link THOUGHT_LOOP_THRESHOLD} times at the tail.
   *
   * `normalize` preserves the newline structure, so a unit is always a whole
   * number of lines and never spans a partial line. For each k the tail's last
   * `k × 4` lines must be four identical copies of the k-line block; a longer
   * run reports its tail-four (still the same block). The smallest matching k
   * wins, so a single-line loop reports k=1 rather than a larger block.
   */
  private scanLines(lines: string[]): ThoughtLoopInfo | undefined {
    if (lines.length < THOUGHT_LOOP_THRESHOLD) return undefined;
    for (let k = 1; k <= MAX_BLOCK_LINES; k++) {
      const span = k * THOUGHT_LOOP_THRESHOLD;
      if (lines.length < span) break;
      const start = lines.length - span;
      const unit = lines.slice(start, start + k).join("\n");
      if (unit.length < MIN_UNIT_CHARS || !isMeaningful(unit)) continue;
      let allMatch = true;
      for (let rep = 1; rep < THOUGHT_LOOP_THRESHOLD; rep++) {
        const block = lines.slice(start + rep * k, start + (rep + 1) * k).join("\n");
        if (block !== unit) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;
      return { unit, count: THOUGHT_LOOP_THRESHOLD };
    }
    return undefined;
  }

  /**
   * Pattern B — four inline copies of a phrase ENDING at the tail of the last
   * line, with no newline between them. End-anchored: the phrase must END at the
   * end of the tail line, so a prefix before the run ("Let me think. " +
   * phrase×N) still matches. Separators may be a space, one of the CJK/Latin
   * sentence marks, or NOTHING (CJK runs copies together with no separator).
   *
   * PREFIX-INDEPENDENT by construction: we do NOT derive the phrase length from
   * the whole tail (a prefix on the same line makes the total length indivisible
   * and would hide the loop forever). Instead we measure the repeat PERIOD
   * directly from the end — find the shortest `stride` such that sliding back by
   * `stride` keeps matching — and then require the last {@link THOUGHT_LOOP_THRESHOLD}
   * strides to be identical copies of the same phrase. So a prefix of ANY length
   * before the run (English, spaced or not) can't mask a real 4× repetition.
   * Only the {@link INLINE_TAIL_CHARS} tail is examined, so the work per scan is
   * bounded regardless of buffer length.
   */
  private scanInline(lines: string[]): ThoughtLoopInfo | undefined {
    const lastLine = lines[lines.length - 1] ?? "";
    if (lastLine.length < MIN_UNIT_CHARS * THOUGHT_LOOP_THRESHOLD) return undefined;
    const tail = lastLine.slice(-INLINE_TAIL_CHARS);
    const len = tail.length;

    // stride = phrase length + separator width. sep ∈ {1 (space/sentence mark),
    // 0 (CJK, copies run together)}. Copy `rep` (rep=0 is the LAST copy) ends at
    // `len - rep*stride` and spans `[len-(rep+1)*stride+sep, len-rep*stride)`,
    // so copies END `stride` apart while the arbitrary prefix sits before copy
    // (THRESHOLD-1) — prefix length never enters the arithmetic. Need ≥4 copies
    // to fit: copy (THRESHOLD-1) starts at `len-THRESHOLD*stride+sep ≥ 0`.
    const maxStride = Math.floor((len + 1) / THOUGHT_LOOP_THRESHOLD);
    for (const sep of [1, 0]) {
      for (let stride = MIN_UNIT_CHARS + sep; stride <= maxStride; stride++) {
        const L = stride - sep;
        if (L > MAX_INLINE_PHRASE_CHARS) break;
        const unit = tail.slice(len - stride + sep, len);
        if (unit.length !== L) continue;
        // A no-separator (sep=0) run is only meaningful for CJK: those scripts have
        // no spaces, so copies abut directly. This is also what keeps tabular DATA
        // from tripping the guard — a table row repeats as
        // `| a | b | c || a | b | c |…` with NO delimiter between copies, so it
        // looks exactly like a CJK no-separator run, but it isn't CJK. Requiring the
        // unit to BE CJK admits the real Japanese loop and rejects the data row
        // (and any Latin text, which always carries spaces → the sep=1 path).
        if (sep === 0 && !isCjk(unit)) continue;
        let ok = true;
        for (let rep = 1; rep < THOUGHT_LOOP_THRESHOLD; rep++) {
          const start = len - (rep + 1) * stride + sep;
          // Copy `rep` (rep=0 is the last copy) must match. It also needs an allowed
          // separator before it (the delimiter to the copy AFTER it) — EXCEPT the
          // first copy (rep = THRESHOLD-1), which may abut the arbitrary prefix
          // (that's the prefix escape). Copies 1..THRESHOLD-2 sit strictly between
          // two copies, so their leading separator is required.
          const needSep = sep === 1 && rep < THOUGHT_LOOP_THRESHOLD - 1;
          if (tail.slice(start, start + L) !== unit
            || (needSep && !INLINE_SEPARATORS.includes(tail[start - 1]))) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        if (!isMeaningful(unit)) continue;
        return { unit, count: THOUGHT_LOOP_THRESHOLD };
      }
    }
    return undefined;
  }

  /**
   * Latch the guard so the trailing deltas of the aborted prompt cannot re-fire.
   * Public: the runner calls {@link observe}, and on a hit aborts the session.
   * The abort settles asynchronously, so more deltas can still arrive first —
   * they must not re-fire.
   */
  markFired(): void {
    this.fired = true;
  }

  /**
   * Consume the firing, deciding what the runner should do next. One-shot: the
   * first read clears the latch and empties the buffer (so scanning re-arms); a
   * second read before the next fire returns `"none"`.
   *
   *   - loop resends left → returns `"resend"` and spends one of the
   *     {@link MAX_THOUGHT_LOOP_RESENDS}; the runner sends
   *     {@link THOUGHT_LOOP_KICK_PROMPT} and a following {@link resetTurn}
   *     clears the spent buffer.
   *   - budget spent → caches {@link exhaustedInfo} (from {@link lastInfo}, the
   *     loop that actually exhausted the budget) and returns `"exhausted"`
   *     once; later consumes return `"none"` until {@link reset} restores the
   *     budget.
   *   - nothing fired → `"none"`.
   */
  consumeFired(): "resend" | "exhausted" | "none" {
    if (!this.fired) return "none";
    this.fired = false;
    this.buffer = "";
    this.sinceScan = 0;
    if (this.resends >= MAX_THOUGHT_LOOP_RESENDS) {
      // Surface the loop that actually exhausted the budget, not a generic label.
      this.exhaustedInfo ??= this.lastInfo ?? { unit: "(thinking loop)", count: THOUGHT_LOOP_THRESHOLD };
      return "exhausted";
    }
    this.resends++;
    this.lastInfo = undefined;
    return "resend";
  }

  /**
   * The loop that exhausted the resend budget, for the runner's error. Only set
   * after {@link consumeFired} returned `"exhausted"`.
   */
  takeExhaustedInfo(): ThoughtLoopInfo | undefined {
    const info = this.exhaustedInfo;
    this.exhaustedInfo = undefined;
    return info;
  }

  /** Start a fresh turn: clear the buffer and re-arm scanning (the kick landed). */
  resetTurn(): void {
    this.buffer = "";
    this.sinceScan = 0;
    this.fired = false;
  }

  /** Forget everything — used when a session is resumed so a stale buffer cannot fire. */
  reset(): void {
    this.resetTurn();
    this.resends = 0;
    this.exhaustedInfo = undefined;
  }
}

/** One guard per session, so the buffer/resend budget persist across a run's events. */
const guards = new WeakMap<AgentSession, ThoughtLoopGuard>();

/**
 * Get (or lazily create) the session's thinking-loop guard.
 *
 * No-op when `enabled` is false, so `loopDetectionEnabled: false` removes the
 * guard without touching the session — mirroring `installLoopGuard`.
 */
export function getThoughtLoopGuard(session: AgentSession, enabled: boolean): ThoughtLoopGuard | undefined {
  if (!enabled) return undefined;
  let guard = guards.get(session);
  if (!guard) {
    guard = new ThoughtLoopGuard(enabled);
    guards.set(session, guard);
  }
  return guard;
}

/**
 * Reset the guard installed on a session (no-op if none). Called on resume so a
 * streak/buffer accumulated before the pause cannot fire on the first delta of
 * the new run — the model is choosing afresh, not mid-loop.
 */
export function resetThoughtLoopGuard(session: AgentSession): void {
  guards.get(session)?.reset();
}
