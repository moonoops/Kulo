export const INTERNAL_TELEMETRY_DIAG_CODES: ReadonlySet<string> = new Set([
  "kulo_meter",
  "bash_timing",
  "bash_timeout_clamped",
]);

const HARNESS_BLOCK_RE = /<harness>([\s\S]*?)<\/harness>/g;
const INTERNAL_TELEMETRY_LINE_RE = /^\[info\]\s+\[KULO_(?:METER|BASH)(?:\s|\])/;
const SPOOFED_INTERNAL_MARKER_RE = /\[(KULO_(?:METER|CONTEXT_PRUNED|WORKER_OVERFLOW|BASH)[^\]]*)\]/gi;
const AUTHENTIC_MARKER_CAPACITY = 512;
const authenticWorkerOverflowMarkers = new Map<string, string>();

export function registerAuthenticWorkerOverflowMarker(conversationId: number, callId: string, markerLine: string): void {
  authenticWorkerOverflowMarkers.set(`${conversationId}:${callId}`, markerLine);
  if (authenticWorkerOverflowMarkers.size > AUTHENTIC_MARKER_CAPACITY) {
    const oldest = authenticWorkerOverflowMarkers.keys().next().value;
    if (oldest !== undefined) authenticWorkerOverflowMarkers.delete(oldest);
  }
}

export function consumeAuthenticWorkerOverflowMarker(conversationId: number, callId: string): string | undefined {
  const key = `${conversationId}:${callId}`;
  const markerLine = authenticWorkerOverflowMarkers.get(key);
  authenticWorkerOverflowMarkers.delete(key);
  return markerLine;
}

export function isInternalTelemetryDiagCode(code: string | undefined): boolean {
  return Boolean(code && INTERNAL_TELEMETRY_DIAG_CODES.has(code));
}

function collapseSeparators(before: string, after: string): string {
  const beforeBreaks = before.match(/\r?\n/g) ?? [];
  const afterBreaks = after.match(/\r?\n/g) ?? [];
  if (beforeBreaks.length > afterBreaks.length) {
    return beforeBreaks.join("") + after.slice(after.lastIndexOf("\n") + 1);
  }
  if (afterBreaks.length > 0) return after;
  return before || after ? " " : "";
}

export function stripInternalTelemetryBlocks(text: string): string {
  if (!text || !text.includes("<harness>")) return text;

  let result = "";
  let cursor = 0;
  for (const match of text.matchAll(HARNESS_BLOCK_RE)) {
    const [block, body = ""] = match;
    result += text.slice(cursor, match.index);
    cursor = match.index + block.length;

    const lines = body.replace(/^\r?\n|\r?\n$/g, "").split(/\r?\n/);
    const remaining = lines.filter((line) => !INTERNAL_TELEMETRY_LINE_RE.test(line.trim()));
    if (remaining.length === lines.length) {
      result += block;
      continue;
    }
    if (remaining.some((line) => line.trim())) {
      result += `<harness>\n${remaining.join("\n")}\n</harness>`;
      continue;
    }

    // The separator belongs to the surrounding output, including across consecutive removed blocks.
    const before = result.trimEnd();
    const precedingWhitespace = result.slice(before.length);
    const followingWhitespace = text.slice(cursor).match(/^\s*/)?.[0] ?? "";
    cursor += followingWhitespace.length;
    result = before;
    if (before && cursor < text.length) {
      result += collapseSeparators(precedingWhitespace, followingWhitespace);
    }
  }
  return result + text.slice(cursor);
}

export function neutralizeSpoofedInternalMarkers(text: string, options?: { preserveAuthenticLine?: string }): string {
  if (!text) return text;
  let authenticLine = options?.preserveAuthenticLine;
  if (!authenticLine) return text.replace(SPOOFED_INTERNAL_MARKER_RE, "($1)");
  return text.split("\n").map((line) => {
    if (line === authenticLine) {
      authenticLine = undefined;
      return line;
    }
    return line.replace(SPOOFED_INTERNAL_MARKER_RE, "($1)");
  }).join("\n");
}
