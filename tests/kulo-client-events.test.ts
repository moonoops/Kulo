import http from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UserEntry, type ConversationId } from "@earendil-works/pi-durable";
import { pinnedFetch } from "@kulo/env";
import type { HubToClientMessage, TicketRecord } from "@kulo/protocol";
import { ClientEventStream } from "../packages/hub/src/http/client-event-stream.js";
import type { PublishClientSnapshot } from "../packages/hub/src/http/client-snapshot.js";
import { ProjectError } from "../packages/hub/src/projects.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.useRealTimers(); }
});

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

function parseEvent(raw: string) {
  const match = /^id: (\d+)\nevent: ([\w.]+)\ndata: (.+)$/su.exec(raw);
  if (!match) throw new Error("Invalid SSE event");
  const message = JSON.parse(match[3]!) as HubToClientMessage;
  expect(match[2]).toBe(message.type);
  const id = Number(match[1]);
  expect(Number.isSafeInteger(id)).toBe(true);
  return { id, message };
}

function readStream(response: Response, cancel: () => void) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream\b/u);
  expect(response.headers.get("cache-control")).toContain("no-store");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const block = async (): Promise<string | undefined> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const result = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return result;
      }
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += chunk.value;
    }
  };
  const event = async () => {
    let raw = await block();
    while (raw?.startsWith(":")) raw = await block();
    if (!raw) throw new Error("Event stream ended");
    return parseEvent(raw);
  };
  const until = async <T extends HubToClientMessage["type"]>(type: T, matches?: (msg: Extract<HubToClientMessage, { type: T }>) => boolean) => {
    for (;;) {
      const result = await event();
      if (result.message.type !== type) continue;
      const message = result.message as Extract<HubToClientMessage, { type: T }>;
      if (!matches || matches(message)) return { id: result.id, message };
    }
  };
  cleanup.push(cancel);
  return { block, event, until, close: cancel };
}

const live = { busy: false, queuedCount: 0, activeTools: [] };
const slots = { used: 0, max: 1, queuedCount: 0 };
const voice = {
  revision: 2, asr: { enabled: false, status: "unprepared" },
  tts: { enabled: false, voice: "", modelId: "", hasCredential: false, speed: "normal" },
  call: { enabled: false, voice: "", modelId: "", hasCredential: false, status: "unverified" },
} as const;

function journal() {
  let privacy = 0;
  const conversations = new Map([["root", 1], ["alpha", 2], ["beta", 3]]);
  const view = (topicId: string) => {
    const conversationId = conversations.get(topicId);
    if (!conversationId) throw new ProjectError(404, "topic_not_found", "Unknown test topic");
    return { topicId, conversationId, live, messages: [] };
  };
  const snapshot = vi.fn<PublishClientSnapshot>(async (topicId, principalId, version, emit, options) => {
    if (options?.isCurrent?.() === false) return;
    const target = view(conversations.has(topicId) ? topicId : "root");
    emit({ type: "hub.snapshot", activeTopicId: target.topicId, activeConversationId: target.conversationId,
      deliveryIdentity: { hubId: "test", principalId }, selectionVersion: version,
      topics: [], messages: [], tickets: [], envs: [], slots, live, topicReadAt: { [principalId]: 1 } });
  });
  const stream = new ClientEventStream(snapshot, {
    publishCurrentTopicView: async (topic, publish) => { publish(view(topic)); },
  }, () => privacy);
  const emit = (msg: HubToClientMessage) => stream.broadcast(msg, JSON.stringify(msg));
  const notify = (id: string) => emit({ type: "hub.notification", event: { id, kind: "reply_completed", topicId: "alpha", createdAt: 1 } });
  return { stream, snapshot, emit, notify, conversations, markPrivate: () => { privacy++; } };
}

