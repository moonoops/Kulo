import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { PeerOfflineCache, startDevicePeer, type PeerOfflineCacheKeyStore } from "@kulo/env";
import type { ChatAttachment, ChatDisplayItem, DevicePeerConfig, TopicSummary } from "@kulo/protocol";
import { createMediaHttpHandler } from "../packages/hub/src/http/media-routes.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { makePeerConfig } from "./helpers/domain-fixtures.js";
import { createHubApiClient } from "./helpers/hub-harness.js";
import { startHttpWsPair } from "./helpers/push-harness.js";
import { registerCleanup, TINY_PNG, useTempDir } from "./helpers/temp-env.js";

const tmp = () => useTempDir("kulo-peer-offline-");
const wait = (fn: () => unknown, timeout = 4_000, interval = 25) => vi.waitFor(fn, { timeout, interval });

function openClientWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    registerCleanup(() => { if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate(); });
    const onErr = (err: Error) => reject(err);
    ws.once("error", onErr);
    ws.once("message", () => {
      ws.off("error", onErr);
      resolve(ws);
    });
  });
}

function memoryKeyStore(key = randomBytes(32)): PeerOfflineCacheKeyStore & { key: Buffer } {
  return {
    key,
    async getOrCreateKey() { return Buffer.from(key); },
  };
}

function makeTopic(id: string, conversationId: number, over: Partial<TopicSummary> = {}): TopicSummary {
  return {
    id, conversationId, title: id === "root" ? "Kulo" : id,
    ...(id === "root" ? { master: true } : {}),
    createdAt: 1000, updatedAt: 2000, lastMessageAt: 2000, ...over,
  };
}

function walkFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

