import type http from "node:http";
import {
  getMessageParts, previewText,
  type ChatAttachment, type ChatDisplayItem, type ConversationFile, type ConversationFilesPage,
  type ConversationMessageWindow, type ConversationSearchFile, type ConversationSearchMatch,
  type ConversationSearchPage, type ThreadProjectionFields, type TopicActivity, type TopicSummary,
} from "@kulo/protocol";
import {
  extractMessageAttachments, parseUploadCacheRoute, type CachedTopicThread,
  type CachedUploadEntry, type PeerOfflineCache,
} from "./peer-offline-cache.js";

const RECENT_WINDOW_SIZE = 80;
const HISTORY_PAGE_SIZE = 80;
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/i;

export interface OfflineSnapshotResponse {
  cached: true;
  savedAt: number;
  deliveryIdentity: { hubId: string; principalId: string; generation?: string };
  activeTopicId: string;
  activeConversationId?: number;
  topics: TopicSummary[];
  projects: ReturnType<PeerOfflineCache["projects"]["slice"]>;
  topicActivities: Record<string, TopicActivity>;
  topicReadAt?: Record<string, number>;
  envs: ReturnType<PeerOfflineCache["envs"]["slice"]>;
  cluster: PeerOfflineCache["cluster"];
  settings?: PeerOfflineCache["settings"];
  messages: ChatDisplayItem[];
  historyBefore?: number;
  hasCachedThread: boolean;
  projection?: ThreadProjectionFields & { tombstones?: CachedTopicThread["projection"]["tombstones"] };
}

function threadFields(thread: CachedTopicThread): ThreadProjectionFields {
  const p = thread.projection;
  return {
    ...(p.streamEpoch ? { streamEpoch: p.streamEpoch } : {}),
    messagesRevision: p.messagesRevision,
    liveRevision: p.liveRevision,
    privacyRevision: p.privacyRevision,
    maxCommittedEntryId: p.maxCommittedEntryId,
    ...(p.tombstones.length ? { tombstones: p.tombstones } : {}),
  };
}

export function buildOfflineSnapshotResponse(cache: PeerOfflineCache, requestedTopicId?: string): Record<string, unknown> {
  if (!cache.canServeOffline() || !cache.deliveryIdentity) return { cached: false };
  const topics = [...cache.topics];
  const requested = requestedTopicId?.trim();
  const activeTopicId = requested && (requested === "root" || topics.some((t) => t.id === requested && !t.deletedAt) || cache.getThread(requested))
    ? requested
    : cache.activeTopicId || "root";
  const thread = cache.isTopicRestricted(activeTopicId) ? undefined : cache.getThread(activeTopicId);
  const topicMeta = topics.find((t) => t.id === activeTopicId);
  const allMsgs = thread?.messages ?? [];
  const start = Math.max(0, allMsgs.length - RECENT_WINDOW_SIZE);
  const recentMessages = allMsgs.slice(start);
  const hasOlderCached = start > 0;
  const historyBefore = hasOlderCached ? recentMessages[0]?.id : undefined;

  return {
    cached: true,
    savedAt: cache.savedAt,
    deliveryIdentity: cache.deliveryIdentity,
    activeTopicId,
    activeConversationId: thread?.conversationId ?? topicMeta?.conversationId,
    topics,
    projects: [...cache.projects],
    topicActivities: { ...cache.topicActivities },
    ...(cache.topicReadAt ? { topicReadAt: { ...cache.topicReadAt } } : {}),
    envs: [...cache.envs],
    cluster: cache.cluster,
    ...(cache.settings ? { settings: cache.settings } : {}),
    messages: recentMessages,
    ...(historyBefore !== undefined ? { historyBefore } : {}),
    hasCachedThread: Boolean(thread),
    ...(thread ? { projection: threadFields(thread) } : {}),
  };
}

