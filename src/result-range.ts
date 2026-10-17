/**
 * result-range.ts — `offset`/`limit` line windowing for get_subagent_result.
 *
 * Counted from the LATEST line: `offset: 1` starts at the very last line,
 * `limit: N` takes the N lines above it. Omitting both is identity, so the
 * tool's output stays unchanged for callers that never asked for a window.
 */

export interface ResultRange {
  offset?: number;
  limit?: number;
}

/**
 * Return the `limit`-line window that starts `offset - 1` lines back from the
 * latest line of `text`. When the window cut anything, a
 * `[Showing lines X-Y of Z lines (offset: O, limit: L)]` note is appended;
 * a window that covers everything returns `text` untouched (no note).
 */
export function applyResultRange(text: string, range?: ResultRange): string {
  if (range?.offset === undefined && range?.limit === undefined) return text;
  const lines = text.split("\n");
  const total = lines.length;
  const offset = Math.max(1, range.offset ?? 1);
  // Exclusive end index counted from the START of the text: skipping
  // `offset - 1` lines off the latest end.
  const end = total - (offset - 1);
  const start = range.limit === undefined ? 0 : end - range.limit;
  if (start <= 0 && end >= total) return text; // window covers everything
  const from = Math.max(0, start);
  const to = Math.max(0, end);
  const shown = to > from ? `lines ${from + 1}-${to}` : "no lines";
  const limit = range.limit ?? "all";
  return `${lines.slice(from, to).join("\n")}\n\n[Showing ${shown} of ${total} lines (offset: ${offset}, limit: ${limit})]`;
}
