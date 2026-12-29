export type Page = { offset: number; nextOffset: number | null; chars: number; total: number };

// Half-open UTF-16 ranges, as returned by inspectAssetContent. Never
// allocate a buffer based on a reported file length.
export function coverage(pages: readonly Page[]): "none" | "partial" | "complete" | "unknown" {
  if (!pages.length) return "none";
  const { total } = pages[0]!;
  if (!Number.isSafeInteger(total) || total < 0) return "unknown";
  let cursor = 0, terminal = false;
  for (const p of [...pages].sort((a, b) => a.offset - b.offset)) {
    const end = p.offset + p.chars;
    if (p.total !== total || !Number.isSafeInteger(p.offset) || p.offset < 0 || !Number.isSafeInteger(p.chars) ||
        p.chars < 0 || end > total || (p.nextOffset === null ? end !== total : end !== p.nextOffset || end >= total || !p.chars)) return "unknown";
    if (p.offset <= cursor) cursor = Math.max(cursor, end);
    terminal ||= p.nextOffset === null;
  }
  if (!pages.some(p => p.chars > 0)) return "none";
  return terminal && cursor === total ? "complete" : "partial";
}
