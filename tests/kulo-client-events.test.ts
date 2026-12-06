import { once } from "node:events";
import http from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UserEntry, type ConversationId } from "@earendil-works/pi-durable";
import { createPinnedWebSocket, pinnedFetch } from "@kulo/env";
import type {
  ClientHttpCommand, ClientHttpCommandSuccess, ClientHttpError,
  ClientToHubMessage, HubToClientMessage, TicketRecord,
} from "@kulo/protocol";
import { dispatchClientCommand } from "../packages/hub/src/http/client-commands.js";
import { ClientEventStream } from "../packages/hub/src/http/client-event-stream.js";
import type { PublishClientSnapshot } from "../packages/hub/src/http/client-snapshot.js";
import { ProjectError } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

type WatchFixture = Awaited<ReturnType<typeof openWatchTestHub>>;
type AckOrErr = Extract<HubToClientMessage, { type: "hub.ack" | "hub.error" }>;
const LIVE = { busy: false, queuedCount: 0, activeTools: [] };
const SLOTS = { used: 0, max: 1, queuedCount: 0 };
const VOICE = {
  revision: 2, asr: { enabled: false, status: "unprepared" },
  tts: { enabled: false, voice: "", modelId: "", hasCredential: false, speed: "normal" },
  call: { enabled: false, voice: "", modelId: "", hasCredential: false, status: "unverified" },
} as const;
const CMD = "/api/client/commands";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeGate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => { open = r; });
  return { open, promise };
}

function parseSse(raw: string) {
  const m = /^id: (\d+)\nevent: ([\w.]+)\ndata: (.+)$/su.exec(raw);
  if (!m) throw new Error("Invalid SSE event");
  const message = JSON.parse(m[3]!) as HubToClientMessage;
  expect(m[2]).toBe(message.type);
  const id = Number(m[1]);
  expect(Number.isSafeInteger(id)).toBe(true);
  return { id, message };
}

function readSse(res: Response, cancel: () => void) {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toMatch(/^text\/event-stream\b/u);
  expect(res.headers.get("cache-control")).toContain("no-store");
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const block = async (): Promise<string | undefined> => {
    for (;;) {
      const end = buf.indexOf("\n\n");
      if (end !== -1) {
        const chunk = buf.slice(0, end);
        buf = buf.slice(end + 2);
        return chunk;
      }
      const next = await reader.read();
      if (next.done) return;
      buf += next.value;
    }
  };
  const event = async () => {
    let raw = await block();
    while (raw?.startsWith(":")) raw = await block();
    if (!raw) throw new Error("Event stream ended");
    return parseSse(raw);
  };
  const until = async <T extends HubToClientMessage["type"]>(
    type: T, matches?: (msg: Extract<HubToClientMessage, { type: T }>) => boolean,
  ) => {
    for (;;) {
      const item = await event();
      if (item.message.type !== type) continue;
      const msg = item.message as Extract<HubToClientMessage, { type: T }>;
      if (!matches || matches(msg)) return { id: item.id, message: msg };
    }
  };
  registerCleanup(cancel);
  return { block, event, until, close: cancel };
}

function makeJournal() {
  let privacy = 0;
  const conversations = new Map([["root", 1], ["alpha", 2], ["beta", 3]]);
  const view = (topicId: string) => {
    const cid = conversations.get(topicId);
    if (!cid) throw new ProjectError(404, "topic_not_found", "Unknown test topic");
    return { topicId, conversationId: cid, live: LIVE, messages: [] };
  };
  const snapshot = vi.fn<PublishClientSnapshot>(async (topicId, principalId, version, emit, opts) => {
    if (opts?.isCurrent?.() === false) return;
    const t = view(conversations.has(topicId) ? topicId : "root");
    emit({
      type: "hub.snapshot", activeTopicId: t.topicId, activeConversationId: t.conversationId,
      deliveryIdentity: { hubId: "test", principalId }, selectionVersion: version,
      topics: [], messages: [], tickets: [], envs: [], slots: SLOTS, live: LIVE, topicReadAt: { [principalId]: 1 },
    });
  });
  const stream = new ClientEventStream(
    snapshot,
    { publishCurrentTopicView: async (topic, pub) => { pub(view(topic)); } },
    () => privacy,
  );
  registerCleanup(() => stream.close());
  const emit = (msg: HubToClientMessage) => stream.broadcast(msg, JSON.stringify(msg));
  const notify = (id: string) =>
    emit({ type: "hub.notification", event: { id, kind: "reply_completed", topicId: "alpha", createdAt: 1 } });
  const markPrivate = () => { privacy++; };
  return { stream, snapshot, emit, notify, conversations, markPrivate };
}

