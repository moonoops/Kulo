import fsp from "node:fs/promises";
import path from "node:path";
import {
  advanceThreadProjection, emptyThreadProjection,
  type ChatDisplayItem, type ClusterClientSummary, type EnvNodeDescriptor,
  type HubToClientMessage, type KuloSettingsView, type ProjectView, type ThreadProjection,
  type ThreadProjectionFields, type TopicActivity, type TopicSummary,
} from "@kulo/protocol";
import {
  ASSET_ID_RE, BLOBS_DIR, DEFAULT_OFFLINE_MEDIA_LIMITS, MARKDOWN_UPLOAD_RE, MAX_SNAPSHOT_BYTES, SNAPSHOT_FILE,
  blobFileName, cacheNamespace, dedupeTopics, extractMessageAssetIds, extractMessageAttachments,
  fromThreadProjection, isPreviewableAttachmentForPrefetch, makeScopeKey, mergeOrderedMessages,
  openPayload, parseUploadCacheRoute, patchUiCardInMessages, readPrivateFile, sealPayload, sha256Hex,
  toThreadProjection, writePrivateAtomic,
  type CachedDeliveryIdentity, type CachedTopicThread, type CachedUploadEntry, type CachedUploadMeta,
  type OfflineMediaLimits, type PeerOfflineCacheKeyStore, type PersistedSnapshotV1, type UploadCacheVariant,
} from "./peer-offline-storage.js";

export {
  DEFAULT_OFFLINE_MEDIA_LIMITS, extractMessageAssetIds, extractMessageAttachments,
  isPreviewableAttachmentForPrefetch, parseUploadCacheRoute,
  type CachedDeliveryIdentity, type CachedTopicThread, type CachedUploadEntry, type CachedUploadMeta,
  type OfflineMediaLimits, type PeerOfflineCacheKeyStore, type UploadCacheVariant,
};

export interface PeerOfflineCacheOptions {
  cacheDir: string;
  expectedHubId?: () => string | undefined;
  expectedPrincipalId?: () => string | undefined;
  keyStore?: PeerOfflineCacheKeyStore;
  maxBlobBytes?: number;
  maxDiskTotalBytes?: number;
  maxMemoryTotalBytes?: number;
  maxMessagesPerTopic?: number;
  maxTopics?: number;
  persistDebounceMs?: number;
  onLog?: (message: string) => void;
  onMessagesObserved?: (topicId: string, messages: readonly ChatDisplayItem[]) => void;
  onTopicsObserved?: (topics: readonly TopicSummary[], activities: Readonly<Record<string, TopicActivity>>) => void;
}

const DEFAULT_MAX_BLOB_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DISK_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_MEM_BYTES = 48 * 1024 * 1024;
const DEFAULT_MAX_MESSAGES_PER_TOPIC = 300;
const DEFAULT_MAX_TOPICS = 80;

export class PeerOfflineCache {
  readonly ready: Promise<void>;
  readonly #dir: string;
  readonly #blobsDir: string;
  readonly #opts: PeerOfflineCacheOptions;
  readonly #maxBlobBytes: number;
  readonly #maxDiskBytes: number;
  readonly #maxMemBytes: number;
  readonly #maxMessagesPerTopic: number;
  readonly #maxTopics: number;
  readonly #debounceMs: number;

  #diskKey: Buffer | undefined;
  #closed = false;
  #dirty = false;
  #pendingWrites = 0;
  #persistTimer: NodeJS.Timeout | undefined;
  #ioQueue: Promise<void> = Promise.resolve();
  #pendingRemovals = new Set<string>();

  #scopeKey: string | undefined;
  #identity: CachedDeliveryIdentity | undefined;
  #savedAt = 0;
  #activeTopicId = "root";
  #topics: TopicSummary[] = [];
  #projects: ProjectView[] = [];
  #topicActivities: Record<string, TopicActivity> = {};
  #topicReadAt: Record<string, number> | undefined;
  #envs: EnvNodeDescriptor[] = [];
  #cluster: ClusterClientSummary | null = null;
  #settings: KuloSettingsView | undefined;
  #mediaLimits: OfflineMediaLimits | undefined;
  #threads = new Map<string, CachedTopicThread>();
  #uploads = new Map<string, CachedUploadMeta>();
  #memBlobs = new Map<string, Buffer>();