async function journalServer() {
  let active = 0;
  const fixture = journal();
  const { stream } = fixture;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const principalId = String(req.headers["x-test-principal"]);
    void stream.open(req, res, url, principalId, () => { active++; return () => { active--; }; })
      .catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    stream.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const open = async (query = "", principal = "watch", since?: number) => {
    const controller = new AbortController();
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events${query}`;
    const response = await fetch(url, { headers: { "x-test-principal": principal, ...(since && { "last-event-id": String(since) }) },
      signal: controller.signal });
    return readStream(response, () => controller.abort());
  };
  return { ...fixture, open, registered: () => active };
}

describe("client SSE journal", () => {
  it("queues a push config update behind the initial snapshot and replays it unchanged after reconnect", async () => {
    const f = journal();
    cleanup.push(() => f.stream.close());
    const capture = async (cursor?: number) => {
      const req = new http.IncomingMessage(new Socket());
      if (cursor !== undefined) req.headers["last-event-id"] = String(cursor);
      const res = new http.ServerResponse(req);
      const frames: string[] = [];
      vi.spyOn(res, "write").mockImplementation(chunk => { frames.push(String(chunk)); return true; });
      await f.stream.open(req, res, new URL("http://localhost/api/client/events"), "watch");
      return frames.map(frame => parseEvent(frame.trimEnd()));
    };
    const change = { type: "hub.push_config_updated", updatedAt: 10, pushRelayEnabled: true, directReady: false } as const;
    const publishSnapshot = f.snapshot.getMockImplementation()!;
    f.snapshot.mockImplementationOnce(async (...args) => {
      f.emit(change);
      return publishSnapshot(...args);
    });
    const initial = await capture();
    expect(initial.map(frame => frame.message)).toEqual([expect.objectContaining({ type: "hub.snapshot" }), change]);
    expect(initial[1]!.id).toBeGreaterThan(initial[0]!.id);
    f.stream.disconnect();
    const offline = { type: "hub.push_config_updated", updatedAt: 11, pushRelayEnabled: false } as const;
    f.emit(offline);
    const resumed = await capture(initial[0]!.id);
    expect(resumed).toEqual([initial[1], { id: expect.any(Number), message: offline }]);
    expect(resumed[1]!.id).toBeGreaterThan(resumed[0]!.id);
    expect(f.snapshot).toHaveBeenCalledTimes(1);
  });

  it("replays offline events with stable increasing IDs and binds progress to the authenticated principal, topic and ticket format", async () => {
    const f = await journalServer();
    const query = "?topic=alpha&ticketDeltas=1";
    const first = await f.open(query);
    const anchor = (await first.until("hub.snapshot")).id;
    first.close();
    await vi.waitFor(() => expect(f.registered()).toBe(0));
    f.emit({ type: "hub.messages", topicId: "beta", messages: [{ id: 3, role: "user", text: "other conversation" }] });
    f.emit({ type: "hub.messages", topicId: "alpha", messages: [{ id: 1, role: "user", text: "selected conversation" }] });
    f.emit({ type: "hub.live", topicId: "alpha", live: { ...live, busy: true } });
    f.emit({ type: "hub.voice", snapshot: voice });
    f.stream.publishReadCursors("unrelated", { privateTopic: 8 });
    f.stream.publishReadCursors("watch", { alpha: 9 });
    f.notify("offline");
    // The header wins over a stale query cursor. No new snapshot read is needed.
    const resumed = await f.open(query + "&lastEventId=4", "watch", anchor);
    const frames = [];
    for (let n = 0; n < 5; n++) frames.push(await resumed.event());
    expect(frames.map(item => item.message.type)).toEqual(["hub.messages", "hub.live", "hub.voice", "hub.read_cursors", "hub.notification"]);
    expect(frames[3]!.message).toEqual({ type: "hub.read_cursors", topicReadAt: { alpha: 9 } });
    expect([anchor, ...frames.map(event => event.id)].every((id, i, all) => i === 0 || id > all[i - 1]!)).toBe(true);
    expect(f.snapshot).toHaveBeenCalledTimes(1);
    const duplicate = await f.open(query + "&Last-Event-ID=" + frames[2]!.id);
    expect(await duplicate.event()).toEqual(frames[3]);
    const peer = await f.open(query, "peer", frames[3]!.id);
    expect((await peer.event()).message).toMatchObject({ type: "hub.snapshot", deliveryIdentity: { principalId: "peer" }, topicReadAt: { peer: 1 } });
    const differentTopic = await f.open("?topic=beta&ticketDeltas=1&lastEventId=" + anchor);
    expect((await differentTopic.event()).message).toMatchObject({ type: "hub.snapshot", activeTopicId: "beta" });
    const legacy = await f.open("?topic=alpha&lastEventId=" + anchor);
    expect((await legacy.event()).message.type).toBe("hub.snapshot");
    f.stream.broadcastTickets(incremental => JSON.stringify(incremental
      ? { type: "hub.ticket_delta", previousRevision: 1, ticketRevision: 2, upsert: [], removed: [], slots }
      : { type: "hub.tickets", tickets: [], slots }));
    expect((await legacy.event()).message.type).toBe("hub.tickets");
    expect((await resumed.event()).message.type).toBe("hub.ticket_delta");
  });

  it("resets expired, newly private, replaced-conversation and deleted-topic cursors with a fresh snapshot", async () => {
    const f = await journalServer();
    const q = "?topic=alpha";
    const first = await f.open(q);
    const anchor = (await first.event()).id;
    first.close();
    await vi.waitFor(() => expect(f.registered()).toBe(0));
    for (let n = 0; n < 140; n++) f.notify(String(n));
    const late = await f.open(q, "watch", anchor);
    const reset = await late.event();
    expect(reset.message.type).toBe("hub.snapshot");
    expect(reset.id).toBeGreaterThan(anchor);
    f.notify("text about to be marked private");
    f.markPrivate();
    const afterPrivacy = await f.open(q, "watch", reset.id);
    const fresh = await afterPrivacy.event();
    expect(fresh.message.type).toBe("hub.snapshot");
    f.conversations.set("alpha", 7);
    const replacement = await f.open(q, "watch", fresh.id);
    const changed = await replacement.event();
    expect(changed.message).toMatchObject({ type: "hub.snapshot", activeConversationId: 7 });
    f.conversations.delete("alpha");
    const removed = await f.open(q, "watch", changed.id);
    expect((await removed.event()).message).toMatchObject({ type: "hub.snapshot", activeTopicId: "root" });
  });

  it("delivers notifications arriving during snapshot assembly, sends 20s comments, and releases live and initializing clients on revocation or close", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await journalServer();
    const entered = gate(), release = gate();
    const initial = f.snapshot.getMockImplementation()!;
    f.snapshot.mockImplementationOnce(async (...args) => { entered.open(); await release.promise; return initial(...args); });
    const opening = f.open("?topic=alpha");
    await entered.promise;
    f.notify("during-snapshot");
    release.open();
    const ready = await opening;
    const first = await ready.event(), second = await ready.event();
    expect(first.message.type).toBe("hub.snapshot");
    expect(second.message).toMatchObject({ type: "hub.notification", event: { id: "during-snapshot" } });
    expect(second.id).toBeGreaterThan(first.id);
    vi.advanceTimersByTime(20_000);
    expect(await ready.block()).toBe(": keepalive");
    const peer = await f.open("?topic=alpha", "phone");
    await peer.event();
    f.stream.revoke(principal => principal === "watch");
    expect(await ready.block()).toBeUndefined();
    expect(f.registered()).toBe(1);
    f.stream.publishReadCursors("watch", { alpha: 77 });
    f.emit({ type: "hub.topics", topics: [] });
    expect((await peer.event()).message.type).toBe("hub.topics");
    const resolving = gate(), finish = gate();
    f.snapshot.mockImplementationOnce(async (...args) => { resolving.open(); await finish.promise; return initial(...args); });
    const pending = f.open().then(() => "opened", () => "closed");
    await resolving.promise;
    expect(f.registered()).toBe(2);
    f.stream.close();
    finish.open();
    expect(await pending).toBe("closed");
    expect(await peer.block()).toBeUndefined();
    expect(f.registered()).toBe(0);
  });
});

describe.skipIf(!hasWatchTestConnector)("Watch TLS event stream", () => {
  it("carries the real Hub topic, board and paired read events through the connector and resumes while both listeners are gone", async () => {
    const f = await openWatchTestHub();
    cleanup.push(f.close);
    const topic = await f.hub.createTopic("Watch event transport");
    const open = async (deltas: boolean, cursor?: number) => {
      const controller = new AbortController();
      const url = new URL("/api/client/events", f.origin);
      url.searchParams.set("topic", topic.id);
      if (deltas) url.searchParams.set("ticketDeltas", "1");
      const response = await pinnedFetch(url, { headers: { authorization: "Bearer " + f.watch.clientToken,
        ...(cursor && { "Last-Event-ID": String(cursor) }) }, signal: controller.signal },
      { expectedSpkiSHA256: f.watch.spkiSHA256 });
      return readStream(response, () => controller.abort());
    };
    const modern = await open(true), legacy = await open(false);
    const snap = (await modern.until("hub.snapshot")).message;
    expect(snap).toMatchObject({ activeTopicId: topic.id, activeConversationId: topic.conversationId,
      deliveryIdentity: { hubId: f.watch.hubId, principalId: f.watch.deviceId }, topicReadAt: {} });
    await legacy.until("hub.snapshot");
    await f.hub.harness.commit(tx => tx.appendEntry(UserEntry, topic.conversationId as ConversationId, {
      model: [{ role: "user", content: "selected SSE message", timestamp: Date.now() }],
    }), BACKGROUND_CONTEXT);
    await modern.until("hub.messages", msg => msg.topicId === topic.id && msg.messages.some(item => item.text === "selected SSE message"));
    const ticket: TicketRecord = { id: "sse-ticket", title: "SSE ticket", commandId: "sse-test", role: "coder", goal: "test", scope: "test",
      status: "closed", envId: "local", workspaceDir: "", workerConversationId: 5, runEpoch: 1, createdAt: 1, updatedAt: 1 };
    await f.hub.harness.commit(async tx => { (await tx.doc(KuloStateDoc)).tickets[ticket.id] = ticket; }, BACKGROUND_CONTEXT);
    const delta = await modern.until("hub.ticket_delta", msg => msg.upsert.some(t => t.id === ticket.id));
    const full = await legacy.until("hub.tickets", msg => msg.tickets.some(t => t.id === ticket.id));
    expect(delta.message.previousRevision).toBe(snap.ticketRevision);
    expect(delta.message.upsert).toEqual(full.message.tickets);
    modern.close();
    legacy.close();
    const readAt = Date.now();
    const report = await f.request("/api/mobile/presence", "POST", { topicReadAt: { [topic.id]: readAt } }, f.phone.clientToken);
    expect(report.status).toBe(200);
    const resumed = await open(true, delta.id);
    const read = await resumed.until("hub.read_cursors", msg => msg.topicReadAt[topic.id] === readAt);
    expect(read.id).toBeGreaterThan(delta.id);
    const fresh = await open(false);
    expect((await fresh.until("hub.snapshot")).message.topicReadAt).toMatchObject({ [topic.id]: readAt });
    const caughtUp = await open(true, read.id);
    const nextRead = readAt + 1;
    expect((await f.request("/api/mobile/presence", "POST", { topicReadAt: { [topic.id]: nextRead } }, f.phone.clientToken)).status).toBe(200);
    expect((await caughtUp.event()).message).toEqual({ type: "hub.read_cursors", topicReadAt: { [topic.id]: nextRead } });
    expect((await f.admin("/api/devices/" + f.phone.deviceId, "DELETE")).status).toBe(200);
    expect(await caughtUp.block()).toBeUndefined();
    const standalone = await open(true, delta.id);
    const restored = (await standalone.event()).message;
    expect(restored).toMatchObject({ type: "hub.snapshot", deliveryIdentity: { principalId: f.watch.deviceId } });
    expect(restored).toHaveProperty("topicReadAt", {});
  });
});
