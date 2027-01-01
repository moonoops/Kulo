import { MCP_ARCHIVE_LINE_WIDTH, mcpOutcome, mcpReceipt } from "@kulo/protocol";
import { tryJson } from "./platform-fs.js";

type Content = { type: string; text?: string };
interface ToolReply {
  content: Content[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

const size = (text: string) => Buffer.byteLength(text, "utf8");

function prefixThatFits(source: string, room: number, render: (part: string) => string): string | undefined {
  let lo = 1, hi = Math.min(source.length, room), best: string | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const end = mid < source.length && /[\ud800-\udbff]/.test(source[mid - 1]!) ? mid - 1 : mid;
    if (end === 0) { lo = mid + 1; continue; }
    const s = render(source.slice(0, end));
    if (size(s) > room) hi = mid - 1;
    else { best = s; lo = mid + 1; }
  }
  return best;
}

// This is deliberately the last step, after redaction. Never call a tool,
// grant access or interpret a missing response as an unsuccessful operation.
export function fitToolReply(reply: ToolReply, budget: number): ToolReply {
  const [first, ...rest] = reply.content;
  const text = first?.text ?? "";
  const room = budget - rest.reduce((n, b) => n + (b.type === "text" ? size(b.text ?? "") : 0), 0);
  if (size(text) <= room) return reply;
  const preflight = reply.structuredContent;
  const value = !reply.isError ? tryJson(text) : undefined;
  const facts = mcpOutcome(value ?? preflight);
  const short = (s: string) => ({ ...reply, content: [{ type: "text", text: s }, ...rest] });
  const message = preflight?.side_effect === false
    ? preflight.code === "invalid_arguments" && preflight.recovery !== "change_method"
      ? "Invalid arguments. No action taken." : "Stop. No action taken. Do not repeat."
    : reply.isError ? "Result unconfirmed. Check state. Do not repeat."
    : "Partial result. Check existing state before acting.";
  // A text-only receiver must know that no screenshot was delivered. Preserve
  // notices separately from the optional preview, even when the latter is cut.
  const row = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  // A trajectory warning can be triggered by the call itself. Preserve the
  // page contract only with a provable one-to-one source offset mapping.
  if ((row?.contentProvided === true || row?.transcriptProvided === true) && typeof row.text === "string" && typeof row.offset === "number"
      && Number.isSafeInteger(row.offset) && row.offset >= 0 && !row.redacted &&
      row.offset + row.text.length === (row.nextOffset ?? row.totalLength)) {
    const start = row.offset;
    const page = prefixThatFits(row.text, room, part => JSON.stringify({
      ...row, text: part, ...(row.returnedLength !== undefined && { returnedLength: part.length }), nextOffset: start + part.length, truncated: true,
    }));
    if (page) return short(page);
  }
  if ((row?.status === "ok" || row?.read_with === "kulo_tool_output_read") && typeof row.archive_id === "string" && typeof row.text === "string"
      && typeof row.start_line === "number" && Number.isSafeInteger(row.start_line) && row.start_line > 0
      && typeof row.end_line === "number" && Number.isSafeInteger(row.end_line) && row.end_line >= row.start_line) {
    const page = fitArchivePage(row, row.text, row.start_line, row.end_line, room);
    if (page) return short(page);
  }
  const note = row?.contentProvided === false && typeof row.note === "string" ? row.note : undefined;
  const receipt = { ...(mcpReceipt(value, room) ?? facts), truncated: true, note: note ?? message };
  const base = JSON.stringify(receipt);
  if (size(base) <= room) {
    // Only shorten the optional display copy. Never expose a cursor or a
    // contentProvided=true flag for ranges that were not actually sent.
    return short(prefixThatFits(text, room, preview => JSON.stringify({ ...receipt, preview })) ?? base);
  }
  const compact = JSON.stringify({ ...facts, truncated: true, ...(note && { contentProvided: false }),
    ...(Array.isArray(row?.receipts) && { receipts_incomplete: true }) });
  if (Object.keys(facts).length && !reply.isError && size(compact) <= room) return short(compact);
  if (reply.isError && size(message) <= room) return short(message);
  // Even the minimum receipt won't fit. Keep transport failure distinct
  // from business failure and never issue an input correction for it.
  const guarded = rest.some(b => b.type === "text");
  const warning = guarded ? "Stop. Check state. Do not repeat." : "Result unknown. Do not repeat.";
  return {
    isError: true,
    structuredContent: preflight ?? { code: "receipt_too_large", truncated: true },
    content: size(warning) <= budget ? [{type: "text", text: warning}] : [],
  };
}

// The Hub already fits complete segments. When a later warning or a failed
// restoration reduces the budget, expose only whole segments again. An
// archive cursor counts virtual lines, not JS characters or UTF-8 bytes.
function fitArchivePage(row: Record<string, unknown>, text: string, start: number, end: number, room: number) {
  const boundaries: number[] = [];
  let width = 0;
  for (let i = 0; i < text.length;) {
    const code = text.codePointAt(i)!;
    if (code === 10) {
      boundaries.push(++i);
      width = 0;
    } else if (code === 13 && text[i + 1] === "\n") {
      i++;
    } else {
      if (width === MCP_ARCHIVE_LINE_WIDTH) { boundaries.push(i); width = 0; }
      width++;
      i += code > 0xffff ? 2 : 1;
    }
  }
  if (width || boundaries.length < end - start + 1) boundaries.push(text.length);
  if (boundaries.length !== end - start + 1) return;
  let lo = 1, hi = boundaries.length - 1, best: string | undefined;
  while (lo <= hi) {
    const count = (lo + hi) >>> 1;
    const value = JSON.stringify({ ...row, text: text.slice(0, boundaries[count - 1]),
      end_line: start + count - 1, next_line: start + count, truncated: true });
    if (size(value) > room) hi = count - 1;
    else { best = value; lo = count + 1; }
  }
  return best;
}
