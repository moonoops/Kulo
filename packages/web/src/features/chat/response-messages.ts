import { getMessageParts, type ChatDisplayItem, type LiveStreamState } from "@kulo/protocol";

const hasContent = (item: ChatDisplayItem) => Boolean(item.text.trim() || item.parts?.length || item.attachments?.length);
const mergeBy = <T>(a: T[] | undefined, b: T[] | undefined, key: (item: T) => string): T[] | undefined =>
  !a && !b ? undefined : [...new Map([...(a ?? []), ...(b ?? [])].map((i) => [key(i), i])).values()];

export function mergeResponseMessages<T extends ChatDisplayItem>(items: readonly T[]): T[] {
  const merged: T[] = [];
  for (const item of items) {
    if (item.role === "dispatch") continue;
    const prev = merged.at(-1);
    if (item.role !== "assistant" || item.responseId === undefined || prev?.role !== "assistant" || prev.responseId !== item.responseId) {
      merged.push(item);
      continue;
    }
    const prevParts = getMessageParts(prev);
    const ids = new Set(prevParts.map((p) => p.partId));
    merged[merged.length - 1] = {
      ...(hasContent(prev) || !hasContent(item) ? prev : item),
      text: [prev.text, item.text].filter(Boolean).join("\n\n"),
      parts: [...prevParts, ...getMessageParts(item).map((p) => (ids.has(p.partId) ? { ...p, partId: `${item.id}:${p.partId}` } : p))],
      attachments: mergeBy(prev.attachments, item.attachments, (a) => a.id),
      thinking: [prev.thinking, item.thinking].filter(Boolean).join("\n\n") || undefined,
      toolCalls: mergeBy(prev.toolCalls, item.toolCalls, (c) => c.id),
      sources: mergeBy(prev.sources, item.sources, (s) => s.url),
      searchSuggestions: mergeBy(prev.searchSuggestions, item.searchSuggestions, (s) => s),
    };
  }
  return merged;
}

export const liveResponseMessageId = (items: readonly ChatDisplayItem[], live: LiveStreamState): number | undefined => {
  const last = items.at(-1);
  return live.busy && live.responseId !== undefined && last?.role === "assistant" && last.responseId === live.responseId && hasContent(last) ? last.id : undefined;
};