export function buildOfflineTopicHistory(cache: PeerOfflineCache, topicId: string, before: number): Record<string, unknown> | undefined {
  if (!Number.isSafeInteger(before) || before < 1 || cache.isTopicRestricted(topicId)) return undefined;
  const thread = cache.getThread(topicId);
  if (!thread) return undefined;
  const older = thread.messages.filter((m) => m.id < before);
  const slice = older.length > HISTORY_PAGE_SIZE ? older.slice(older.length - HISTORY_PAGE_SIZE) : older;
  const hasMoreCached = older.length > slice.length;
  const beforeEntryId = hasMoreCached ? slice[0]?.id : undefined;
  return {
    ...threadFields(thread),
    conversationId: thread.conversationId,
    messages: slice,
    ...(beforeEntryId !== undefined ? { beforeEntryId } : {}),
    hasMore: hasMoreCached,
  };
}

export function buildOfflineMessageWindow(cache: PeerOfflineCache, topicId: string, messageId: number): ConversationMessageWindow | undefined {
  if (!Number.isSafeInteger(messageId) || messageId < 1 || cache.isTopicRestricted(topicId)) return undefined;
  const thread = cache.getThread(topicId);
  if (!thread) return undefined;
  const idx = thread.messages.findIndex((m) => m.id === messageId);
  if (idx < 0) return undefined;
  const start = Math.max(0, idx - 30);
  const end = Math.min(thread.messages.length, idx + 31);
  const messages = thread.messages.slice(start, end);
  return {
    ...threadFields(thread),
    topicId,
    conversationId: thread.conversationId,
    messageId,
    messages,
    ...(start > 0 && messages[0] ? { beforeEntryId: messages[0].id } : {}),
    hasMore: start > 0,
  };
}

export function buildOfflineTopicFiles(cache: PeerOfflineCache, topicId: string, opts: { cursor?: string; limit?: number } = {}): ConversationFilesPage | undefined {
  if (cache.isTopicRestricted(topicId)) return undefined;
  const thread = cache.getThread(topicId);
  if (!thread) return undefined;
  const all: ConversationFile[] = [];
  const seen = new Set<string>();
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const m = thread.messages[i]!;
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "dispatch") continue;
    for (const asset of extractMessageAttachments([m])) {
      if (seen.has(asset.id)) continue;
      seen.add(asset.id);
      all.push({ asset, messageId: m.id, role: m.role, ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}) });
    }
  }
  const offset = opts.cursor && /^\d+$/.test(opts.cursor) ? Number(opts.cursor) : 0;
  const limit = Math.max(1, Math.min(100, opts.limit ?? 40));
  const items = all.slice(offset, offset + limit);
  const next = offset + items.length < all.length ? String(offset + items.length) : undefined;
  return { items, total: all.length, ...(next ? { nextCursor: next } : {}) };
}

function messageBodyText(item: ChatDisplayItem): string {
  const parts = getMessageParts(item);
  const text = parts.flatMap((p) => (
    p.type === "markdown" ? [p.text] : p.type === "code" ? [p.code] : p.type === "ui" || p.type === "mcp-app" ? [p.fallbackText]
      : "caption" in p && p.caption ? [p.caption] : []
  )).join("\n");
  return text || item.text || "";
}

function toSearchFiles(atts: readonly ChatAttachment[]): ConversationSearchFile[] {
  return atts.map((a) => ({ id: a.id, name: a.name, size: a.size, kind: a.kind }));
}

