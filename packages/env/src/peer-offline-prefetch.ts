import { isHtmlArtifact, type ChatAttachment, type ChatDisplayItem, type ThreadTombstone, type TopicActivity, type TopicSummary } from "@kulo/protocol";
import { fetchPeerHub } from "./peer-config.js";
import {
  extractMessageAttachments, isPreviewableAttachmentForPrefetch,
  type PeerOfflineCache, type UploadCacheVariant,
} from "./peer-offline-cache.js";

const MAX_PREFETCH_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_RECENT_MESSAGES_FOR_PREFETCH = 40;
const MAX_SIDEBAR_TOPICS_PREFETCH = 8;
const MAX_CONCURRENCY = 2;
const INITIAL_DELAY_MS = 180;
const MAX_PREFETCH_RESPONSE_BYTES = 8 * 1024 * 1024;
const LATEST_BEFORE = Number.MAX_SAFE_INTEGER;

type PrefetchJob =
  | { kind: "upload"; key: string; assetId: string; variant: UploadCacheVariant; pathWithQuery: string }
  | { kind: "topic"; key: string; topicId: string; lastMessageAt?: number };

export interface PeerOfflinePrefetchOptions {
  cache: PeerOfflineCache;
  getTarget: () => { origin: string; clientToken: string; spkiSHA256?: string; nodeId?: string } | undefined;
  isOnline: () => boolean;
}