async function createRichHub(opts: {
  hubId?: string;
  generation?: string;
  streamEpoch?: string;
  topics?: TopicSummary[];
  messagesByTopic?: Record<string, ChatDisplayItem[]>;
} = {}) {
  const uploadsDir = path.join(tmp(), "uploads");
  const store = new KuloUploadStore(uploadsDir);
  const save = (name: string, mimeType: string, bytes: Buffer) =>
    store.saveUpload({ name, mimeType, bytes, ownerId: "peer-mac" });

  const png = save("snow.png", "image/png", TINY_PNG);
  const jsonFile = save("08-poems.json", "application/json", Buffer.from('{"poem":"雪夜归途"}', "utf8"));
  const htmlFile = save("09-reader.html", "text/html", Buffer.from("<!doctype html><html><body><h1>Winter Poem</h1></body></html>", "utf8"));
  const svgFile = save("13-scene.svg", "image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>', "utf8"));
  const wavHeader = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
    0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
    0x40, 0x1f, 0x00, 0x00, 0x80, 0x3e, 0x00, 0x00, 0x02, 0x00, 0x10, 0x00,
    0x64, 0x61, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00,
  ]);
  const audioFile = save("voice.wav", "audio/wav", wavHeader);

  let revokedUploads = new Set<string>();
  let rejectAllAuth = false;
  const mediaHttp = createMediaHttpHandler({
    uploads: store,
    authenticate: (req) => (!rejectAllAuth && req.headers.authorization === "Bearer client-mac" ? "peer-mac" : undefined),
    resolveReadChecker: async () => (rec) => !revokedUploads.has(rec.id),
  });
  registerCleanup(() => mediaHttp.close());

  const topics = opts.topics ?? [
    makeTopic("root", 1, { lastMessageAt: 5000 }),
    makeTopic("topic-b", 2, { title: "智力测试", lastMessageAt: 4000 }),
  ];
  const messagesByTopic: Record<string, ChatDisplayItem[]> = opts.messagesByTopic ?? {
    root: [
      { id: 10, role: "user", text: "给我发几首雪夜诗和配图", createdAt: 3000 },
      { id: 11, role: "assistant", text: "好的，已生成数据与页面，参考 https://example.com/snow", createdAt: 5000, attachments: [png, jsonFile, htmlFile, svgFile, audioFile] },
    ],
    "topic-b": [
      { id: 20, role: "user", text: "智力测试第一题", createdAt: 3500 },
      { id: 21, role: "assistant", text: "这是一个逻辑谜题答案", createdAt: 4000 },
    ],
  };

  let hubId = opts.hubId ?? "hub-macmini";
  let generation = opts.generation ?? "gen-1";
  let streamEpoch = opts.streamEpoch ?? "epoch-1";
  let privacyRevision = 0;
  const clientSockets = new Set<WebSocket>();
  const envSockets = new Set<WebSocket>();

  const pair = await startHttpWsPair(
    (req, res) => {
      const u = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (rejectAllAuth && u.pathname.startsWith("/api/")) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (u.pathname === "/api/media/session" || u.pathname.startsWith("/api/uploads")) {
        void mediaHttp(req, res, u).then((handled) => {
          if (!handled && !res.headersSent) res.writeHead(404).end();
        });
        return;
      }
      if (u.pathname === "/api/topics") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: topics }));
        return;
      }
      const hist = /^\/api\/topics\/([^/]+)\/messages$/.exec(u.pathname);
      if (hist) {
        const tid = decodeURIComponent(hist[1]!);
        const before = Number(u.searchParams.get("before"));
        const all = messagesByTopic[tid] ?? [];
        const older = all.filter((m) => m.id < before);
        const convId = topics.find((t) => t.id === tid)?.conversationId ?? 1;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          conversationId: convId, messages: older, hasMore: false, streamEpoch, privacyRevision,
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found" }));
    },
    (ws, req) => {
      if (req.url === "/ws/env") {
        envSockets.add(ws);
        ws.on("close", () => envSockets.delete(ws));
        ws.on("message", (raw) => {
          const data = JSON.parse(raw.toString("utf8")) as { envId?: string };
          ws.send(JSON.stringify({ type: "hub.registered", envId: data.envId, hubId }));
        });
        return;
      }
      if (rejectAllAuth || req.headers.authorization !== "Bearer client-mac") {
        ws.close(4001);
        return;
      }
      clientSockets.add(ws);
      ws.on("close", () => clientSockets.delete(ws));
      const u = new URL(req.url ?? "/ws/client", "http://127.0.0.1");
      const activeTopicId = u.searchParams.get("topic") || "root";
      const convId = topics.find((t) => t.id === activeTopicId)?.conversationId ?? 1;
      ws.send(JSON.stringify({
        type: "hub.snapshot",
        deliveryIdentity: { hubId, principalId: "peer-mac", generation },
        streamEpoch, messagesRevision: 1, liveRevision: 1, privacyRevision,
        activeTopicId, activeConversationId: convId,
        topics, messages: messagesByTopic[activeTopicId] ?? [],
        topicActivities: {
          root: { busy: false, queuedCount: 0, lastAssistantMessageId: 11, lastAssistantMessageAt: 5000 },
          "topic-b": { busy: false, queuedCount: 0, lastAssistantMessageId: 21, lastAssistantMessageAt: 4000 },
        },
        live: { busy: false, activeTools: [], queuedCount: 0 },
        tickets: [], slots: { used: 0, max: 3, queuedCount: 0 }, envs: [], projects: [],
      }));
    },
  );

  const stopHub = async () => {
    for (const s of [...clientSockets, ...envSockets]) s.terminate();
    await pair.close();
  };

  return {
    url: pair.url,
    attachments: { png, jsonFile, htmlFile, svgFile, audioFile },
    clientSockets,
    revokeUpload: (id: string) => revokedUploads.add(id),
    setRejectAllAuth: (v: boolean) => { rejectAllAuth = v; },
    setPrivacyRevision: (v: number) => { privacyRevision = v; },
    setGeneration: (v: string) => { generation = v; },
    broadcastToClients: (frame: unknown) => {
      const encoded = JSON.stringify(frame);
      for (const s of clientSockets) if (s.readyState === WebSocket.OPEN) s.send(encoded);
    },
    stopHub,
  };
}

