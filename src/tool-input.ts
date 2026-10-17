/**
 * tool-input.ts — One-line summary of a tool call's arguments.
 *
 * Both transcript surfaces (the conversation viewer and getAgentConversation)
 * use it when tool RESULTS are collapsed: hiding the output leaves the reader
 * with the tool's name and nothing it actually did, so the input takes the
 * result's place.
 */

/** Keys tried in order; the first present, non-empty string value wins. */
const SUMMARY_KEYS = [
  "command",
  "path",
  "pattern",
  "file_path",
  "prompt",
  "query",
  "url",
  "description",
  "agent_id",
  "subagent_type",
];

const MAX_VALUE_CHARS = 120;

/** Collapse whitespace so a multi-line value stays a single line. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function clip(value: string): string {
  return value.length > MAX_VALUE_CHARS ? `${value.slice(0, MAX_VALUE_CHARS)}...` : value;
}

/**
 * `command: ls -la` — the first summary key found in `args`, else a compact
 * (clipped) JSON snippet, else undefined when there is nothing to show.
 */
export function describeToolInput(args: unknown): string | undefined {
  if (args === null || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  for (const key of SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return `${key}: ${clip(oneLine(value))}`;
  }
  if (Object.keys(record).length === 0) return undefined;
  return clip(JSON.stringify(record));
}
