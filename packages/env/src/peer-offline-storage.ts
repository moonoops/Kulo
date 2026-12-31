import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  isHtmlArtifact,
  type ChatAttachment, type ChatDisplayItem, type ClusterClientSummary, type EnvNodeDescriptor,
  type HubToClientMessage, type KuloSettingsView, type ProjectView, type ThreadProjection,
  type ThreadTombstone, type TopicActivity, type TopicSummary,
} from "@kulo/protocol";
import { atomicReplaceFile, ensurePrivateDir, hasForbiddenPosixPermissions, isOwnerMismatch, safeChmodSync } from "./platform-fs.js";

export interface PeerOfflineCacheKeyStore {
  getOrCreateKey(namespace: string, create?: boolean): Promise<Buffer>;
}

export interface OfflineMediaLimits {
  imageBytes: number; audioBytes: number; videoBytes: number;
  fileBytes: number; messageBytes: number; maxAttachments: number;
}

export interface CachedDeliveryIdentity {
  hubId: string;
  principalId: string;
  generation?: string;
}

export interface SerializedThreadProjection {
  streamEpoch: string;
  messagesRevision: number;
  liveRevision: number;
  privacyRevision: number;
  maxCommittedEntryId: number;
  tombstones: ThreadTombstone[];
  retiredEpochs: string[];
}

export interface CachedTopicThread {
  topicId: string;
  conversationId: number;
  projection: SerializedThreadProjection;
  messages: ChatDisplayItem[];
  historyBefore?: number;
  recentWindowMinId?: number;
  updatedAt: number;
  lastSyncedMessageAt?: number;
}

export type UploadCacheVariant = "original" | "thumb" | "meta" | "preview" | "view";

export interface CachedUploadMeta {
  key: string;
  assetId: string;
  variant: UploadCacheVariant;
  contentType: string;
  etag?: string;
  contentDisposition?: string;
  csp?: string;
  referrerPolicy?: string;
  xContentTypeOptions?: string;
  corp?: string;
  size: number;
  sha256: string;
  accessedAt: number;
}

export interface CachedUploadEntry {
  meta: CachedUploadMeta;
  body: Buffer;
}

export interface PersistedSnapshotV1 {
  version: 1;
  scopeKey: string;
  deliveryIdentity: CachedDeliveryIdentity;
  savedAt: number;
  activeTopicId: string;
  topics: TopicSummary[];
  projects: ProjectView[];
  topicActivities: Record<string, TopicActivity>;
  topicReadAt?: Record<string, number>;
  envs: EnvNodeDescriptor[];
  cluster: ClusterClientSummary | null;
  settings?: KuloSettingsView;
  mediaLimits?: OfflineMediaLimits;
  threads: Record<string, CachedTopicThread>;
  uploads: Record<string, CachedUploadMeta>;
}

export const DEFAULT_OFFLINE_MEDIA_LIMITS: OfflineMediaLimits = {
  imageBytes: 25 * 1024 * 1024,
  audioBytes: 50 * 1024 * 1024,
  videoBytes: 250 * 1024 * 1024,
  fileBytes: 25 * 1024 * 1024,
  messageBytes: 100 * 1024 * 1024,
  maxAttachments: 10,
};

const MAGIC = Buffer.from("KOC1", "ascii");
export const SNAPSHOT_FILE = "snapshot.enc";
export const BLOBS_DIR = "blobs";
export const ASSET_ID_RE = /^[a-zA-Z0-9_-]{1,160}$/;
export const UPLOAD_PATH_RE = /^\/api\/uploads\/([^/?#]+)(\/meta|\/preview|\/view)?$/;
export const MARKDOWN_UPLOAD_RE = /\/api\/uploads\/([a-zA-Z0-9_-]{1,160})/g;
export const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024;

export const sha256Hex = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
export const cacheNamespace = (dir: string) => sha256Hex(`kulo-peer-offline-cache-v1\0${path.resolve(dir)}`);
export const makeScopeKey = (id: CachedDeliveryIdentity) =>
  JSON.stringify([id.hubId, id.principalId, ...(id.generation ? [id.generation] : [])]);
export const blobFileName = (key: string) => `${sha256Hex(key)}.enc`;

const aadFor = (tag: string) => Buffer.from(`kulo-peer-offline-cache-v1\0${tag}`, "utf8");

export function sealPayload(key: Buffer, aadTag: string, plaintext: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(aadFor(aadTag));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ct]);
}

