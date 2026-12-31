import { emptyThreadProjection } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { apiRequest, type ChatHistoryPage } from "../../kulo-api-rest";

export interface OfflineCacheSnapshot {
  cached: true;
  savedAt: number;
  deliveryIdentity: { hubId: string; principalId: string; generation?: string };
  activeTopicId: string;
  activeConversationId?: number;
  topics: P.TopicSummary[];
  projects: P.ProjectView[];
  topicActivities: Record<string, P.TopicActivity>;
  topicReadAt?: Record<string, number>;
  envs: P.EnvNodeDescriptor[];
  cluster: P.ClusterClientSummary | null;
  settings?: P.KuloSettingsView;
  messages: P.ChatDisplayItem[];
  historyBefore?: number;
  hasCachedThread: boolean;
  projection?: P.ThreadProjectionFields;
}

export interface CachedTopicView {
  topicId: string;
  conversationId?: number;
  recentMessages: P.ChatDisplayItem[];
  historyBefore?: number;
  historyPage: ChatHistoryPage & { topicId: string };
  projection?: P.ThreadProjection;
}

export function deliveryScopeForIdentity(id: { hubId: string; principalId: string; generation?: string }): string {
  return JSON.stringify([window.location.origin, id.hubId, id.principalId, ...(id.generation ? [id.generation] : [])]);
}

export function buildOfflineThreadProjection(
  snap: OfflineCacheSnapshot,
  retiredEpochs: readonly string[] = [],
): P.ThreadProjection | undefined {
  const { deliveryIdentity: id, activeTopicId, activeConversationId, projection } = snap;
  if (!id.hubId || !id.principalId || activeConversationId === undefined) return undefined;
  const base = emptyThreadProjection({
    hubId: id.hubId,
    principalId: id.principalId,
    ...(id.generation ? { generation: id.generation } : {}),
    streamEpoch: projection?.streamEpoch ?? "",
    topicId: activeTopicId,
    conversationId: activeConversationId,
  });
  return {
    ...base,
    version: {
      messagesRevision: projection?.messagesRevision ?? 0,
      liveRevision: projection?.liveRevision ?? 0,
      privacyRevision: projection?.privacyRevision ?? 0,
      maxCommittedEntryId: projection?.maxCommittedEntryId ?? 0,
    },
    tombstones: projection?.tombstones ? [...projection.tombstones] : [],
    retiredEpochs: [...retiredEpochs],
    // Keep hasMessages false so the first authoritative online snapshot always refreshes the live window.
    hasMessages: false,
    hasLive: false,
  };
}

export async function fetchOfflineCacheSnapshot(
  topicId: string,
  signal?: AbortSignal,
): Promise<OfflineCacheSnapshot | null> {
  try {
    const query = topicId ? `?topic=${encodeURIComponent(topicId)}` : "";
    const res = await apiRequest<OfflineCacheSnapshot | { cached: false }>(
      `/api/devices/offline-cache${query}`,
      { signal, cache: "no-store", redirect: "error" },
    );
    if (!res || res.cached !== true || !res.deliveryIdentity?.hubId || !res.deliveryIdentity?.principalId) return null;
    return res;
  } catch {
    return null;
  }
}

const patchCard = (items: P.ChatDisplayItem[], card: P.UiCardSnapshot) =>
  items.map((x) => (x.parts?.some((p) => p.type === "ui" && p.cardId === card.cardId)
    ? { ...x, parts: x.parts.map((p) => (p.type === "ui" && p.cardId === card.cardId ? { ...p, card } : p)) }
    : x));

export class TopicMemoryCache {
  #scope: string | undefined;
  #entries = new Map<string, CachedTopicView>();
  readonly #maxTopics: number;

  constructor(maxTopics = 40) {
    this.#maxTopics = maxTopics;
  }

  get scope(): string | undefined {
    return this.#scope;
  }

  setScope(scope: string | undefined): void {
    if (this.#scope === scope) return;
    this.#scope = scope;
    this.#entries.clear();
  }

  clear(): void {
    this.#entries.clear();
  }

  get(topicId: string): CachedTopicView | undefined {
    const hit = this.#entries.get(topicId);
    if (!hit) return undefined;
    // Touch LRU order.
    this.#entries.delete(topicId);
    this.#entries.set(topicId, hit);
    return hit;
  }

  save(entry: CachedTopicView): void {
    if (!this.#scope || !entry.topicId) return;
    this.#entries.delete(entry.topicId);
    this.#entries.set(entry.topicId, {
      ...entry,
      projection: entry.projection ? { ...entry.projection, hasMessages: false, hasLive: false } : undefined,
    });
    while (this.#entries.size > this.#maxTopics) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined || oldest === entry.topicId) break;
      this.#entries.delete(oldest);
    }
  }

  remove(topicId: string): void {
    this.#entries.delete(topicId);
  }

  prune(topics: readonly P.TopicSummary[]): void {
    const active = new Map<string, number>();
    for (const t of topics) if (!t.deletedAt) active.set(t.id, t.conversationId);
    for (const [id, entry] of [...this.#entries]) {
      const convId = active.get(id);
      if (convId === undefined || (entry.conversationId !== undefined && entry.conversationId !== convId)) {
        this.#entries.delete(id);
      }
    }
  }

  applyPrivacy(topicId: string, tombstones: readonly P.ThreadTombstone[], invalidate: boolean): void {
    const entry = this.#entries.get(topicId);
    if (!entry) return;
    if (invalidate) {
      this.#entries.delete(topicId);
      return;
    }
    const hidden = new Set(tombstones.map((t) => t.entryId));
    this.#entries.set(topicId, {
      ...entry,
      recentMessages: entry.recentMessages.filter((m) => !hidden.has(m.id)),
      historyPage: {
        ...entry.historyPage,
        messages: entry.historyPage.messages.filter((m) => !hidden.has(m.id)),
      },
      ...(entry.projection ? { projection: { ...entry.projection, tombstones: [...tombstones] } } : {}),
    });
  }

  patchUiCard(card: P.UiCardSnapshot): void {
    for (const [id, entry] of this.#entries) {
      const recentMessages = patchCard(entry.recentMessages, card);
      const historyMessages = patchCard(entry.historyPage.messages, card);
      if (recentMessages !== entry.recentMessages || historyMessages !== entry.historyPage.messages) {
        this.#entries.set(id, {
          ...entry,
          recentMessages,
          historyPage: { ...entry.historyPage, messages: historyMessages },
        });
      }
    }
  }
}