export function buildOfflineConversationSearch(cache: PeerOfflineCache, params: URLSearchParams): ConversationSearchPage | undefined {
  if (!cache.canServeOffline()) return undefined;
  const query = (params.get("q") ?? "").trim().toLocaleLowerCase();
  const topicId = params.get("topicId")?.trim() || undefined;
  const scope = params.get("scope") === "family" ? "family" : undefined;
  const view = (params.get("view") ?? "messages") as "messages" | "files" | "media" | "links";
  const sender = params.get("sender")?.trim() || undefined;
  const after = params.get("after") ? Number(params.get("after")) : undefined;
  const before = params.get("before") ? Number(params.get("before")) : undefined;
  const limit = Math.max(1, Math.min(100, Number(params.get("limit")) || 40));
  const offset = params.get("cursor") && /^\d+$/.test(params.get("cursor")!) ? Number(params.get("cursor")) : 0;

  const topicMap = new Map(cache.topics.filter((t) => !t.deletedAt).map((t) => [t.id, t]));
  const allowedTopics = new Set<string>();
  if (topicId) {
    if (cache.isTopicRestricted(topicId)) return { items: [], senders: [] };
    allowedTopics.add(topicId);
    if (scope === "family") {
      for (const t of topicMap.values()) {
        if (!t.archived && t.collaboration?.parentId === topicId && !cache.isTopicRestricted(t.id)) allowedTopics.add(t.id);
      }
    }
  } else {
    for (const thread of cache.allThreads()) {
      if (!cache.isTopicRestricted(thread.topicId)) allowedTopics.add(thread.topicId);
    }
  }

  const senderMap = new Map<string, { id: string; name: string }>();
  const matches: Array<{ sortTs: number; sortId: number; match: ConversationSearchMatch }> = [];

  for (const tid of allowedTopics) {
    const thread = cache.getThread(tid);
    if (!thread) continue;
    const topic = topicMap.get(tid);
    const topicTitle = topic?.title || (tid === "root" ? "Kulo" : tid);
    for (const m of thread.messages) {
      if (m.role !== "user" && m.role !== "assistant" && m.role !== "dispatch") continue;
      const sid = m.role === "user" ? "user" : (m.author?.id || "kulo");
      const sname = m.role === "user" ? "user" : (m.author?.name || "Kulo");
      if (!senderMap.has(sid)) senderMap.set(sid, { id: sid, name: sname });

      if (sender && sender !== "all" && sid !== sender) continue;
      if (after !== undefined && Number.isFinite(after) && (m.createdAt ?? 0) < after) continue;
      if (before !== undefined && Number.isFinite(before) && (m.createdAt ?? 0) >= before) continue;

      const atts = extractMessageAttachments([m]);
      const rawText = messageBodyText(m);
      const files = view === "files" ? atts.filter((a) => a.kind === "file")
        : view === "media" ? atts.filter((a) => a.kind === "image" || a.kind === "video")
        : atts;

      if (view === "files" || view === "media") {
        if (!files.length) continue;
      } else if (view === "links") {
        if (!URL_RE.test(rawText)) continue;
      }

      const haystack = `${rawText}\n${files.map((f) => f.name).join("\n")}`.toLocaleLowerCase();
      if (query && !haystack.includes(query)) continue;

      const excerpt = previewText(rawText).slice(0, 220);
      matches.push({
        sortTs: m.createdAt ?? 0,
        sortId: m.id,
        match: {
          kind: "message",
          topicId: tid,
          topicTitle,
          ...(topic?.archived ? { archived: true } : {}),
          ...(topic?.projectId ? { projectId: topic.projectId } : {}),
          messageId: m.id,
          role: m.role,
          ...(m.createdAt !== undefined ? { createdAt: m.createdAt } : {}),
          excerpt,
          ...(m.author ? { author: m.author } : {}),
          ...(files.length ? { files: toSearchFiles(files) } : {}),
        },
      });
    }
  }

  matches.sort((a, b) => b.sortTs - a.sortTs || b.sortId - a.sortId);
  const pageItems = matches.slice(offset, offset + limit).map((x) => x.match);
  const nextCursor = offset + pageItems.length < matches.length ? String(offset + pageItems.length) : undefined;
  return {
    items: pageItems,
    ...(nextCursor ? { nextCursor } : {}),
    senders: [...senderMap.values()],
  };
}

export function tryServeOfflineRest(
  cache: PeerOfflineCache,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: URL,
): boolean {
  if (req.method !== "GET" || !cache.canServeOffline()) return false;
  const p = target.pathname;
  const send = (body: unknown) => {
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-kulo-cache": "offline",
    }).end(JSON.stringify(body));
    return true;
  };

  if (p === "/api/topics") return send({ items: cache.topics });
  if (p === "/api/projects") return send({ projects: cache.projects });
  if (p === "/api/settings" && cache.settings) return send(cache.settings);
  if (p === "/api/conversations/search") {
    const page = buildOfflineConversationSearch(cache, target.searchParams);
    return page ? send(page) : false;
  }
  const msgHist = /^\/api\/topics\/([^/]+)\/messages$/.exec(p);
  if (msgHist) {
    let tid: string;
    try { tid = decodeURIComponent(msgHist[1]!); } catch { return false; }
    const before = Number(target.searchParams.get("before"));
    const page = buildOfflineTopicHistory(cache, tid, before);
    return page ? send(page) : false;
  }
  const msgWin = /^\/api\/topics\/([^/]+)\/messages\/(\d+)$/.exec(p);
  if (msgWin) {
    let tid: string;
    try { tid = decodeURIComponent(msgWin[1]!); } catch { return false; }
    const win = buildOfflineMessageWindow(cache, tid, Number(msgWin[2]));
    return win ? send(win) : false;
  }
  const filesMatch = /^\/api\/topics\/([^/]+)\/files$/.exec(p);
  if (filesMatch) {
    let tid: string;
    try { tid = decodeURIComponent(filesMatch[1]!); } catch { return false; }
    const limitRaw = target.searchParams.get("limit");
    const page = buildOfflineTopicFiles(cache, tid, {
      cursor: target.searchParams.get("cursor") ?? undefined,
      limit: limitRaw ? Number(limitRaw) : undefined,
    });
    return page ? send(page) : false;
  }
  return false;
}