export function openPayload(key: Buffer, aadTag: string, raw: Buffer): Buffer {
  if (raw.length < MAGIC.length + 12 + 16 || !raw.subarray(0, 4).equals(MAGIC)) {
    throw new Error("Invalid offline cache envelope");
  }
  const iv = raw.subarray(4, 16);
  const tag = raw.subarray(16, 32);
  const ct = raw.subarray(32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv).setAAD(aadFor(aadTag)).setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export async function readPrivateFile(filePath: string, maxBytes: number): Promise<Buffer | undefined> {
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes || isOwnerMismatch(stat) || hasForbiddenPosixPermissions(stat)) {
    throw new Error("Offline cache file failed safety check");
  }
  const handle = await fsp.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size > maxBytes) throw new Error("Offline cache file changed");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function writePrivateAtomic(filePath: string, bytes: Buffer): Promise<void> {
  ensurePrivateDir(path.dirname(filePath), { errorMessage: "离线缓存目录不可用。" });
  try {
    const st = await fsp.lstat(filePath);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error("离线缓存目标无效。");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const tmp = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const handle = await fsp.open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    safeChmodSync(tmp, 0o600);
    await atomicReplaceFile(tmp, filePath);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function parseUploadCacheRoute(pathname: string, searchParams: URLSearchParams): {
  assetId: string;
  variant: UploadCacheVariant;
  key: string;
  download: boolean;
} | undefined {
  const m = UPLOAD_PATH_RE.exec(pathname);
  if (!m) return undefined;
  let assetId: string;
  try {
    assetId = decodeURIComponent(m[1]!);
  } catch {
    return undefined;
  }
  if (!ASSET_ID_RE.test(assetId)) return undefined;
  const sub = m[2];
  const download = !sub && searchParams.get("download") === "1";
  const variant: UploadCacheVariant = sub === "/meta" ? "meta"
    : sub === "/preview" ? "preview"
    : sub === "/view" ? "view"
    : !sub && !download && searchParams.get("variant") === "thumb" ? "thumb"
    : "original";
  return { assetId, variant, key: `${assetId}:${variant}`, download };
}

export function extractMessageAssetIds(messages: readonly ChatDisplayItem[]): Set<string> {
  const ids = new Set<string>();
  const add = (id?: string) => { if (id && ASSET_ID_RE.test(id)) ids.add(id); };
  const scanUrl = (url?: string) => {
    if (!url) return;
    MARKDOWN_UPLOAD_RE.lastIndex = 0;
    for (let m = MARKDOWN_UPLOAD_RE.exec(url); m; m = MARKDOWN_UPLOAD_RE.exec(url)) add(m[1]);
  };
  for (const msg of messages) {
    for (const att of msg.attachments ?? []) {
      add(att.id);
      scanUrl(att.url);
      scanUrl(att.posterUrl);
    }
    for (const part of msg.parts ?? []) {
      if ("asset" in part && part.asset) {
        add(part.asset.id);
        scanUrl(part.asset.url);
        scanUrl(part.asset.posterUrl);
      } else if (part.type === "markdown") {
        scanUrl(part.text);
      }
    }
    if (msg.text) scanUrl(msg.text);
    if (msg.author?.avatar) scanUrl(msg.author.avatar);
  }
  return ids;
}

export function extractMessageAttachments(messages: readonly ChatDisplayItem[]): ChatAttachment[] {
  const byId = new Map<string, ChatAttachment>();
  for (const msg of messages) {
    for (const att of msg.attachments ?? []) if (att?.id && !byId.has(att.id)) byId.set(att.id, att);
    for (const part of msg.parts ?? []) {
      if ("asset" in part && part.asset?.id && !byId.has(part.asset.id)) byId.set(part.asset.id, part.asset);
    }
  }
  return [...byId.values()];
}

export function dedupeTopics(items: readonly TopicSummary[]): TopicSummary[] {
  const seen = new Set<string>();
  const out: TopicSummary[] = [];
  for (const t of items) {
    if (!t?.id || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

export function toThreadProjection(scope: CachedDeliveryIdentity, thread: CachedTopicThread): ThreadProjection {
  return {
    scope: {
      hubId: scope.hubId, principalId: scope.principalId,
      ...(scope.generation ? { generation: scope.generation } : {}),
      streamEpoch: thread.projection.streamEpoch, topicId: thread.topicId, conversationId: thread.conversationId,
    },
    version: {
      messagesRevision: thread.projection.messagesRevision,
      liveRevision: thread.projection.liveRevision,
      privacyRevision: thread.projection.privacyRevision,
      maxCommittedEntryId: thread.projection.maxCommittedEntryId,
    },
    run: null,
    tombstones: thread.projection.tombstones,
    retiredEpochs: thread.projection.retiredEpochs,
    closedRuns: new Set(),
    hasMessages: thread.messages.length > 0 || thread.projection.messagesRevision > 0,
    hasLive: false,
  };
}

export function fromThreadProjection(p: ThreadProjection): SerializedThreadProjection {
  return {
    streamEpoch: p.scope.streamEpoch,
    messagesRevision: p.version.messagesRevision,
    liveRevision: p.version.liveRevision,
    privacyRevision: p.version.privacyRevision,
    maxCommittedEntryId: p.version.maxCommittedEntryId,
    tombstones: [...p.tombstones],
    retiredEpochs: [...p.retiredEpochs].slice(-16),
  };
}

export function mergeOrderedMessages(
  older: readonly ChatDisplayItem[],
  newer: readonly ChatDisplayItem[],
  tombstones: readonly ThreadTombstone[],
  maxCount: number,
): ChatDisplayItem[] {
  const hidden = new Set(tombstones.map((t) => t.entryId));
  const byId = new Map<number, ChatDisplayItem>();
  for (const m of older) if (m && Number.isSafeInteger(m.id) && m.id > 0 && !hidden.has(m.id)) byId.set(m.id, m);
  for (const m of newer) if (m && Number.isSafeInteger(m.id) && m.id > 0 && !hidden.has(m.id)) byId.set(m.id, m);
  const sorted = [...byId.values()].sort((a, b) => a.id - b.id);
  return sorted.length > maxCount ? sorted.slice(sorted.length - maxCount) : sorted;
}

export function patchUiCardInMessages(
  items: ChatDisplayItem[],
  card: Extract<HubToClientMessage, { type: "hub.ui_card" }>["card"],
): ChatDisplayItem[] {
  let changed = false;
  const next = items.map((x) => {
    if (!x.parts?.some((p) => p.type === "ui" && p.cardId === card.cardId)) return x;
    changed = true;
    return { ...x, parts: x.parts.map((p) => (p.type === "ui" && p.cardId === card.cardId ? { ...p, card } : p)) };
  });
  return changed ? next : items;
}

export const isPreviewableAttachmentForPrefetch = (att: ChatAttachment): boolean => {
  if (!att?.id || !Number.isSafeInteger(att.size) || att.size <= 0) return false;
  if (att.kind === "image" || att.kind === "audio") return true;
  if (isHtmlArtifact(att)) return true;
  const mime = (att.mimeType ?? "").split(";", 1)[0]!.trim().toLowerCase();
  const ext = (att.name ?? "").split(".").at(-1)?.toLowerCase() ?? "";
  if (mime === "image/svg+xml" || ext === "svg") return true;
  if (mime === "application/pdf" || ext === "pdf") return true;
  if (["docx", "xlsx", "pptx", "csv", "tsv", "md", "markdown", "json", "jsonl", "txt", "xml", "yaml", "yml", "toml", "ini", "log", "css", "js", "ts", "tsx", "jsx", "py", "sh", "sql", "rs", "go"].includes(ext)) return true;
  return mime.startsWith("text/") || mime === "application/json" || mime === "application/xml";
};
