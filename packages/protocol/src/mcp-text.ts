/** Capacity of one tool response's text blocks in UTF-8, excluding the RPC
 * envelope. This is a page budget, not a bound on the source or the model. */
export const MCP_TEXT_MAX_BYTES = 128 * 1024;
// Existing archive indexes count Unicode code points per virtual line.
export const MCP_ARCHIVE_LINE_WIDTH = 240;
const DEFAULT_PAGE_BYTES = 8 * 1024;

export function isMcpTextBudget(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function mcpTextBudget(inlineTextBytes?: number): number {
  return isMcpTextBudget(inlineTextBytes) ? Math.min(inlineTextBytes, MCP_TEXT_MAX_BYTES) : DEFAULT_PAGE_BYTES;
}

/** Keep the existing receipt when presenting a partial result. Never infer
 * completion from omitted data or promote fields from untrusted nested text. */
export function mcpOutcome(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const fields = value as Record<string, unknown>, facts: Record<string, unknown> = {};
  for (const k of ["ok", "isError", "side_effect", "published", "proposed", "background_running", "waiting"]) {
    if (typeof fields[k] === "boolean") facts[k] = fields[k];
  }
  for (const k of ["status", "state", "code", "id", "task_id", "taskId", "cardId", "ticket_id", "asset_id", "assetId",
    "operation_id", "request_id", "archive_id", "archive_status"]) {
    const v = fields[k];
    if ((typeof v === "string" && v.length <= 256) || Number.isSafeInteger(v)) facts[k] = v;
  }
  if (typeof fields.ref === "string" && /^result_[0-9a-f]{64}$/.test(fields.ref)) facts.ref = fields.ref;
  return facts;
}

/** Preserve only the operation's own fields. A partial list is never an
 * acknowledgement of missing items. The caller still applies redaction. */
export function mcpReceipt(value: unknown, budget = MCP_TEXT_MAX_BYTES): Record<string, unknown> | undefined {
  const facts = mcpOutcome(value);
  const source = value as Record<string, unknown> | null;
  if (facts.archive_id && source?.read_with === "kulo_tool_output_read") facts.read_with = source.read_with;
  const list = source?.receipts;
  if (!Object.keys(facts).length && !Array.isArray(list)) return;
  const receipt: Record<string, unknown> = {
    ...facts, truncated: true, note: "Partial result. Check existing state before acting.",
  };
  const refs = source?.result_refs;
  if (Array.isArray(refs) && typeof facts.task_id === "string" && !Array.isArray(list)) {
    const encoder = new TextEncoder();
    const selected = refs.flatMap<Record<string, unknown>>(item => {
      const { asset_id, ref } = mcpOutcome(item);
      if (!ref || !item || typeof item !== "object") return [];
      return asset_id ? [{ asset_id, ref }] : item.field === "deliverable" ? [{ field: "deliverable", ref }] : [];
    });
    if (selected.length === refs.length && encoder.encode(JSON.stringify({ ...receipt, result_refs: selected })).byteLength <= budget) {
      receipt.result_refs = selected;
    }
  }
  if (Array.isArray(list)) {
    const encoder = new TextEncoder();
    const bytes = (v: unknown) => encoder.encode(JSON.stringify(v)).byteLength;
    const entries: Record<string, unknown>[] = [];
    let remaining = budget - bytes({ ...receipt, receipts: [], receipts_incomplete: true });
    for (const item of list) {
      const entry = mcpOutcome(item);
      remaining -= bytes(entry) + (entries.length ? 1 : 0);
      if (remaining < 0) break;
      entries.push(entry);
    }
    receipt.receipts = entries;
    if (source?.receipts_incomplete === true || list.length > entries.length) receipt.receipts_incomplete = true;
  }
  return receipt;
}
