import { MCP_TEXT_MAX_BYTES, mcpTextBudget, type MemoryHistoryRead } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { safeSliceEnd, safeSliceStart } from "./rawrag-chunker.js";

export function historyReadLimit(localLimit: number, inlineTextBytes?: number) {
  return inlineTextBytes === undefined ? localLimit : MCP_TEXT_MAX_BYTES;
}

/** Call only after reauthorizing the full turn. Cursors count source UTF-16
 * units, while the MCP budget includes the serialized fields and escapes. */
export function historyReadPage<T extends object>(
  source: string, range: MemoryHistoryRead, inlineTextBytes: number | undefined,
  render: (text: string, end: number, offset: number) => T, matchOffset = 0,
): T {
  const { offset = matchOffset, limit } = range;
  if (inlineTextBytes === undefined) {
    const text = source.slice(offset, offset + (limit ?? 3000));
    return render(text, offset + text.length, offset);
  }
  const budget = mcpTextBudget(inlineTextBytes);
  // The Env can still attach a reminder after dispatch. Give it the same
  // source coordinates as an attachment page so it can shorten it safely.
  const externalPage = (start: number, end: number) => ({
    ...render(source.slice(start, end), end, start),
    contentProvided: true, offset: start, totalLength: source.length,
  });
  // A hit near the end normally opens at the matching excerpt. With no
  // requested range, prefer the entire authorized turn when it fits.
  if (matchOffset > 0 && range.offset === undefined && limit === undefined && source.length <= budget) {
    const full = externalPage(0, source.length);
    if (Buffer.byteLength(JSON.stringify(full)) <= budget) return full;
  }
  let lo = safeSliceStart(source, offset + 1);
  if (safeSliceStart(source, offset) !== offset || (limit !== undefined && offset + limit < lo)) {
    throw new KuloHttpError(400, "invalid_history_range", "读取范围不能拆开一个字符，请沿用 nextOffset 并至少读取两个位置。");
  }
  let hi = Math.min(source.length, offset + Math.min(limit ?? budget, budget));
  // Try the largest page first. Reaching the end can remove the cursor
  // entirely and make the last page smaller than a shorter prefix.
  let best: T | undefined;
  for (let mid = hi; lo <= hi; mid = Math.floor((lo + hi) / 2)) {
    const end = safeSliceEnd(source, mid);
    const page = externalPage(offset, end);
    if (Buffer.byteLength(JSON.stringify(page)) <= budget) {
      best = page;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (!best) throw new KuloHttpError(413, "history_page_too_large", "返回空间不足，无法提供完整的原话页。");
  return best;
}
