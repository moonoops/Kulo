import { mcpOutcome, mcpReceipt } from "@kulo/protocol";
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
  if (row?.contentProvided === true && typeof row.text === "string" && typeof row.offset === "number"
      && Number.isSafeInteger(row.offset) && row.offset >= 0 && !row.redacted &&
      row.offset + row.text.length === (row.nextOffset ?? row.totalLength)) {
    const start = row.offset;
    const page = prefixThatFits(row.text, room, part => JSON.stringify({
      ...row, text: part, nextOffset: start + part.length, truncated: true,
    }));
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