function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  if (header.length > 128 || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) {
    const suffix = Number(m[2]);
    return !Number.isSafeInteger(suffix) || suffix <= 0 ? null : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : size - 1;
  return !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start
    ? null : { start, end: Math.min(end, size - 1) };
}

function matchesEtag(header: string | undefined, etag: string | undefined): boolean {
  if (!header || !etag) return false;
  const clean = (v: string) => v.trim().replace(/^W\//, "");
  const target = clean(etag);
  return header.split(",").some((part) => part.trim() === "*" || clean(part) === target);
}

export async function tryServeOfflineUpload(
  cache: PeerOfflineCache,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  target: URL,
): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const route = parseUploadCacheRoute(target.pathname, target.searchParams);
  if (!route) return false;
  let entry: CachedUploadEntry | undefined = await cache.getUpload(route.assetId, route.variant);
  // If thumbnail isn't cached yet, fall back to cached original image so thumbnails still render offline.
  if (!entry && route.variant === "thumb") {
    const orig = await cache.getUpload(route.assetId, "original");
    if (orig && orig.meta.contentType.startsWith("image/")) entry = orig;
  }
  if (!entry || res.headersSent || res.destroyed) return false;

  const { meta, body } = entry;
  const baseHeaders: http.OutgoingHttpHeaders = {
    "content-type": meta.contentType,
    "cache-control": "private, no-store",
    "x-content-type-options": meta.xContentTypeOptions ?? "nosniff",
    "referrer-policy": meta.referrerPolicy ?? "no-referrer",
    "cross-origin-resource-policy": meta.corp ?? "same-origin",
    "x-kulo-cache": "offline",
    ...(meta.csp ? { "content-security-policy": meta.csp } : route.variant !== "meta" ? { "content-security-policy": "default-src 'none'; sandbox" } : {}),
    ...(meta.etag ? { etag: meta.etag } : {}),
    ...(meta.contentDisposition ? {
      "content-disposition": route.download ? meta.contentDisposition.replace(/^inline;/i, "attachment;") : meta.contentDisposition,
    } : {}),
  };

  if (!req.headers.range && matchesEtag(req.headers["if-none-match"], meta.etag)) {
    res.writeHead(304, baseHeaders).end();
    return true;
  }

  if (req.method === "GET" && req.headers.range && route.variant !== "meta" && route.variant !== "preview" && route.variant !== "view") {
    const ifRange = req.headers["if-range"];
    if (!ifRange || ifRange === meta.etag) {
      const range = parseByteRange(req.headers.range, body.length);
      if (range === null) {
        res.writeHead(416, { ...baseHeaders, "content-range": `bytes */${body.length}`, "content-length": "0" }).end();
        return true;
      }
      const slice = body.subarray(range.start, range.end + 1);
      res.writeHead(206, {
        ...baseHeaders,
        "accept-ranges": "bytes",
        "content-range": `bytes ${range.start}-${range.end}/${body.length}`,
        "content-length": String(slice.length),
      }).end(slice);
      return true;
    }
  }

  if (route.variant !== "meta" && route.variant !== "preview" && route.variant !== "view") {
    baseHeaders["accept-ranges"] = "bytes";
  }
  baseHeaders["content-length"] = String(body.length);
  res.writeHead(200, baseHeaders).end(req.method === "HEAD" ? undefined : body);
  return true;
}