  constructor(options: PeerOfflineCacheOptions) {
    this.#opts = options;
    this.#dir = path.resolve(options.cacheDir);
    this.#blobsDir = path.join(this.#dir, BLOBS_DIR);
    this.#maxBlobBytes = options.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES;
    this.#maxDiskBytes = options.maxDiskTotalBytes ?? DEFAULT_MAX_DISK_BYTES;
    this.#maxMemBytes = options.maxMemoryTotalBytes ?? DEFAULT_MAX_MEM_BYTES;
    this.#maxMessagesPerTopic = options.maxMessagesPerTopic ?? DEFAULT_MAX_MESSAGES_PER_TOPIC;
    this.#maxTopics = options.maxTopics ?? DEFAULT_MAX_TOPICS;
    this.#debounceMs = options.persistDebounceMs ?? 250;
    this.ready = this.#init().catch((err) => {
      this.#opts.onLog?.(`离线缓存初始化回退至内存模式：${err instanceof Error ? err.message : String(err)}`);
    });
  }

  get persistent(): boolean { return Boolean(this.#diskKey); }
  get scopeKey(): string | undefined { return this.#scopeKey; }
  get deliveryIdentity(): CachedDeliveryIdentity | undefined { return this.#identity; }
  get savedAt(): number { return this.#savedAt; }
  get activeTopicId(): string { return this.#activeTopicId; }
  get topics(): readonly TopicSummary[] { return this.#topics; }
  get projects(): readonly ProjectView[] { return this.#projects; }
  get topicActivities(): Readonly<Record<string, TopicActivity>> { return this.#topicActivities; }
  get topicReadAt(): Readonly<Record<string, number>> | undefined { return this.#topicReadAt; }
  get envs(): readonly EnvNodeDescriptor[] { return this.#envs; }
  get cluster(): ClusterClientSummary | null { return this.#cluster; }
  get settings(): KuloSettingsView | undefined { return this.#settings; }

  canServeOffline(): boolean {
    return Boolean(!this.#closed && this.#scopeKey && this.#identity && (this.#topics.length > 0 || this.#threads.size > 0 || this.#uploads.size > 0));
  }

  getMediaLimits(): OfflineMediaLimits { return this.#mediaLimits ?? DEFAULT_OFFLINE_MEDIA_LIMITS; }

  recordMediaLimits(limits: OfflineMediaLimits | undefined): void {
    if (!limits || this.#closed || !Number.isSafeInteger(limits.imageBytes) || !Number.isSafeInteger(limits.fileBytes)) return;
    this.#mediaLimits = { ...limits };
    if (this.#scopeKey) this.#schedulePersist();
  }

  getThread(topicId: string): CachedTopicThread | undefined { return this.#threads.get(topicId); }
  allThreads(): IterableIterator<CachedTopicThread> { return this.#threads.values(); }
  hasUpload(key: string): boolean { return this.#uploads.has(key); }

  isTopicRestricted(topicId: string): boolean {
    const topic = this.#topics.find((t) => t.id === topicId);
    if (!topic) return false;
    if (topic.deletedAt) return true;
    if (!topic.projectId) return false;
    const project = this.#projects.find((p) => p.id === topic.projectId);
    return Boolean(project && (project.deletedAt || project.dataPolicy !== undefined));
  }

  async #init(): Promise<void> {
    if (!this.#opts.keyStore || this.#closed) return;
    let key: Buffer;
    try { key = await this.#opts.keyStore.getOrCreateKey(cacheNamespace(this.#dir), true); }
    catch { return; }
    if (this.#closed) { key.fill(0); return; }
    if (!Buffer.isBuffer(key) || key.length !== 32) return;
    this.#diskKey = Buffer.from(key);
    await this.#loadFromDisk();
  }

  async #loadFromDisk(): Promise<void> {
    const key = this.#diskKey;
    if (!key || this.#closed) return;
    let raw: Buffer | undefined;
    try { raw = await readPrivateFile(path.join(this.#dir, SNAPSHOT_FILE), MAX_SNAPSHOT_BYTES); }
    catch { await this.#wipeDiskFiles(); return; }
    if (!raw) return;
    let parsed: PersistedSnapshotV1;
    try { parsed = JSON.parse(openPayload(key, "snapshot", raw).toString("utf8")) as PersistedSnapshotV1; }
    catch { await this.#wipeDiskFiles(); return; }
    if (!parsed || parsed.version !== 1 || !parsed.deliveryIdentity?.hubId || !parsed.deliveryIdentity?.principalId) {
      await this.#wipeDiskFiles();
      return;
    }
    const expHub = this.#opts.expectedHubId?.(), expPrin = this.#opts.expectedPrincipalId?.();
    if ((expHub && parsed.deliveryIdentity.hubId !== expHub) || (expPrin && parsed.deliveryIdentity.principalId !== expPrin)
      || makeScopeKey(parsed.deliveryIdentity) !== parsed.scopeKey) {
      await this.#wipeDiskFiles();
      return;
    }
    if (this.#scopeKey) return;
    this.#scopeKey = parsed.scopeKey;
    this.#identity = parsed.deliveryIdentity;
    this.#savedAt = Number.isFinite(parsed.savedAt) ? parsed.savedAt : Date.now();
    this.#activeTopicId = typeof parsed.activeTopicId === "string" && parsed.activeTopicId ? parsed.activeTopicId : "root";
    this.#topics = Array.isArray(parsed.topics) ? dedupeTopics(parsed.topics) : [];
    this.#projects = Array.isArray(parsed.projects) ? parsed.projects : [];
    this.#topicActivities = parsed.topicActivities && typeof parsed.topicActivities === "object" ? parsed.topicActivities : {};
    this.#topicReadAt = parsed.topicReadAt && typeof parsed.topicReadAt === "object" ? parsed.topicReadAt : undefined;
    this.#envs = Array.isArray(parsed.envs) ? parsed.envs : [];
    this.#cluster = parsed.cluster ?? null;
    this.#settings = parsed.settings;
    this.#mediaLimits = parsed.mediaLimits;
    this.#threads.clear();
    for (const [id, thread] of Object.entries(parsed.threads ?? {})) {
      if (!thread || thread.topicId !== id || !Array.isArray(thread.messages) || this.isTopicRestricted(id)) continue;
      this.#threads.set(id, {
        ...thread,
        messages: mergeOrderedMessages([], thread.messages, thread.projection?.tombstones ?? [], this.#maxMessagesPerTopic),
      });
    }
    this.#uploads.clear();
    for (const [k, meta] of Object.entries(parsed.uploads ?? {})) {
      if (meta && meta.key === k && ASSET_ID_RE.test(meta.assetId)) this.#uploads.set(k, meta);
    }
  }

  #bindOrResetScope(identity: CachedDeliveryIdentity): boolean {
    if (!identity.hubId || !identity.principalId) return false;
    const nextKey = makeScopeKey(identity);
    if (this.#scopeKey && this.#scopeKey !== nextKey) {
      this.#clearInMemory();
      this.#enqueueIo(() => this.#wipeDiskFiles());
    }
    this.#scopeKey = nextKey;
    this.#identity = { hubId: identity.hubId, principalId: identity.principalId, ...(identity.generation ? { generation: identity.generation } : {}) };
    return true;
  }

  #clearInMemory(): void {
    this.#scopeKey = undefined;
    this.#identity = undefined;
    this.#savedAt = 0;
    this.#activeTopicId = "root";
    this.#topics = [];
    this.#projects = [];
    this.#topicActivities = {};
    this.#topicReadAt = undefined;
    this.#envs = [];
    this.#cluster = null;
    this.#settings = undefined;
    this.#threads.clear();
    this.#uploads.clear();
    this.#memBlobs.clear();
    this.#pendingRemovals.clear();
    this.#dirty = false;
  }

  invalidateAll(_reason?: string): void {
    clearTimeout(this.#persistTimer);
    this.#persistTimer = undefined;
    this.#clearInMemory();
    this.#enqueueIo(() => this.#wipeDiskFiles());
  }

  async #wipeDiskFiles(): Promise<void> {
    if (!this.#diskKey) return;
    await fsp.rm(path.join(this.#dir, SNAPSHOT_FILE), { force: true }).catch(() => {});
    await fsp.rm(this.#blobsDir, { recursive: true, force: true }).catch(() => {});
  }

  observeWsFrame(raw: string): void {
    if (this.#closed) return;
    let msg: HubToClientMessage;
    try { msg = JSON.parse(raw) as HubToClientMessage; }
    catch { return; }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return;

    if (msg.type === "hub.snapshot") {
      if (!msg.deliveryIdentity?.hubId || !msg.deliveryIdentity.principalId || !this.#bindOrResetScope(msg.deliveryIdentity)) return;
      this.#topics = dedupeTopics(msg.topics ?? []);
      if (msg.projects) this.#projects = msg.projects;
      if (msg.topicActivities) this.#topicActivities = { ...msg.topicActivities };
      if (msg.topicReadAt) this.#topicReadAt = { ...msg.topicReadAt };
      if (msg.envs) this.#envs = msg.envs;
      if (msg.cluster !== undefined) this.#cluster = msg.cluster ?? null;
      if (msg.settings) this.#settings = msg.settings;
      this.#activeTopicId = msg.activeTopicId || "root";

      this.#pruneDeletedOrRestrictedTopics();
      const convId = msg.activeConversationId ?? this.#topics.find((t) => t.id === msg.activeTopicId)?.conversationId;
      if (convId !== undefined && !this.isTopicRestricted(msg.activeTopicId)) {
        const updated = this.#applyThreadFrame(msg.activeTopicId, convId, "snapshot", msg, msg.messages, msg.historyBefore);
        if (updated) this.#opts.onMessagesObserved?.(msg.activeTopicId, updated.messages);
      }
      this.#opts.onTopicsObserved?.(this.#topics, this.#topicActivities);
      this.#schedulePersist();
      return;
    }
    if (!this.#scopeKey || !this.#identity) return;

    if (msg.type === "hub.topics") {
      this.#topics = dedupeTopics(msg.topics ?? []);
      this.#pruneDeletedOrRestrictedTopics();
      this.#opts.onTopicsObserved?.(this.#topics, this.#topicActivities);
      this.#schedulePersist();
    } else if (msg.type === "hub.projects") {
      this.#projects = msg.projects ?? [];
      this.#pruneDeletedOrRestrictedTopics();
      this.#schedulePersist();
    } else if (msg.type === "hub.topic_activity") {
      const topic = this.#topics.find((t) => t.id === msg.topicId);
      if (!topic || (!topic.deletedAt && (msg.conversationId === undefined || msg.conversationId === topic.conversationId))) {
        this.#topicActivities = { ...this.#topicActivities, [msg.topicId]: msg.activity };
        this.#opts.onTopicsObserved?.(this.#topics, this.#topicActivities);
        this.#schedulePersist();
      }
    } else if (msg.type === "hub.read_cursors") {
      this.#topicReadAt = { ...(this.#topicReadAt ?? {}), ...msg.topicReadAt };
      this.#schedulePersist();
    } else if (msg.type === "hub.envs") {
      this.#envs = msg.envs;
      this.#schedulePersist();
    } else if (msg.type === "hub.settings") {
      this.#settings = msg.settings;
      this.#schedulePersist();
    } else if (msg.type === "hub.ui_card") {
      let changed = false;
      for (const thread of this.#threads.values()) {
        const next = patchUiCardInMessages(thread.messages, msg.card);
        if (next !== thread.messages) { thread.messages = next; thread.updatedAt = Date.now(); changed = true; }
      }
      if (changed) this.#schedulePersist();
    } else if (msg.type === "hub.messages") {
      const topicId = msg.topicId ?? this.#activeTopicId;
      if (this.isTopicRestricted(topicId)) return;
      const convId = msg.conversationId ?? this.#topics.find((t) => t.id === topicId)?.conversationId ?? this.#threads.get(topicId)?.conversationId;
      if (convId === undefined) return;
      const updated = this.#applyThreadFrame(topicId, convId, "messages", msg, msg.messages, msg.historyBefore);
      if (updated) {
        this.#opts.onMessagesObserved?.(topicId, updated.messages);
        this.#schedulePersist();
      }
    }
  }

  observeRestPage(
    topicId: string,
    page: ThreadProjectionFields & { conversationId?: number; messages: ChatDisplayItem[]; beforeEntryId?: number; hasMore?: boolean },
    kind: "history" | "window" | "prefetch",
  ): void {
    if (this.#closed || !this.#scopeKey || !this.#identity || this.isTopicRestricted(topicId)) return;
    const topic = this.#topics.find((t) => t.id === topicId);
    if (topic?.deletedAt) return;
    const convId = page.conversationId ?? topic?.conversationId ?? this.#threads.get(topicId)?.conversationId;
    if (convId === undefined || (topic && topic.conversationId !== convId)) return;

    const existing = this.#threads.get(topicId);
    const epochChanged = Boolean(existing && page.streamEpoch && existing.projection.streamEpoch && page.streamEpoch !== existing.projection.streamEpoch);
    const lane = kind === "prefetch" && (!existing || epochChanged) ? "snapshot" : "page";
    const updated = this.#applyThreadFrame(
      topicId, convId, lane, page, page.messages,
      page.hasMore === false ? undefined : page.beforeEntryId,
      kind === "history" || kind === "window",
    );
    if (updated) {
      if (kind === "prefetch") {
        const lastMsgAt = topic?.lastMessageAt ?? this.#topicActivities[topicId]?.lastAssistantMessageAt;
        if (lastMsgAt !== undefined) updated.lastSyncedMessageAt = lastMsgAt;
      }
      this.#opts.onMessagesObserved?.(topicId, updated.messages);
      this.#schedulePersist();
    }
  }

  evictTopic(topicId: string): void {
    const old = this.#threads.get(topicId);
    if (!old) return;
    const candidateAssets = extractMessageAssetIds(old.messages);
    this.#threads.delete(topicId);
    this.#topics = this.#topics.filter((t) => t.id !== topicId);
    delete this.#topicActivities[topicId];
    this.#purgeUnreferencedAssets(candidateAssets);
    this.#schedulePersist();
  }

  #pruneDeletedOrRestrictedTopics(): void {
    const active = new Map<string, TopicSummary>();
    for (const t of this.#topics) if (!t.deletedAt) active.set(t.id, t);
    const removedAssets = new Set<string>();
    for (const [id, thread] of [...this.#threads]) {
      const topic = active.get(id);
      if (!topic || topic.conversationId !== thread.conversationId || this.isTopicRestricted(id)) {
        for (const aid of extractMessageAssetIds(thread.messages)) removedAssets.add(aid);
        this.#threads.delete(id);
      }
    }
    if (removedAssets.size) this.#purgeUnreferencedAssets(removedAssets);
  }

  #applyThreadFrame(
    topicId: string, conversationId: number, lane: "snapshot" | "messages" | "page",
    frame: ThreadProjectionFields, incomingMessages: readonly ChatDisplayItem[],
    historyBefore?: number, isOlderPage = false,
  ): CachedTopicThread | undefined {
    const identity = this.#identity!;
    const existing = this.#threads.get(topicId);
    const sameConv = Boolean(existing && existing.conversationId === conversationId);
    const prevAssets = existing ? extractMessageAssetIds(existing.messages) : new Set<string>();
    const epoch = frame.streamEpoch ?? (sameConv ? existing!.projection.streamEpoch : "");
    const scope = {
      hubId: identity.hubId, principalId: identity.principalId,
      ...(identity.generation ? { generation: identity.generation } : {}),
      streamEpoch: epoch, topicId, conversationId,
    };
    const start: ThreadProjection = sameConv ? toThreadProjection(identity, existing!) : emptyThreadProjection(scope);
    const decision = advanceThreadProjection(start, scope, lane, frame);
    if (!decision) return undefined;

    let messages: ChatDisplayItem[];
    let nextHistoryBefore = sameConv ? existing!.historyBefore : undefined;
    let recentWindowMinId = sameConv ? existing!.recentWindowMinId : undefined;
    const resetOrBulk = !sameConv || decision.reset || decision.invalidate;

    if (lane === "page") {
      if (decision.privacyChanged) {
        const hidden = new Set(decision.projection.tombstones.map((t) => t.entryId));
        messages = resetOrBulk ? [] : (existing?.messages ?? []).filter((m) => !hidden.has(m.id));
        if (resetOrBulk) { nextHistoryBefore = undefined; recentWindowMinId = undefined; }
      } else {
        messages = mergeOrderedMessages(incomingMessages, existing?.messages ?? [], decision.projection.tombstones, this.#maxMessagesPerTopic);
        if (isOlderPage) {
          const earliest = messages[0]?.id;
          if (historyBefore === undefined) nextHistoryBefore = undefined;
          else if (earliest !== undefined && (nextHistoryBefore === undefined || historyBefore < nextHistoryBefore)) nextHistoryBefore = historyBefore;
        }
      }
    } else {
      const incomingMin = incomingMessages.reduce((min, m) => (m.id > 0 && m.id < min ? m.id : min), Infinity);
      if (Number.isFinite(incomingMin)) recentWindowMinId = incomingMin;
      if (resetOrBulk) {
        messages = mergeOrderedMessages([], incomingMessages, decision.projection.tombstones, this.#maxMessagesPerTopic);
        nextHistoryBefore = historyBefore;
      } else if (decision.messages) {
        const olderKept = Number.isFinite(incomingMin) ? (existing?.messages ?? []).filter((m) => m.id < incomingMin) : [];
        messages = mergeOrderedMessages(olderKept, incomingMessages, decision.projection.tombstones, this.#maxMessagesPerTopic);
        if (olderKept.length === 0) nextHistoryBefore = historyBefore;
        else if (historyBefore === undefined) nextHistoryBefore = undefined;
      } else if (decision.privacyChanged) {
        const hidden = new Set(decision.projection.tombstones.map((t) => t.entryId));
        messages = (existing?.messages ?? []).filter((m) => !hidden.has(m.id));
      } else return existing;
    }

    const topicMeta = this.#topics.find((t) => t.id === topicId);
    const updated: CachedTopicThread = {
      topicId, conversationId, projection: fromThreadProjection(decision.projection), messages,
      ...(nextHistoryBefore !== undefined ? { historyBefore: nextHistoryBefore } : {}),
      ...(recentWindowMinId !== undefined ? { recentWindowMinId } : {}),
      updatedAt: Date.now(),
      ...(topicMeta?.lastMessageAt !== undefined ? { lastSyncedMessageAt: topicMeta.lastMessageAt }
        : existing?.lastSyncedMessageAt !== undefined ? { lastSyncedMessageAt: existing.lastSyncedMessageAt } : {}),
    };
    this.#threads.set(topicId, updated);
    this.#evictExcessTopics();

    if (prevAssets.size && (resetOrBulk || decision.privacyChanged)) {
      const nextAssets = extractMessageAssetIds(updated.messages);
      const removed = new Set<string>();
      for (const id of prevAssets) if (!nextAssets.has(id)) removed.add(id);
      if (removed.size) this.#purgeUnreferencedAssets(removed);
    }
    return updated;
  }

  #evictExcessTopics(): void {
    if (this.#threads.size <= this.#maxTopics) return;
    const ordered = [...this.#threads.values()]
      .filter((t) => t.topicId !== "root" && t.topicId !== this.#activeTopicId)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    const removedAssets = new Set<string>();
    while (this.#threads.size > this.#maxTopics && ordered.length) {
      const victim = ordered.shift()!;
      for (const id of extractMessageAssetIds(victim.messages)) removedAssets.add(id);
      this.#threads.delete(victim.topicId);
    }
    if (removedAssets.size) this.#purgeUnreferencedAssets(removedAssets);
  }

  #collectSurvivingAssetIds(): Set<string> {
    const keep = new Set<string>();
    for (const thread of this.#threads.values()) for (const id of extractMessageAssetIds(thread.messages)) keep.add(id);
    if (this.#settings) {
      const raw = JSON.stringify(this.#settings.blocks.presentation);
      MARKDOWN_UPLOAD_RE.lastIndex = 0;
      for (let m = MARKDOWN_UPLOAD_RE.exec(raw); m; m = MARKDOWN_UPLOAD_RE.exec(raw)) keep.add(m[1]!);
    }
    return keep;
  }

  #purgeUnreferencedAssets(candidates: ReadonlySet<string>): void {
    if (!candidates.size) return;
    const surviving = this.#collectSurvivingAssetIds();
    for (const assetId of candidates) if (!surviving.has(assetId)) this.evictUpload(assetId);
  }

  async putUpload(input: {
    assetId: string; variant: UploadCacheVariant; body: Buffer; contentType: string;
    etag?: string; contentDisposition?: string; csp?: string; referrerPolicy?: string;
    xContentTypeOptions?: string; corp?: string;
  }): Promise<void> {
    this.#pendingWrites++;
    try {
      await this.ready;
      if (this.#closed || !this.#scopeKey || !ASSET_ID_RE.test(input.assetId) || input.body.length > this.#maxBlobBytes) return;
      const scope = this.#scopeKey, key = `${input.assetId}:${input.variant}`;
      const meta: CachedUploadMeta = {
        key, assetId: input.assetId, variant: input.variant, contentType: input.contentType || "application/octet-stream",
        ...(input.etag ? { etag: input.etag } : {}),
        ...(input.contentDisposition ? { contentDisposition: input.contentDisposition } : {}),
        ...(input.csp ? { csp: input.csp } : {}),
        ...(input.referrerPolicy ? { referrerPolicy: input.referrerPolicy } : {}),
        ...(input.xContentTypeOptions ? { xContentTypeOptions: input.xContentTypeOptions } : {}),
        ...(input.corp ? { corp: input.corp } : {}),
        size: input.body.length, sha256: sha256Hex(input.body), accessedAt: Date.now(),
      };
      const diskKey = this.#diskKey;
      if (diskKey) {
        const sealed = sealPayload(diskKey, `blob:${scope}:${key}`, input.body);
        const file = path.join(this.#blobsDir, blobFileName(key));
        this.#uploads.set(key, meta);
        this.#evictExcessUploads();
        this.#schedulePersist();
        await this.#enqueueIo(async () => {
          if (this.#closed || this.#scopeKey !== scope) return;
          try { await writePrivateAtomic(file, sealed); }
          catch (err) {
            if (this.#uploads.get(key) === meta) this.#uploads.delete(key);
            throw err;
          }
        });
      } else {
        this.#uploads.set(key, meta);
        this.#memBlobs.set(key, Buffer.from(input.body));
        this.#evictExcessUploads();
        this.#schedulePersist();
      }
    } finally {
      this.#pendingWrites--;
    }
  }

  async getUpload(assetId: string, variant: UploadCacheVariant): Promise<CachedUploadEntry | undefined> {
    await this.ready;
    if (this.#closed || !this.#scopeKey || !ASSET_ID_RE.test(assetId)) return undefined;
    const key = `${assetId}:${variant}`, meta = this.#uploads.get(key);
    if (!meta) return undefined;
    const scope = this.#scopeKey, diskKey = this.#diskKey;
    if (!diskKey) {
      const body = this.#memBlobs.get(key);
      if (!body || body.length !== meta.size) { this.#uploads.delete(key); this.#memBlobs.delete(key); return undefined; }
      meta.accessedAt = Date.now();
      return { meta, body };
    }
    try {
      const raw = await readPrivateFile(path.join(this.#blobsDir, blobFileName(key)), this.#maxBlobBytes + 64);
      if (!raw) { this.#uploads.delete(key); this.#schedulePersist(); return undefined; }
      const body = openPayload(diskKey, `blob:${scope}:${key}`, raw);
      if (body.length !== meta.size || sha256Hex(body) !== meta.sha256) { this.#deleteUploadKey(key); this.#schedulePersist(); return undefined; }
      meta.accessedAt = Date.now();
      return { meta, body };
    } catch {
      this.#deleteUploadKey(key);
      this.#schedulePersist();
      return undefined;
    }
  }

  evictUpload(assetId: string): void {
    if (!ASSET_ID_RE.test(assetId)) return;
    let removed = false;
    for (const [key, meta] of [...this.#uploads]) {
      if (meta.assetId === assetId) { this.#deleteUploadKey(key); removed = true; }
    }
    if (removed) this.#schedulePersist();
  }

  #deleteUploadKey(key: string): void {
    this.#uploads.delete(key);
    this.#memBlobs.delete(key);
    if (this.#diskKey) this.#pendingRemovals.add(blobFileName(key));
  }

  #evictExcessUploads(): void {
    const budget = this.#diskKey ? this.#maxDiskBytes : this.#maxMemBytes;
    let total = 0;
    for (const meta of this.#uploads.values()) total += meta.size;
    if (total <= budget) return;
    const ordered = [...this.#uploads.values()].sort((a, b) => a.accessedAt - b.accessedAt);
    for (const victim of ordered) {
      if (total <= budget) break;
      total -= victim.size;
      this.#deleteUploadKey(victim.key);
    }
  }

  #enqueueIo(fn: () => Promise<void>): Promise<void> {
    const run = this.#ioQueue.then(fn, fn).catch((err) => {
      this.#opts.onLog?.(`离线缓存写入失败：${err instanceof Error ? err.message : String(err)}`);
    });
    this.#ioQueue = run;
    return run;
  }

  #schedulePersist(): void {
    if (this.#closed || !this.#diskKey) return;
    this.#dirty = true;
    if (this.#persistTimer) return;
    this.#persistTimer = setTimeout(() => { this.#persistTimer = undefined; void this.flush(); }, this.#debounceMs).unref();
  }

  flush(): Promise<void> {
    clearTimeout(this.#persistTimer);
    this.#persistTimer = undefined;
    if (!this.#diskKey) return this.#ioQueue;
    const filesToDelete = [...this.#pendingRemovals];
    this.#pendingRemovals.clear();
    const shouldWrite = this.#dirty && Boolean(this.#scopeKey && this.#identity);
    this.#dirty = false;
    const snap = shouldWrite ? this.#buildPersistedSnapshot() : undefined;
    const keyCopy = this.#diskKey ? Buffer.from(this.#diskKey) : undefined;
    return this.#enqueueIo(async () => {
      try {
        for (const name of filesToDelete) await fsp.rm(path.join(this.#blobsDir, name), { force: true }).catch(() => {});
        if (snap && keyCopy) {
          const plaintext = Buffer.from(JSON.stringify(snap), "utf8");
          if (plaintext.length <= MAX_SNAPSHOT_BYTES) {
            await writePrivateAtomic(path.join(this.#dir, SNAPSHOT_FILE), sealPayload(keyCopy, "snapshot", plaintext));
          }
        }
      } finally { keyCopy?.fill(0); }
    });
  }

  #buildPersistedSnapshot(): PersistedSnapshotV1 {
    this.#savedAt = Date.now();
    return {
      version: 1, scopeKey: this.#scopeKey!, deliveryIdentity: this.#identity!, savedAt: this.#savedAt,
      activeTopicId: this.#activeTopicId, topics: this.#topics, projects: this.#projects,
      topicActivities: this.#topicActivities, ...(this.#topicReadAt ? { topicReadAt: this.#topicReadAt } : {}),
      envs: this.#envs, cluster: this.#cluster,
      ...(this.#settings ? { settings: this.#settings } : {}),
      ...(this.#mediaLimits ? { mediaLimits: this.#mediaLimits } : {}),
      threads: Object.fromEntries(this.#threads), uploads: Object.fromEntries(this.#uploads),
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    await this.ready.catch(() => {});
    for (let i = 0; i < 6 && (this.#pendingWrites > 0 || this.#dirty); i++) {
      await this.#ioQueue;
      if (this.#dirty) await this.flush();
      else if (this.#pendingWrites > 0) await new Promise((r) => setImmediate(r));
    }
    await this.flush();
    this.#closed = true;
    clearTimeout(this.#persistTimer);
    this.#persistTimer = undefined;
    this.#memBlobs.clear();
    this.#diskKey?.fill(0);
    this.#diskKey = undefined;
  }
}
