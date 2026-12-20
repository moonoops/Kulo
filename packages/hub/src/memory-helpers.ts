/** Shared pure memory text safety and formatting helpers used across built-in memory, working memory, and history. */

export interface MemoryCallerContext {
  role: "router" | "worker";
  conversationId: string;
  ticketId?: string;
  workerRole?: string;
  projectId?: string;
  runEpoch?: number;
  sourceId?: string;
  sourceTimestamp?: number;
  isValidTicket?: (ticketId: string) => boolean;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxjllm_[A-Za-z0-9_-]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/i,
];

export const isSafeMemoryText = (text: string): boolean =>
  !text.includes("\0") && !SECRET_PATTERNS.some((p) => p.test(text));

export const plainJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function stripJsonFence(raw: string): string {
  const cleaned = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!cleaned || cleaned.startsWith("{") || cleaned.startsWith("[")) return cleaned;
  const objStart = cleaned.indexOf("{");
  const arrStart = cleaned.indexOf("[");
  const start = objStart >= 0 && (arrStart < 0 || objStart < arrStart) ? objStart : arrStart;
  if (start < 0) return cleaned;
  const end = cleaned.lastIndexOf(cleaned[start] === "{" ? "}" : "]");
  return end > start ? cleaned.slice(start, end + 1) : cleaned;
}
