import { AssistantEntry, ToolResultEntry, UserEntry, type Conversation, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ChatDisplayItem } from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { nativeSearchEvidence, sanitizeSearchSources } from "./search-sources.js";
import { CoordinatorEventEntry, isLegacyInternalUserEntry, isRecoveryInputBoundary } from "./state.js";

const isBoundary = (e: EntryRecord) => (UserEntry.is(e) && !isLegacyInternalUserEntry(e)) || e.kind === "kulo.user";

function compactEvidence(entry: EntryRecord): EntryRecord | undefined {
  if (isRecoveryInputBoundary(entry)) {
    const kind = isLegacyInternalUserEntry(entry) ? CoordinatorEventEntry.kind : entry.kind;
    const data = entry.kind === "kulo.worker_relay" && isRecord(entry.data)
      ? compact({
        sources: sanitizeSearchSources(entry.data.sources),
        searchSuggestions: Array.isArray(entry.data.searchSuggestions)
          ? entry.data.searchSuggestions.filter((v) => typeof v === "string" && v.length <= 24_000).slice(-4) : undefined,
      }) : undefined;
    return compact({ id: entry.id, conversationId: entry.conversationId, kind, model: [{ role: "user", content: "", timestamp: 0 }], data }) as EntryRecord;
  }
  if (AssistantEntry.is(entry)) {
    const msg = entry.model?.[0];
    if (msg?.role !== "assistant") return undefined;
    const native = nativeSearchEvidence(msg);
    const content = msg.content.flatMap((p) => p.type === "toolCall" ? [{ type: "toolCall" as const, id: p.id, name: p.name, arguments: {} }] : []);
    return {
      id: entry.id, conversationId: entry.conversationId, kind: entry.kind,
      model: [{ role: "assistant", content, api: msg.api, provider: msg.provider, model: msg.model, usage: msg.usage, stopReason: msg.stopReason, timestamp: 0, kuloSearchSources: native.sources, kuloSearchSuggestions: native.searchSuggestions } as typeof msg],
    };
  }
  if (!ToolResultEntry.is(entry)) return undefined;
  const msg = entry.model?.[0];
  if (msg?.role !== "toolResult" || msg.isError || (msg.toolName !== "web_search" && msg.toolName !== "web_fetch")) return undefined;
  const details = msg.details as { sources?: unknown; searchSuggestions?: unknown } | undefined;
  return {
    ...entry,
    model: [{
      ...msg, content: [],
      details: compact({ sources: sanitizeSearchSources(details?.sources), searchSuggestions: typeof details?.searchSuggestions === "string" && details.searchSuggestions.length <= 24_000 ? details.searchSuggestions : undefined }),
    }],
  };
}

/** Search evidence spans a user turn; retain other input boundaries inside it for response ownership. */
export async function loadSearchEvidencePrefix(conversation: Pick<Conversation, "entries">, first: EntryRecord, ctx: Context): Promise<EntryRecord[]> {
  if (isBoundary(first) || Number(first.id) <= 1) return [];
  const query = { maxEntryId: (Number(first.id) - 1) as EntryId }, prefix: EntryRecord[] = [];
  for (let page = await conversation.entries(query, 120, undefined, ctx); ;) {
    ctx.abortSignal?.throwIfAborted();
    for (const entry of page.items) { const c = compactEvidence(entry); if (c) prefix.push(c); if (isBoundary(entry)) return prefix.reverse(); }
    if (!page.next) return prefix.reverse();
    page = await conversation.entries(query, 120, page.next, ctx);
  }
}

/** Retain source events across live window trimming, without retaining tool output or private user text. */
export class SearchEvidenceHistory {
  readonly #events = new Map<number, EntryRecord>();
  remember(entries: readonly EntryRecord[]): void { for (const e of entries) { const c = compactEvidence(e); if (c) this.#events.set(Number(e.id), c); } }
  projectionEntries(entries: readonly EntryRecord[]): readonly EntryRecord[] {
    if (!entries.length) return [];
    this.remember(entries);
    const first = Number(entries[0]!.id);
    const prior = [...this.#events.values()].filter((e) => Number(e.id) < first).sort((a, b) => Number(a.id) - Number(b.id));
    const start = prior.findLastIndex(isBoundary);
    if (start >= 0) for (const id of this.#events.keys()) if (id < Number(prior[start]!.id)) this.#events.delete(id);
    return [...(start >= 0 ? prior.slice(start) : prior), ...entries];
  }
  project(entries: readonly EntryRecord[], project: (entries: readonly EntryRecord[]) => ChatDisplayItem[]): ChatDisplayItem[] {
    const visible = new Set(entries.map((e) => Number(e.id)));
    return project(this.projectionEntries(entries)).filter((item) => visible.has(item.id));
  }
}