async function readBoundedResponse(res: Response, limit: number): Promise<Buffer | undefined> {
  const cl = Number(res.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > limit) {
    await res.body?.cancel().catch(() => {});
    return undefined;
  }
  const reader = res.body?.getReader();
  if (!reader) return Buffer.from(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export class PeerOfflinePrefetcher {
  readonly #opts: PeerOfflinePrefetchOptions;
  readonly #queue: PrefetchJob[] = [];
  readonly #queuedKeys = new Set<string>();
  readonly #attemptedKeys = new Map<string, number>();
  #running = 0;
  #startTimer: NodeJS.Timeout | undefined;
  #ac = new AbortController();
  #closed = false;

  constructor(options: PeerOfflinePrefetchOptions) {
    this.#opts = options;
  }

  enqueueMessages(messages: readonly ChatDisplayItem[]): void {
    if (this.#closed || !this.#opts.isOnline() || !this.#opts.cache.scopeKey) return;
    const recent = messages.length > MAX_RECENT_MESSAGES_FOR_PREFETCH
      ? messages.slice(messages.length - MAX_RECENT_MESSAGES_FOR_PREFETCH)
      : messages;
    const atts = extractMessageAttachments(recent);
    for (const att of atts) this.#enqueueAttachment(att);
    if (this.#queue.length) this.#schedule();
  }

  enqueueSidebarTopics(topics: readonly TopicSummary[], activities: Readonly<Record<string, TopicActivity>>): void {
    if (this.#closed || !this.#opts.isOnline() || !this.#opts.cache.scopeKey) return;
    const activeTopicId = this.#opts.cache.activeTopicId;
    const candidates = topics
      .filter((t) => !t.deletedAt && !t.archived && !t.draft && t.id !== activeTopicId && !this.#opts.cache.isTopicRestricted(t.id))
      .map((t) => ({
        topic: t,
        ts: Math.max(t.lastMessageAt ?? 0, activities[t.id]?.lastAssistantMessageAt ?? 0, t.updatedAt ?? 0),
      }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, MAX_SIDEBAR_TOPICS_PREFETCH);

    for (const { topic, ts } of candidates) {
      const existing = this.#opts.cache.getThread(topic.id);
      if (existing && existing.conversationId === topic.conversationId && (existing.lastSyncedMessageAt ?? 0) >= ts && existing.messages.length > 0) {
        continue;
      }
      const key = `topic:${topic.id}:${topic.conversationId}:${ts}`;
      this.#push({ kind: "topic", key, topicId: topic.id, lastMessageAt: ts });
    }
    if (this.#queue.length) this.#schedule();
  }

  reset(): void {
    this.#queue.length = 0;
    this.#queuedKeys.clear();
    this.#attemptedKeys.clear();
    clearTimeout(this.#startTimer);
    this.#startTimer = undefined;
    this.#ac.abort();
    this.#ac = new AbortController();
  }

  close(): void {
    this.#closed = true;
    this.reset();
  }

  #enqueueAttachment(att: ChatAttachment): void {
    const enc = encodeURIComponent(att.id);
    this.#pushUpload(att.id, "meta", `/api/uploads/${enc}/meta`);
    if (att.kind === "image") {
      this.#pushUpload(att.id, "thumb", `/api/uploads/${enc}?variant=thumb`);
      if (att.size > 0 && att.size <= MAX_PREFETCH_ATTACHMENT_BYTES) {
        this.#pushUpload(att.id, "original", `/api/uploads/${enc}`);
      }
      return;
    }
    if (isHtmlArtifact(att)) {
      if (att.size > 0 && att.size <= MAX_PREFETCH_ATTACHMENT_BYTES) {
        this.#pushUpload(att.id, "preview", `/api/uploads/${enc}/preview`);
        this.#pushUpload(att.id, "original", `/api/uploads/${enc}`);
      }
      return;
    }
    if (isPreviewableAttachmentForPrefetch(att) && att.size > 0 && att.size <= MAX_PREFETCH_ATTACHMENT_BYTES) {
      this.#pushUpload(att.id, "original", `/api/uploads/${enc}`);
    }
  }

  #pushUpload(assetId: string, variant: UploadCacheVariant, pathWithQuery: string): void {
    const cacheKey = `${assetId}:${variant}`;
    if (this.#opts.cache.hasUpload(cacheKey)) return;
    this.#push({ kind: "upload", key: `upload:${cacheKey}`, assetId, variant, pathWithQuery });
  }

  #push(job: PrefetchJob): void {
    if (this.#queuedKeys.has(job.key)) return;
    const triedAt = this.#attemptedKeys.get(job.key);
    if (triedAt !== undefined && Date.now() - triedAt < 60_000) return;
    if (this.#queue.length >= 160) return;
    this.#queuedKeys.add(job.key);
    this.#queue.push(job);
  }

  #schedule(): void {
    if (this.#closed || this.#startTimer || this.#running >= MAX_CONCURRENCY) return;
    this.#startTimer = setTimeout(() => {
      this.#startTimer = undefined;
      this.#pump();
    }, INITIAL_DELAY_MS).unref();
  }

  #pump(): void {
    while (!this.#closed && this.#running < MAX_CONCURRENCY && this.#queue.length > 0) {
      if (!this.#opts.isOnline() || !this.#opts.cache.scopeKey) {
        this.#queue.length = 0;
        this.#queuedKeys.clear();
        return;
      }
      const job = this.#queue.shift()!;
      this.#queuedKeys.delete(job.key);
      this.#attemptedKeys.set(job.key, Date.now());
      if (this.#attemptedKeys.size > 512) this.#attemptedKeys.delete(this.#attemptedKeys.keys().next().value!);
      this.#running++;
      void this.#runJob(job).finally(() => {
        this.#running--;
        if (!this.#closed && this.#queue.length > 0) this.#pump();
      });
    }
  }

  async #runJob(job: PrefetchJob): Promise<void> {
    const target = this.#opts.getTarget();
    const expectedScope = this.#opts.cache.scopeKey;
    if (!target || !expectedScope || !this.#opts.isOnline() || this.#closed) return;
    const signal = AbortSignal.any([this.#ac.signal, AbortSignal.timeout(10_000)]);
    try {
      if (job.kind === "upload") {
        if (this.#opts.cache.hasUpload(`${job.assetId}:${job.variant}`)) return;
        const url = new URL(job.pathWithQuery, target.origin);
        const res = await fetchPeerHub(url, {
          method: "GET",
          redirect: "error",
          headers: { authorization: `Bearer ${target.clientToken}` },
          signal,
        }, target.spkiSHA256, target.nodeId);
        if (this.#closed || this.#opts.cache.scopeKey !== expectedScope) {
          await res.body?.cancel().catch(() => {});
          return;
        }
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          await res.body?.cancel().catch(() => {});
          this.#opts.cache.evictUpload(job.assetId);
          return;
        }
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => {});
          return;
        }
        const body = await readBoundedResponse(res, MAX_PREFETCH_RESPONSE_BYTES);
        if (!body || this.#closed || this.#opts.cache.scopeKey !== expectedScope) return;
        await this.#opts.cache.putUpload({
          assetId: job.assetId,
          variant: job.variant,
          body,
          contentType: res.headers.get("content-type") || "application/octet-stream",
          etag: res.headers.get("etag") ?? undefined,
          contentDisposition: res.headers.get("content-disposition") ?? undefined,
          csp: res.headers.get("content-security-policy") ?? undefined,
          referrerPolicy: res.headers.get("referrer-policy") ?? undefined,
          xContentTypeOptions: res.headers.get("x-content-type-options") ?? undefined,
          corp: res.headers.get("cross-origin-resource-policy") ?? undefined,
        });
        return;
      }

      const url = new URL(`/api/topics/${encodeURIComponent(job.topicId)}/messages?before=${LATEST_BEFORE}`, target.origin);
      const res = await fetchPeerHub(url, {
        method: "GET",
        redirect: "error",
        headers: { authorization: `Bearer ${target.clientToken}`, accept: "application/json" },
        signal,
      }, target.spkiSHA256, target.nodeId);
      if (this.#closed || this.#opts.cache.scopeKey !== expectedScope) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      if (res.status === 403 || res.status === 404) {
        await res.body?.cancel().catch(() => {});
        this.#opts.cache.evictTopic(job.topicId);
        return;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      const raw = await readBoundedResponse(res, MAX_PREFETCH_RESPONSE_BYTES);
      if (!raw || this.#closed || this.#opts.cache.scopeKey !== expectedScope) return;
      const page = JSON.parse(raw.toString("utf8")) as {
        conversationId?: number; messages?: ChatDisplayItem[]; beforeEntryId?: number; hasMore?: boolean;
        streamEpoch?: string; privacyRevision?: number; tombstones?: ThreadTombstone[];
      };
      if (!Array.isArray(page?.messages)) return;
      this.#opts.cache.observeRestPage(job.topicId, { ...page, messages: page.messages }, "prefetch");
    } catch {
      // Background prefetch is strictly best-effort and never surfaces errors.
    }
  }
}