async function openJournalServer() {
  let active = 0;
  const f = makeJournal();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const principal = String(req.headers["x-test-principal"]);
    void f.stream.open(req, res, url, principal, () => {
      active++;
      return () => { active--; };
    }).catch(() => {
      res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  registerCleanup(async () => {
    f.stream.close();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const open = async (query = "", principal = "watch", since?: number) => {
    const ac = new AbortController();
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events${query}`;
    const res = await fetch(url, {
      headers: { "x-test-principal": principal, ...(since && { "last-event-id": String(since) }) },
      signal: ac.signal,
    });
    return readSse(res, () => ac.abort());
  };
  return { ...f, open, registered: () => active };
}

async function openWatch(enableLocalEnv = false) {
  const f = await openWatchTestHub({ enableLocalEnv });
  registerCleanup(f.close);
  return f;
}

async function submitCmd(f: WatchFixture, msg: ClientHttpCommand): Promise<ClientHttpCommandSuccess> {
  const res = await f.request(CMD, "POST", msg);
  expect(res.status, JSON.parse(res.data).code).toBe(200);
  return JSON.parse(res.data) as ClientHttpCommandSuccess;
}

async function rejectCmd(f: WatchFixture, msg: unknown, status: number, token?: string): Promise<ClientHttpError> {
  const res = await f.request(CMD, "POST", msg, token);
  expect(res.status).toBe(status);
  const parsed = JSON.parse(res.data) as ClientHttpError;
  expect(parsed.error).toEqual(parsed.message);
  expect(parsed.code).toBeTypeOf("string");
  return parsed;
}

async function openWatchWs(f: WatchFixture) {
  const url = new URL("/ws/client", f.origin);
  url.protocol = "wss:";
  const ws = createPinnedWebSocket(url, {
    expectedSpkiSHA256: f.watch.spkiSHA256,
    headers: { authorization: `Bearer ${f.watch.clientToken}` },
  });
  const frames: HubToClientMessage[] = [];
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
  await once(ws, "open");
  registerCleanup(async () => {
    if (ws.readyState === ws.CLOSED) return;
    const closed = once(ws, "close");
    ws.close();
    await closed;
  });
  await vi.waitFor(() => expect(frames.some((fr) => fr.type === "hub.snapshot")).toBe(true), { timeout: 5_000 });
  return async (msg: ClientToHubMessage) => {
    const offset = frames.length;
    ws.send(JSON.stringify(msg));
    const id = "commandId" in msg ? msg.commandId : "requestId" in msg ? msg.requestId : undefined;
    return vi.waitUntil(
      () => frames.slice(offset).find((fr): fr is AckOrErr =>
        (fr.type === "hub.ack" || fr.type === "hub.error") && (fr.requestId === id || fr.commandId === id)),
      { timeout: 4_000, interval: 10 },
    );
  };
}

describe("client SSE journal & command authorization", () => {
  it("queues updates behind snapshot, replays offline events, binds scope, and resets stale cursors", async () => {
    // In-process reconnect replay
    const j = makeJournal();
    const capture = async (cursor?: number) => {
      const req = new http.IncomingMessage(new Socket());
      if (cursor !== undefined) req.headers["last-event-id"] = String(cursor);
      const res = new http.ServerResponse(req);
      const frames: string[] = [];
      vi.spyOn(res, "write").mockImplementation((c) => {
        frames.push(String(c));
        return true;
      });
      await j.stream.open(req, res, new URL("http://localhost/api/client/events"), "watch");
      return frames.map((fr) => parseSse(fr.trimEnd()));
    };
    const change = { type: "hub.push_config_updated", updatedAt: 10, pushRelayEnabled: true, directReady: false } as const;
    const baseJ = j.snapshot.getMockImplementation()!;
    j.snapshot.mockImplementationOnce(async (...args) => {
      j.emit(change);
      return baseJ(...args);
    });
    const init = await capture();
    expect(init.map((fr) => fr.message)).toEqual([expect.objectContaining({ type: "hub.snapshot" }), change]);
    expect(init[1]!.id).toBeGreaterThan(init[0]!.id);
    j.stream.disconnect();
    const offline = { type: "hub.push_config_updated", updatedAt: 11, pushRelayEnabled: false } as const;
    j.emit(offline);
    const resumedJ = await capture(init[0]!.id);
    expect(resumedJ).toEqual([init[1], { id: expect.any(Number), message: offline }]);
    expect(resumedJ[1]!.id).toBeGreaterThan(resumedJ[0]!.id);
    expect(j.snapshot).toHaveBeenCalledTimes(1);

    // HTTP SSE replay, scope binding, and cursor resets
    const f = await openJournalServer();
    const query = "?topic=alpha&ticketDeltas=1";
    const first = await f.open(query);
    const anchor = (await first.until("hub.snapshot")).id;
    first.close();
    await vi.waitFor(() => expect(f.registered()).toBe(0));

    f.emit({ type: "hub.messages", topicId: "beta", messages: [{ id: 3, role: "user", text: "other" }] });
    f.emit({ type: "hub.messages", topicId: "alpha", messages: [{ id: 1, role: "user", text: "selected" }] });
    f.emit({ type: "hub.live", topicId: "alpha", live: { ...LIVE, busy: true } });
    f.emit({ type: "hub.voice", snapshot: VOICE });
    f.stream.publishReadCursors("unrelated", { privateTopic: 8 });
    f.stream.publishReadCursors("watch", { alpha: 9 });
    f.notify("offline");

    const resumed = await f.open(`${query}&lastEventId=4`, "watch", anchor);
    const frames = [];
    for (let n = 0; n < 5; n++) frames.push(await resumed.event());
    expect(frames.map((item) => item.message.type)).toEqual(["hub.messages", "hub.live", "hub.voice", "hub.read_cursors", "hub.notification"]);
    expect(frames[3]!.message).toEqual({ type: "hub.read_cursors", topicReadAt: { alpha: 9 } });
    expect([anchor, ...frames.map((e) => e.id)].every((id, i, all) => i === 0 || id > all[i - 1]!)).toBe(true);
    expect(f.snapshot).toHaveBeenCalledTimes(1);
    expect(await (await f.open(`${query}&Last-Event-ID=${frames[2]!.id}`)).event()).toEqual(frames[3]);

    expect((await (await f.open(query, "peer", frames[3]!.id)).event()).message).toMatchObject({
      type: "hub.snapshot", deliveryIdentity: { principalId: "peer" }, topicReadAt: { peer: 1 },
    });
    expect((await (await f.open(`?topic=beta&ticketDeltas=1&lastEventId=${anchor}`)).event()).message).toMatchObject({
      type: "hub.snapshot", activeTopicId: "beta",
    });
    const legacy = await f.open(`?topic=alpha&lastEventId=${anchor}`);
    expect((await legacy.event()).message.type).toBe("hub.snapshot");
    f.stream.broadcastTickets((inc) => JSON.stringify(inc
      ? { type: "hub.ticket_delta", previousRevision: 1, ticketRevision: 2, upsert: [], removed: [], slots: SLOTS }
      : { type: "hub.tickets", tickets: [], slots: SLOTS }));
    expect((await legacy.event()).message.type).toBe("hub.tickets");
    expect((await resumed.event()).message.type).toBe("hub.ticket_delta");

    const q = "?topic=alpha";
    const base = await f.open(q);
    const baseId = (await base.event()).id;
    base.close();
    for (let n = 0; n < 140; n++) f.notify(String(n));
    const reset = await (await f.open(q, "watch", baseId)).event();
    expect(reset.message.type).toBe("hub.snapshot");
    expect(reset.id).toBeGreaterThan(baseId);
    f.notify("about to be private");
    f.markPrivate();
    const fresh = await (await f.open(q, "watch", reset.id)).event();
    expect(fresh.message.type).toBe("hub.snapshot");
    f.conversations.set("alpha", 7);
    const changed = await (await f.open(q, "watch", fresh.id)).event();
    expect(changed.message).toMatchObject({ type: "hub.snapshot", activeConversationId: 7 });
    f.conversations.delete("alpha");
    expect((await (await f.open(q, "watch", changed.id)).event()).message).toMatchObject({
      type: "hub.snapshot", activeTopicId: "root",
    });
  });

  it("delivers in-flight notifications, sends 20s keepalives, releases on revoke/close, and guards revoked commands", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await openJournalServer();
    const entered = makeGate();
    const release = makeGate();
    const baseSnap = f.snapshot.getMockImplementation()!;
    f.snapshot.mockImplementationOnce(async (...args) => {
      entered.open();
      await release.promise;
      return baseSnap(...args);
    });
    const opening = f.open("?topic=alpha");
    await entered.promise;
    f.notify("during-snapshot");
    release.open();
    const ready = await opening;
    const first = await ready.event();
    const second = await ready.event();
    expect(first.message.type).toBe("hub.snapshot");
    expect(second.message).toMatchObject({ type: "hub.notification", event: { id: "during-snapshot" } });
    expect(second.id).toBeGreaterThan(first.id);
    vi.advanceTimersByTime(20_000);
    expect(await ready.block()).toBe(": keepalive");

    const peer = await f.open("?topic=alpha", "phone");
    await peer.event();
    f.stream.revoke((p) => p === "watch");
    expect(await ready.block()).toBeUndefined();
    expect(f.registered()).toBe(1);
    f.stream.publishReadCursors("watch", { alpha: 77 });
    f.emit({ type: "hub.topics", topics: [] });
    expect((await peer.event()).message.type).toBe("hub.topics");

    const resolving = makeGate();
    const finish = makeGate();
    f.snapshot.mockImplementationOnce(async (...args) => {
      resolving.open();
      await finish.promise;
      return baseSnap(...args);
    });
    const pending = f.open().then(() => "opened", () => "closed");
    await resolving.promise;
    expect(f.registered()).toBe(2);
    f.stream.close();
    finish.open();
    expect(await pending).toBe("closed");
    expect(await peer.block()).toBeUndefined();
    expect(f.registered()).toBe(0);

    // Delayed command auth recheck
    const hub = { isHandoverBarrierActive: false, hasSubmittedRequest: vi.fn(), deliverClientMessage: vi.fn() };
    const devices = { isLocalPrincipal: () => false, isActivePairedPrincipal: () => false, chatMessageSource: vi.fn() };
    const session = { principalId: "revoked", sourceDeviceKnown: true, selectedTopic: "root", selectTopic: vi.fn(), syncState: vi.fn(), onPresence: vi.fn() };
    for (const msg of [{ type: "state.sync" }, { type: "chat.send", content: "stale" }] as const) {
      await expect(dispatchClientCommand(hub, devices, session, msg)).rejects.toMatchObject({ status: 403 });
    }
    expect(session.syncState).not.toHaveBeenCalled();
    expect(hub.deliverClientMessage).not.toHaveBeenCalled();
  });
});

describe.skipIf(!hasWatchTestConnector)("Watch TLS event stream and HTTPS client commands", () => {
  it("streams topic/ticket/read events, resumes offline, and enforces HTTPS command limits & handover", async () => {
    const f = await openWatch();
    const topic = await f.hub.createTopic("Watch event transport");
    const openSse = async (deltas: boolean, cursor?: number) => {
      const ac = new AbortController();
      const url = new URL("/api/client/events", f.origin);
      url.searchParams.set("topic", topic.id);
      if (deltas) url.searchParams.set("ticketDeltas", "1");
      const res = await pinnedFetch(url, {
        headers: { authorization: `Bearer ${f.watch.clientToken}`, ...(cursor && { "Last-Event-ID": String(cursor) }) },
        signal: ac.signal,
      }, { expectedSpkiSHA256: f.watch.spkiSHA256 });
      return readSse(res, () => ac.abort());
    };
    const modern = await openSse(true);
    const legacy = await openSse(false);
    const snap = (await modern.until("hub.snapshot")).message;
    expect(snap).toMatchObject({
      activeTopicId: topic.id, activeConversationId: topic.conversationId,
      deliveryIdentity: { hubId: f.watch.hubId, principalId: f.watch.deviceId }, topicReadAt: {},
    });
    await legacy.until("hub.snapshot");
    await f.hub.harness.commit((tx) => tx.appendEntry(UserEntry, topic.conversationId as ConversationId, {
      model: [{ role: "user", content: "selected SSE message", timestamp: Date.now() }],
    }), BACKGROUND_CONTEXT);
    await modern.until("hub.messages", (m) => m.topicId === topic.id && m.messages.some((i) => i.text === "selected SSE message"));

    const ticket: TicketRecord = {
      id: "sse-ticket", title: "SSE ticket", commandId: "sse-test", role: "coder", goal: "test", scope: "test",
      status: "closed", envId: "local", workspaceDir: "", workerConversationId: 5, runEpoch: 1, createdAt: 1, updatedAt: 1,
    };
    await f.hub.harness.commit(async (tx) => { (await tx.doc(KuloStateDoc)).tickets[ticket.id] = ticket; }, BACKGROUND_CONTEXT);
    const delta = await modern.until("hub.ticket_delta", (m) => m.upsert.some((t) => t.id === ticket.id));
    const full = await legacy.until("hub.tickets", (m) => m.tickets.some((t) => t.id === ticket.id));
    expect(delta.message.previousRevision).toBe(snap.ticketRevision);
    expect(delta.message.upsert).toEqual(full.message.tickets);
    modern.close();
    legacy.close();

    const readAt = Date.now();
    expect((await f.request("/api/mobile/presence", "POST", { topicReadAt: { [topic.id]: readAt } }, f.phone.clientToken)).status).toBe(200);
    const read = await (await openSse(true, delta.id)).until("hub.read_cursors", (m) => m.topicReadAt[topic.id] === readAt);
    expect(read.id).toBeGreaterThan(delta.id);
    expect((await (await openSse(false)).until("hub.snapshot")).message.topicReadAt).toMatchObject({ [topic.id]: readAt });

    const caughtUp = await openSse(true, read.id);
    expect((await f.request("/api/mobile/presence", "POST", { topicReadAt: { [topic.id]: readAt + 1 } }, f.phone.clientToken)).status).toBe(200);
    expect((await caughtUp.event()).message).toEqual({ type: "hub.read_cursors", topicReadAt: { [topic.id]: readAt + 1 } });

    // HTTPS commands: state.sync, topic.select, size bounds, validation, handover
    const probe = await submitCmd(f, { type: "state.sync", requestId: "capability" });
    expect(probe.ack).toEqual({ type: "hub.ack", action: "state.sync", requestId: "capability", topicId: "root" });
    expect(probe.snapshot).toMatchObject({ type: "hub.snapshot", activeTopicId: "root", deliveryIdentity: { hubId: f.watch.hubId, principalId: f.watch.deviceId } });
    expect(probe.events).toEqual([probe.snapshot, probe.ack]);
    const sel = await submitCmd(f, { type: "topic.select", topicId: topic.id, selectionVersion: 4, requestId: "choose" });
    expect(sel.snapshot).toMatchObject({ activeTopicId: topic.id, activeConversationId: topic.conversationId, selectionVersion: 4 });
    expect(sel.events).toEqual([sel.snapshot, sel.ack]);
    expect((await submitCmd(f, { type: "state.sync" })).snapshot?.activeTopicId).toBe("root");
    expect(await rejectCmd(f, { type: "topic.select", topicId: "missing", requestId: "bad-topic" }, 404))
      .toMatchObject({ code: "topic_not_found", topicId: "missing", requestId: "bad-topic", retryable: false });
    expect(await rejectCmd(f, { type: "topic.select", topicId: topic.id, selectionVersion: -1 }, 400)).toMatchObject({ code: "invalid_topic_selection" });

    const fullSnap = f.hub.getFullClientSnapshot.bind(f.hub);
    const spy = vi.spyOn(f.hub, "getFullClientSnapshot");
    const mockSized = (bytes: number) => spy.mockImplementationOnce(async (...args) => {
      const s = await fullSnap(...args);
      return { ...s, topics: [{ ...s.topics[0]!, title: "x".repeat(bytes) }] };
    });
    const midBytes = 4400 * 1024;
    mockSized(midBytes);
    const midRes = await f.request(CMD, "POST", { type: "state.sync", requestId: "large" });
    expect(midRes.status).toBe(200);
    expect(Buffer.byteLength(midRes.data)).toBeLessThan(8 * 1024 * 1024);
    const midBody = JSON.parse(midRes.data) as ClientHttpCommandSuccess;
    expect(Object.hasOwn(midBody, "snapshot")).toBe(false);
    expect(midBody.events[0]?.type === "hub.snapshot" && midBody.events[0].topics[0]?.title.length).toBe(midBytes);
    expect(midBody.events[1]).toEqual(midBody.ack);
    mockSized(8 * 1024 * 1024);
    const over = await submitCmd(f, { type: "state.sync", requestId: "oversized" });
    expect(over).toEqual({ ok: true, ack: over.ack, events: [over.ack] });

    const pres = { type: "client.presence", state: "foreground", activeTopicId: "root", seq: 1, requestId: "presence" } as const;
    expect((await submitCmd(f, pres)).ack).toMatchObject({ action: pres.type, requestId: "presence" });
    for (const [payload, match] of [
      [{ ...pres, state: "other" }, { code: "invalid_presence", retryable: false }],
      [{ type: "chat.send", content: "bad target", targetDeviceId: 9 }, { code: "invalid_device_target" }],
      [{ type: "settings.assistant.send", content: "hi", requestId: "ws-only" }, { code: "unsupported_action", action: "settings.assistant.send", requestId: "ws-only" }],
      [[], { code: "invalid_message" }],
    ] as const) {
      expect(await rejectCmd(f, payload, 400)).toMatchObject(match);
    }

    f.hub.beginHandoverBarrier();
    try {
      expect((await submitCmd(f, { type: "state.sync", requestId: "still-readable" })).ack).toMatchObject({ requestId: "still-readable" });
      expect((await submitCmd(f, { type: "chat.abort", requestId: "still-stoppable" })).ack).toMatchObject({ requestId: "still-stoppable" });
      expect(await rejectCmd(f, { type: "chat.send", content: "pending", requestId: "retry-after-handover" }, 503))
        .toMatchObject({ code: "cluster_handover_in_progress", retryable: true });
    } finally {
      f.hub.releaseHandoverBarrier();
    }

    // Removing phone disconnects stream & clears companion cursors
    expect((await f.admin(`/api/devices/${f.phone.deviceId}`, "DELETE")).status).toBe(200);
    expect(await caughtUp.block()).toBeUndefined();
    const restored = (await (await openSse(true, delta.id)).event()).message;
    expect(restored).toMatchObject({ type: "hub.snapshot", deliveryIdentity: { principalId: f.watch.deviceId } });
    expect(restored).toHaveProperty("topicReadAt", {});
  });

  it("shares chat and ticket idempotency, conflict checks, and aborts across WSS and HTTPS", async () => {
    const f = await openWatch(true);
    const sendWs = await openWatchWs(f);
    const convId = Number(f.hub.rootConversation.id);
    const chat = { type: "chat.send", content: "Watch message", topicId: "root", requestId: "watch-chat", expectedConversationId: convId } as const;
    const first = await submitCmd(f, chat);
    expect(first.ack).toMatchObject({
      type: "hub.ack", action: "chat.send", requestId: chat.requestId, conversationId: convId,
      submissionId: expect.any(Number), delivery: expect.stringMatching(/^(accepted|queued)$/),
    });
    expect(first.events).toEqual([first.ack]);
    expect(await sendWs(chat)).toEqual({ ...first.ack, deduplicated: true });
    expect((await submitCmd(f, chat)).ack).toEqual({ ...first.ack, deduplicated: true });
    const conflict = await rejectCmd(f, { ...chat, content: "changed" }, 409);
    const { error: _m, ...wsConflict } = conflict;
    expect(await sendWs({ ...chat, content: "changed" })).toEqual(wsConflict);
    expect(conflict).toMatchObject({ action: "chat.send", requestId: chat.requestId, code: "request_intent_conflict", retryable: false });
    expect(await rejectCmd(f, chat, 409, f.phone.clientToken)).toMatchObject({ code: "request_intent_conflict" });
    expect(await rejectCmd(f, { ...chat, requestId: "stale", expectedConversationId: convId + 90 }, 409))
      .toMatchObject({ code: "root_conversation_rotated", retryable: false });
    const afterChat = await submitCmd(f, { type: "state.sync", requestId: "after-chat" });
    expect(afterChat.snapshot?.messages.filter((r) => r.requestId === chat.requestId && r.role === "user"))
      .toEqual([expect.objectContaining({ text: chat.content, sourceDeviceKind: "watchos" })]);
    const abort = { type: "chat.abort", requestId: "watch-abort", topicId: "root", expectedConversationId: convId } as const;
    expect((await submitCmd(f, abort)).ack).toMatchObject({ action: abort.type, conversationId: convId });
    expect(await sendWs(abort)).toMatchObject({ action: abort.type, deduplicated: true });

    const ticket = await f.hub.dispatchTicket({
      commandId: "watch-dispatch", title: "Watch ticket", goal: "Wait", role: "coder",
      scope: f.hub.config.localEnvRoot ?? f.hub.config.stateDir, executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await vi.waitFor(async () => expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.waiting?.reason).toBe("time"), { timeout: 5_000 });
    const steer = { type: "ticket.steer", ticketId: ticket.id, text: "Updated", commandId: "watch-steer" } as const;
    const steerAck = await sendWs(steer);
    expect(steerAck).toMatchObject({ type: "hub.ack", action: steer.type, ticketId: ticket.id, commandId: steer.commandId });
    const afterSteer = await f.hub.inspectTicketDetail(ticket.id);
    expect((await submitCmd(f, steer)).ack).toEqual({ ...steerAck, deduplicated: true });
    expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.runEpoch).toBe(afterSteer.ticket.runEpoch);
    expect(await rejectCmd(f, { ...steer, text: "changed" }, 409)).toMatchObject({ code: "request_intent_conflict" });
    expect(await sendWs({ type: "ticket.stop", ticketId: ticket.id, commandId: "ws-only-stop" })).toMatchObject({ type: "hub.ack", action: "ticket.stop" });
    const closeCmd = { type: "ticket.close", ticketId: ticket.id, kind: "obsolete", reason: "Done", commandId: "watch-close" } as const;
    const closed = await submitCmd(f, closeCmd);
    expect(closed.ack).toMatchObject({ action: closeCmd.type, commandId: closeCmd.commandId });
    expect(await sendWs(closeCmd)).toEqual({ ...closed.ack, deduplicated: true });
    expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.status).toBe("closed");
  });
});