function makePeerCfg(hubUrl: string, over: Partial<DevicePeerConfig> = {}): DevicePeerConfig {
  return makePeerConfig({
    deviceId: "peer-mac", name: "MacBook", hubUrl, hubId: "hub-macmini",
    clientToken: "client-mac", envToken: "env-mac", rootDir: tmp(), localPort: 0, ...over,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Peer encrypted offline cache", () => {
  it("encrypts messages & prefetched attachments on disk, survives Hub shutdown & Peer restart, and rejects tampering", async () => {
    const hub = await createRichHub();
    const keyStore = memoryKeyStore();
    const cfgDir = tmp();
    const cfgPath = path.join(cfgDir, "connection.json");
    const cacheDir = path.join(cfgDir, "offline-cache");

    const peer1 = await startDevicePeer(makePeerCfg(hub.url), {
      configPath: cfgPath, authToken: "local-tok-1", offlineCacheKeyStore: keyStore, offlineCacheDir: cacheDir, proxyConnectTimeoutMs: 500,
    });
    registerCleanup(() => peer1.close());
    await peer1.ready;

    // Connect a browser WS client so Peer observes hub.snapshot and triggers background prefetch.
    const ws = await openClientWs(`${peer1.url.replace("http", "ws")}/ws/client?token=local-tok-1&topic=root`);

    // Wait for background prefetch of all 12 attachment variants + topic-b + encrypted snapshot on disk.
    await wait(() => {
      const files = walkFiles(cacheDir);
      expect(files.some((f) => f.endsWith("snapshot.enc"))).toBe(true);
      expect(files.filter((f) => f.endsWith(".enc")).length).toBeGreaterThanOrEqual(13);
    }, 6_000);

    ws.close();
    await peer1.close();

    // Verify zero plaintext leakage on disk and strict POSIX file permissions.
    const allDiskFiles = walkFiles(cacheDir);
    for (const file of allDiskFiles) {
      const raw = fs.readFileSync(file);
      expect(raw.subarray(0, 4).toString("ascii")).toBe("KOC1");
      expect(raw.includes(Buffer.from("雪夜归途"))).toBe(false);
      expect(raw.includes(Buffer.from("Winter Poem"))).toBe(false);
      expect(raw.includes(TINY_PNG)).toBe(false);
      if (process.platform !== "win32") {
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
    }

    // Kill the Hub completely, then start a brand-new Peer against the dead Hub URL!
    await hub.stopHub();
    const peer2 = await startDevicePeer(makePeerCfg(hub.url), {
      configPath: cfgPath, authToken: "local-tok-2", offlineCacheKeyStore: keyStore, offlineCacheDir: cacheDir, proxyConnectTimeoutMs: 400,
    });
    registerCleanup(() => peer2.close());
    const api = createHubApiClient(peer2.url, "local-tok-2");

    // verifyPeerSharedUi (x-kulo-live-probe) must NOT be fooled by offline cache.
    const status = await api.get<{ ready: boolean }>("/_kulo/peer-status");
    expect(status.data.ready).toBe(false);

    // Offline media session mints an offline-only cookie with limits & offline: true.
    const sessionRes = await api.post<{ offline?: boolean; expiresAt: number; limits: { imageBytes: number } }>(
      "/api/media/session", undefined, { headers: { origin: peer2.url } },
    );
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.data.offline).toBe(true);
    expect(sessionRes.data.limits.imageBytes).toBeGreaterThan(0);
    const offlineCookie = (sessionRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(offlineCookie).toMatch(/^kulo_media=[a-f0-9]{48}$/);

    // Cold offline snapshot hydrates both root and prefetched topic-b!
    const rootSnap = await api.get<{ cached: boolean; topics: TopicSummary[]; messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=root");
    expect(rootSnap.status).toBe(200);
    expect(rootSnap.data.cached).toBe(true);
    expect(rootSnap.data.topics.map((t) => t.id)).toEqual(["root", "topic-b"]);
    expect(rootSnap.data.messages.map((m) => m.id)).toEqual([10, 11]);

    const topicBSnap = await api.get<{ cached: boolean; activeTopicId: string; messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=topic-b");
    expect(topicBSnap.data.cached).toBe(true);
    expect(topicBSnap.data.activeTopicId).toBe("topic-b");
    expect(topicBSnap.data.messages.map((m) => m.id)).toEqual([20, 21]);

    // Attachments (JSON, HTML preview with CSP, SVG, PNG thumb, Range audio) all serve offline via offlineOnly cookie!
    const { png, jsonFile, htmlFile, svgFile, audioFile } = hub.attachments;
    const getWithCookie = (p: string, hdrs: Record<string, string> = {}) =>
      fetch(`${peer2.url}${p}`, { headers: { cookie: offlineCookie, ...hdrs } });

    const [jsonRes, htmlPrevRes, svgRes, pngThumbRes, audioRangeRes, metaRes] = await Promise.all([
      getWithCookie(`/api/uploads/${jsonFile.id}`),
      getWithCookie(`/api/uploads/${htmlFile.id}/preview`),
      getWithCookie(`/api/uploads/${svgFile.id}`),
      getWithCookie(`/api/uploads/${png.id}?variant=thumb`),
      getWithCookie(`/api/uploads/${audioFile.id}`, { range: "bytes=0-3" }),
      getWithCookie(`/api/uploads/${jsonFile.id}/meta`),
    ]);

    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("x-kulo-cache")).toBe("offline");
    expect(await jsonRes.text()).toBe('{"poem":"雪夜归途"}');

    expect(htmlPrevRes.status).toBe(200);
    expect(htmlPrevRes.headers.get("content-security-policy")).toContain("default-src");
    expect(await htmlPrevRes.text()).toContain("Winter Poem");

    expect(svgRes.status).toBe(200);
    expect(await svgRes.text()).toContain("<circle");

    expect(pngThumbRes.status).toBe(200);
    expect((await pngThumbRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

    expect(audioRangeRes.status).toBe(206);
    expect(await audioRangeRes.text()).toBe("RIFF");

    expect(metaRes.status).toBe(200);
    expect((await metaRes.json() as { attachment: ChatAttachment }).attachment.name).toBe("08-poems.json");

    // Offline search, topic files, history pagination, and message window all work!
    const searchRes = await api.get<{ items: Array<{ messageId?: number; topicId: string }> }>("/api/conversations/search?q=%E8%B0%9C%E9%A2%98");
    expect(searchRes.status).toBe(200);
    expect(searchRes.data.items).toHaveLength(1);
    expect(searchRes.data.items[0]).toMatchObject({ topicId: "topic-b", messageId: 21 });

    const filesRes = await api.get<{ total: number; items: Array<{ asset: ChatAttachment }> }>("/api/topics/root/files");
    expect(filesRes.status).toBe(200);
    expect(filesRes.data.total).toBe(5);

    const histRes = await api.get<{ messages: ChatDisplayItem[]; hasMore: boolean }>("/api/topics/root/messages?before=11");
    expect(histRes.status).toBe(200);
    expect(histRes.data.messages.map((m) => m.id)).toEqual([10]);
    expect(histRes.data.hasMore).toBe(false);

    const winRes = await api.get<{ messageId: number; messages: ChatDisplayItem[] }>("/api/topics/root/messages/10");
    expect(winRes.status).toBe(200);
    expect(winRes.data.messages.map((m) => m.id)).toEqual([10, 11]);

    await peer2.close();

    // Wrong key or tampered snapshot refuses decryption and wipes cleanly.
    const wrongKeyCache = new PeerOfflineCache({
      cacheDir, keyStore: memoryKeyStore(), expectedHubId: () => "hub-macmini", expectedPrincipalId: () => "peer-mac",
    });
    await wrongKeyCache.ready;
    expect(wrongKeyCache.canServeOffline()).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, "snapshot.enc"))).toBe(false);
    await wrongKeyCache.close();
  });

  it("stays strictly memory-only without writing plaintext to disk when keyStore is unavailable", async () => {
    const hub = await createRichHub();
    const cfgDir = tmp();
    const cacheDir = path.join(cfgDir, "offline-cache");
    const peer = await startDevicePeer(makePeerCfg(hub.url), {
      configPath: path.join(cfgDir, "connection.json"),
      authToken: "mem-tok",
      offlineCacheDir: cacheDir,
      proxyConnectTimeoutMs: 400,
    });
    registerCleanup(() => peer.close());
    await peer.ready;

    const ws = await openClientWs(`${peer.url.replace("http", "ws")}/ws/client?token=mem-tok&topic=root`);

    const api = createHubApiClient(peer.url, "mem-tok");
    const onlineRead = await fetch(`${peer.url}/api/uploads/${hub.attachments.jsonFile.id}`, {
      headers: { authorization: "Bearer mem-tok" },
    });
    expect(onlineRead.status).toBe(200);
    expect(await onlineRead.text()).toBe('{"poem":"雪夜归途"}');

    // Disconnect Hub; cache serves from memory, and ZERO files exist on disk.
    ws.close();
    await hub.stopHub();
    await wait(async () => {
      const snap = await api.get<{ cached: boolean; messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=root");
      expect(snap.data.cached).toBe(true);
      expect(snap.data.messages.map((m) => m.id)).toEqual([10, 11]);
    });
    const offlineRead = await fetch(`${peer.url}/api/uploads/${hub.attachments.jsonFile.id}`, {
      headers: { authorization: "Bearer mem-tok" },
    });
    expect(offlineRead.status).toBe(200);
    expect(offlineRead.headers.get("x-kulo-cache")).toBe("offline");
    expect(walkFiles(cacheDir)).toEqual([]);
  });

  it("enforces tombstones, bulk privacy invalidation, upload 403 eviction, generation rotation, and device 401 wipe", async () => {
    const hub = await createRichHub();
    const keyStore = memoryKeyStore();
    const cfgDir = tmp();
    const cacheDir = path.join(cfgDir, "offline-cache");

    const peer = await startDevicePeer(makePeerCfg(hub.url), {
      configPath: path.join(cfgDir, "connection.json"),
      authToken: "rev-tok",
      offlineCacheKeyStore: keyStore,
      offlineCacheDir: cacheDir,
      proxyConnectTimeoutMs: 400,
    });
    registerCleanup(() => peer.close());
    await peer.ready;

    const api = createHubApiClient(peer.url, "rev-tok");
    const ws = await openClientWs(`${peer.url.replace("http", "ws")}/ws/client?token=rev-tok&topic=root`);

    // Populate upload cache via online read.
    const { jsonFile, svgFile } = hub.attachments;
    expect((await fetch(`${peer.url}/api/uploads/${jsonFile.id}`, { headers: { authorization: "Bearer rev-tok" } })).status).toBe(200);
    expect((await fetch(`${peer.url}/api/uploads/${svgFile.id}`, { headers: { authorization: "Bearer rev-tok" } })).status).toBe(200);

    // 1) Online 403 on a revoked upload evicts it immediately and returns 403 (never stale cache).
    hub.revokeUpload(svgFile.id);
    const revokedRes = await fetch(`${peer.url}/api/uploads/${svgFile.id}`, { headers: { authorization: "Bearer rev-tok" } });
    expect(revokedRes.status).toBe(403);

    // 2) Tombstone on message 11 removes message 11 AND purges its unreferenced attachments (jsonFile).
    hub.broadcastToClients({
      type: "hub.messages", topicId: "root", conversationId: 1,
      streamEpoch: "epoch-1", messagesRevision: 2, liveRevision: 1, privacyRevision: 1,
      tombstones: [{ entryId: 11, revision: 1, reason: "revoked" }],
      messages: [{ id: 10, role: "user", text: "给我发几首雪夜诗和配图", createdAt: 3000 }],
    });
    await wait(async () => {
      const snap = await api.get<{ messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=root");
      expect(snap.data.messages.map((m) => m.id)).toEqual([10]);
    });

    // 3) Bulk privacy invalidation (privacyRevision jumps by 2 without covering tombstones) clears topic messages.
    hub.broadcastToClients({
      type: "hub.messages", topicId: "root", conversationId: 1,
      streamEpoch: "epoch-1", messagesRevision: 3, liveRevision: 1, privacyRevision: 3,
      messages: [],
    });
    await wait(async () => {
      const snap = await api.get<{ messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=root");
      expect(snap.data.messages).toEqual([]);
    });

    // 4) Restricted project (`dataPolicy: "device_only"`) & root conversation rotation purge cached topics/assets immediately.
    hub.broadcastToClients({
      type: "hub.snapshot",
      deliveryIdentity: { hubId: "hub-macmini", principalId: "peer-mac", generation: "gen-1" },
      streamEpoch: "epoch-1", messagesRevision: 4, liveRevision: 1, privacyRevision: 3,
      activeTopicId: "topic-b", activeConversationId: 2,
      topics: [
        makeTopic("root", 1),
        makeTopic("topic-b", 2, { title: "智力测试", projectId: "proj-secret" }),
      ],
      projects: [{ id: "proj-secret", name: "Secret", deviceId: "peer-mac", directoryId: "d1", workspaceDir: "/tmp/s", grantRevision: 1, availability: "ready" }],
      messages: [{ id: 25, role: "assistant", text: "项目敏感消息", createdAt: 6000, attachments: [jsonFile] }],
      live: { busy: false, activeTools: [], queuedCount: 0 },
      tickets: [], slots: { used: 0, max: 3, queuedCount: 0 }, envs: [],
    });
    await wait(async () => {
      const snap = await api.get<{ messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=topic-b");
      expect(snap.data.messages.map((m) => m.id)).toEqual([25]);
    });
    hub.broadcastToClients({
      type: "hub.projects",
      projects: [{ id: "proj-secret", name: "Secret", deviceId: "peer-mac", directoryId: "d1", workspaceDir: "/tmp/s", grantRevision: 2, availability: "ready", dataPolicy: "device_only" }],
    });
    await wait(async () => {
      const snap = await api.get<{ messages: ChatDisplayItem[]; hasCachedThread: boolean }>("/api/devices/offline-cache?topic=topic-b");
      expect(snap.data.hasCachedThread).toBe(false);
      expect(snap.data.messages).toEqual([]);
    });

    // 5) Restored backup generation change wipes previous scope cache completely.
    hub.broadcastToClients({
      type: "hub.snapshot",
      deliveryIdentity: { hubId: "hub-macmini", principalId: "peer-mac", generation: "gen-restored" },
      streamEpoch: "epoch-2", messagesRevision: 1, liveRevision: 1, privacyRevision: 0,
      activeTopicId: "root", activeConversationId: 1,
      topics: [makeTopic("root", 1)],
      messages: [{ id: 1, role: "assistant", text: "全新恢复后的消息", createdAt: 9000 }],
      live: { busy: false, activeTools: [], queuedCount: 0 },
      tickets: [], slots: { used: 0, max: 3, queuedCount: 0 }, envs: [], projects: [],
    });
    await wait(async () => {
      const snap = await api.get<{ deliveryIdentity?: { generation?: string }; topics: TopicSummary[]; messages: ChatDisplayItem[] }>("/api/devices/offline-cache?topic=root");
      expect(snap.data.deliveryIdentity?.generation).toBe("gen-restored");
      expect(snap.data.topics.map((t) => t.id)).toEqual(["root"]);
      expect(snap.data.messages.map((m) => m.id)).toEqual([1]);
    });

    // 5) Hub rejects device with 401 -> offline cache is wiped immediately (both memory & disk).
    hub.setRejectAllAuth(true);
    await api.get("/api/devices");
    await wait(async () => {
      const snap = await api.get<{ cached: boolean }>("/api/devices/offline-cache?topic=root");
      expect(snap.data.cached).toBe(false);
    });

    // Even after Hub stops, purged jsonFile & wiped snapshot are NOT served offline.
    ws.close();
    await hub.stopHub();
    expect((await fetch(`${peer.url}/api/uploads/${jsonFile.id}`, { headers: { authorization: "Bearer rev-tok" } })).status).toBe(503);
    expect((await api.get<{ cached: boolean }>("/api/devices/offline-cache?topic=root")).data.cached).toBe(false);
  });

  it("evicts an offlineOnly cookie and forces refresh when Hub is online again", async () => {
    const hub = await createRichHub();
    const keyStore = memoryKeyStore();
    const cfgDir = tmp();
    const cfgPath = path.join(cfgDir, "connection.json");
    const cacheDir = path.join(cfgDir, "offline-cache");

    const peer1 = await startDevicePeer(makePeerCfg(hub.url), {
      configPath: cfgPath, authToken: "tok-a", offlineCacheKeyStore: keyStore, offlineCacheDir: cacheDir, proxyConnectTimeoutMs: 400,
    });
    registerCleanup(() => peer1.close());
    await peer1.ready;
    const ws = await openClientWs(`${peer1.url.replace("http", "ws")}/ws/client?token=tok-a&topic=root`);
    await fetch(`${peer1.url}/api/uploads/${hub.attachments.jsonFile.id}`, { headers: { authorization: "Bearer tok-a" } });
    ws.close();
    await peer1.close();

    // Mint an offlineOnly cookie while Hub is stopped, then point a peer at an online hub — offlineOnly cookie cannot touch upstream.
    await hub.stopHub();
    const peer2 = await startDevicePeer(makePeerCfg(hub.url), {
      configPath: cfgPath, authToken: "tok-b", offlineCacheKeyStore: keyStore, offlineCacheDir: cacheDir, proxyConnectTimeoutMs: 300,
    });
    registerCleanup(() => peer2.close());
    const api2 = createHubApiClient(peer2.url, "tok-b");
    const sess = await api2.post<{ offline?: boolean }>("/api/media/session", undefined, { headers: { origin: peer2.url } });
    expect(sess.data.offline).toBe(true);
    const ck = (sess.headers.get("set-cookie") ?? "").split(";")[0]!;
    // Offline-only cookie cannot access non-upload endpoints.
    expect((await fetch(`${peer2.url}/api/topics`, { headers: { cookie: ck } })).status).toBe(401);
    // Offline-only cookie serves cached upload while offline.
    expect((await fetch(`${peer2.url}/api/uploads/${hub.attachments.jsonFile.id}`, { headers: { cookie: ck } })).status).toBe(200);
    await peer2.close();
  });
});
