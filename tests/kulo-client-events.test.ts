import { once } from "node:events";
import http from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UserEntry, type ConversationId } from "@earendil-works/pi-durable";
import { createPinnedWebSocket, pinnedFetch } from "@kulo/env";
import type {
  ClientHttpCommand as Cmd, ClientHttpCommandSuccess as CmdOk, ClientHttpError as CmdErr,
  ClientToHubMessage as C2H, HubToClientMessage as Msg,
} from "@kulo/protocol";
import { dispatchClientCommand as dispatchCmd } from "../packages/hub/src/http/client-commands.js";
import { ClientEventStream } from "../packages/hub/src/http/client-event-stream.js";
import type { PublishClientSnapshot as PubSnap } from "../packages/hub/src/http/client-event-stream.js";
import { ProjectError } from "../packages/hub/src/projects.js";
import { seedKuloTicket as seedTicket } from "./helpers/hub-harness.js";
import { listenServer as listen, waitWsClosed as waitClosed } from "./helpers/net-ws-harness.js";
import { createGate, registerCleanup as onClean } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

type WatchFx = Awaited<ReturnType<typeof openWatchTestHub>>;
type AckOrErr = Extract<Msg, { type: "hub.ack" | "hub.error" }>;
const [SNAP, ACK, READ, CMD] = ["hub.snapshot", "hub.ack", "hub.read_cursors", "/api/client/commands"] as const;
const LIVE = { busy: false, queuedCount: 0, activeTools: [] };
const SLOTS = { used: 0, max: 1, queuedCount: 0 };
const VOICE = {
  revision: 2, asr: { enabled: false, status: "unprepared" },
  tts: { enabled: false, voice: "", modelId: "", hasCredential: false, speed: "normal" },
  call: { enabled: false, voice: "", modelId: "", hasCredential: false, status: "unverified" },
} as const;
const match = (got: unknown, exp: object) => expect(got).toMatchObject(exp);
const dup = <T extends object>(a: T) => ({ ...a, deduplicated: true });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function parseSse(raw: string) {
  const m = /^id: (\d+)\nevent: ([\w.]+)\ndata: (.+)$/su.exec(raw);
  if (!m) throw new Error("Invalid SSE event");
  const message = JSON.parse(m[3]!) as Msg;
  const id = Number(m[1]);
  expect([m[2], Number.isSafeInteger(id)]).toEqual([message.type, true]);
  return { id, message };
}

function readSse(res: Response, cancel: () => void) {
  expect([
    res.status,
    /^text\/event-stream\b/u.test(res.headers.get("content-type") ?? ""),
    res.headers.get("cache-control")?.includes("no-store"),
  ]).toEqual([200, true, true]);
  const rd = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  const block = async (): Promise<string | undefined> => {
    for (;;) {
      const i = buf.indexOf("\n\n");
      if (i !== -1) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        return chunk;
      }
      const next = await rd.read();
      if (next.done) return;
      buf += next.value;
    }
  };
  const event = async () => {
    let raw = await block();
    while (raw?.startsWith(":")) raw = await block();
    if (!raw) throw new Error("EOF");
    return parseSse(raw);
  };
  const until = async <T extends Msg["type"]>(type: T, fn?: (m: Extract<Msg, { type: T }>) => boolean) => {
    for (;;) {
      const ev = await event();
      if (ev.message.type === type && (!fn || fn(ev.message as Extract<Msg, { type: T }>))) {
        return ev as { id: number; message: Extract<Msg, { type: T }> };
      }
    }
  };
  onClean(cancel);
  return { block, event, until, close: cancel };
}

function makeJournal() {
  let privacy = 0;
  const convs = new Map([["root", 1], ["alpha", 2], ["beta", 3]]);
  const view = (topicId: string) => {
    const cid = convs.get(topicId);
    if (!cid) throw new ProjectError(404, "topic_not_found", "Unknown topic");
    return { topicId, conversationId: cid, live: LIVE, messages: [] };
  };
  const snapshot = vi.fn<PubSnap>(async (topicId, principalId, version, emit, opts) => {
    if (opts?.isCurrent?.() === false) return;
    const t = view(convs.has(topicId) ? topicId : "root");
    emit({
      type: SNAP, activeTopicId: t.topicId, activeConversationId: t.conversationId,
      deliveryIdentity: { hubId: "test", principalId }, selectionVersion: version,
      topics: [], messages: [], tickets: [], envs: [], slots: SLOTS, live: LIVE, topicReadAt: { [principalId]: 1 },
    });
  });
  const stream = new ClientEventStream(snapshot, { publishCurrentTopicView: async (topic, pub) => { pub(view(topic)); } }, () => privacy);
  onClean(() => stream.close());
  const emit = (msg: Msg) => stream.broadcast(msg, JSON.stringify(msg));
  const notify = (id: string) => emit({ type: "hub.notification", event: { id, kind: "reply_completed", topicId: "alpha", createdAt: 1 } });
  return { stream, snapshot, emit, notify, convs, markPrivate: () => { privacy++; } };
}

async function openJournalServer() {
  let active = 0;
  const f = makeJournal();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void f.stream.open(req, res, url, String(req.headers["x-test-principal"]), () => {
      active++;
      return () => { active--; };
    }).catch(() => res.writeHead(500).end());
  });
  const port = await listen(server);
  const open = async (query = "", principal = "watch", since?: number) => {
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/events${query}`, {
      headers: { "x-test-principal": principal, ...(since && { "last-event-id": String(since) }) }, signal: ac.signal,
    });
    return readSse(res, () => ac.abort());
  };
  return { ...f, open, registered: () => active, firstEv: async (q = "", p = "watch", since?: number) => (await open(q, p, since)).event() };
}

async function openWatch(enableLocalEnv = false) {
  const f = await openWatchTestHub({ enableLocalEnv });
  onClean(f.close);
  const sub = async (msg: Cmd) => {
    const res = await f.request(CMD, "POST", msg);
    expect(res.status, JSON.parse(res.data).code).toBe(200);
    return JSON.parse(res.data) as CmdOk;
  };
  const sync = (requestId?: string) => sub({ type: "state.sync", ...(requestId ? { requestId } : {}) });
  const rej = async (msg: unknown, status: number, token?: string) => {
    const res = await f.request(CMD, "POST", msg, token);
    expect(res.status).toBe(status);
    const parsed = JSON.parse(res.data) as CmdErr;
    expect([parsed.error, typeof parsed.code]).toEqual([parsed.message, "string"]);
    return parsed;
  };
  return { ...f, sub, sync, rej };
}

async function openWatchWs(f: WatchFx) {
  const url = new URL("/ws/client", f.origin);
  url.protocol = "wss:";
  const ws = createPinnedWebSocket(url, {
    expectedSpkiSHA256: f.watch.spkiSHA256,
    headers: { authorization: `Bearer ${f.watch.clientToken}` },
  });
  const frames: Msg[] = [];
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
  await once(ws, "open");
  onClean(() => {
    if (ws.readyState !== ws.CLOSED) ws.close();
    return waitClosed(ws);
  });
  await vi.waitFor(() => expect(frames.some((fr) => fr.type === SNAP)).toBe(true), { timeout: 5_000 });
  return async (msg: C2H) => {
    const off = frames.length;
    ws.send(JSON.stringify(msg));
    const id = "commandId" in msg ? msg.commandId : "requestId" in msg ? msg.requestId : undefined;
    return vi.waitUntil(
      () => frames.slice(off).find((fr): fr is AckOrErr =>
        (fr.type === ACK || fr.type === "hub.error") && (fr.requestId === id || fr.commandId === id)),
      { timeout: 4_000, interval: 10 },
    );
  };
}

describe("client SSE journal & command auth", () => {
  it("replays offline events, binds scope & resets cursors", async () => {
    const j = makeJournal();
    const capture = async (cursor?: number) => {
      const req = new http.IncomingMessage(new Socket());
      if (cursor !== undefined) req.headers["last-event-id"] = String(cursor);
      const res = new http.ServerResponse(req);
      const frames: string[] = [];
      vi.spyOn(res, "write").mockImplementation((c) => (frames.push(String(c)), true));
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
    expect(init.map((fr) => fr.message)).toEqual([expect.objectContaining({ type: SNAP }), change]);
    expect(init[1]!.id).toBeGreaterThan(init[0]!.id);
    j.stream.disconnect();
    const offline = { type: "hub.push_config_updated", updatedAt: 11, pushRelayEnabled: false } as const;
    j.emit(offline);
    const resumedJ = await capture(init[0]!.id);
    expect(resumedJ).toEqual([init[1], { id: expect.any(Number), message: offline }]);
    expect([resumedJ[1]!.id > resumedJ[0]!.id, j.snapshot.mock.calls.length]).toEqual([true, 1]);

    const f = await openJournalServer();
    const qd = "?topic=alpha&ticketDeltas=1";
    const first = await f.open(qd);
    const anchor = (await first.until(SNAP)).id;
    first.close();
    await vi.waitFor(() => expect(f.registered()).toBe(0));
    f.emit({ type: "hub.messages", topicId: "beta", messages: [{ id: 3, role: "user", text: "other" }] });
    f.emit({ type: "hub.messages", topicId: "alpha", messages: [{ id: 1, role: "user", text: "selected" }] });
    f.emit({ type: "hub.live", topicId: "alpha", live: { ...LIVE, busy: true } });
    f.emit({ type: "hub.voice", snapshot: VOICE });
    f.stream.publishReadCursors("unrelated", { privateTopic: 8 });
    f.stream.publishReadCursors("watch", { alpha: 9 });
    f.notify("offline");
    const resumed = await f.open(`${qd}&lastEventId=4`, "watch", anchor);
    const frames = [];
    for (let n = 0; n < 5; n++) frames.push(await resumed.event());
    expect(frames.map((e) => e.message.type)).toEqual(["hub.messages", "hub.live", "hub.voice", READ, "hub.notification"]);
    expect(frames[3]!.message).toEqual({ type: READ, topicReadAt: { alpha: 9 } });
    expect([anchor, ...frames.map((e) => e.id)].every((id, i, all) => i === 0 || id > all[i - 1]!)).toBe(true);
    expect(f.snapshot).toHaveBeenCalledTimes(1);
    expect(await f.firstEv(`${qd}&Last-Event-ID=${frames[2]!.id}`)).toEqual(frames[3]);
    match((await f.firstEv(qd, "peer", frames[3]!.id)).message, { type: SNAP, deliveryIdentity: { principalId: "peer" }, topicReadAt: { peer: 1 } });
    match((await f.firstEv(`?topic=beta&ticketDeltas=1&lastEventId=${anchor}`)).message, { type: SNAP, activeTopicId: "beta" });
    const legacy = await f.open(`?topic=alpha&lastEventId=${anchor}`);
    expect((await legacy.event()).message.type).toBe(SNAP);
    f.stream.broadcastTickets((inc) => JSON.stringify(inc
      ? { type: "hub.ticket_delta", previousRevision: 1, ticketRevision: 2, upsert: [], removed: [], slots: SLOTS }
      : { type: "hub.tickets", tickets: [], slots: SLOTS }));
    expect([(await legacy.event()).message.type, (await resumed.event()).message.type]).toEqual(["hub.tickets", "hub.ticket_delta"]);

    const q = "?topic=alpha";
    const base = await f.open(q);
    const baseId = (await base.event()).id;
    base.close();
    for (let n = 0; n < 140; n++) f.notify(String(n));
    const nextReset = (since: number) => f.firstEv(q, "watch", since);
    const reset = await nextReset(baseId);
    expect([reset.message.type, reset.id > baseId]).toEqual([SNAP, true]);
    f.notify("private");
    f.markPrivate();
    const fresh = await nextReset(reset.id);
    expect(fresh.message.type).toBe(SNAP);
    f.convs.set("alpha", 7);
    const changed = await nextReset(fresh.id);
    match(changed.message, { type: SNAP, activeConversationId: 7 });
    f.convs.delete("alpha");
    match((await nextReset(changed.id)).message, { type: SNAP, activeTopicId: "root" });
  });

  it("handles in-flight events, keepalives, revoke & auth", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await openJournalServer();
    const baseSnap = f.snapshot.getMockImplementation()!;
    const blockNext = () => {
      const [entered, release] = [createGate(), createGate()];
      f.snapshot.mockImplementationOnce(async (...args) => {
        entered.resolve();
        await release.promise;
        return baseSnap(...args);
      });
      return { entered, release };
    };
    const g1 = blockNext();
    const opening = f.open("?topic=alpha");
    await g1.entered.promise;
    f.notify("during-snapshot");
    g1.release.resolve();
    const ready = await opening;
    const [first, second] = [await ready.event(), await ready.event()];
    expect([first.message.type, second.id > first.id]).toEqual([SNAP, true]);
    match(second.message, { type: "hub.notification", event: { id: "during-snapshot" } });
    vi.advanceTimersByTime(20_000);
    expect(await ready.block()).toBe(": keepalive");
    const peer = await f.open("?topic=alpha", "phone");
    await peer.event();
    f.stream.revoke((p) => p === "watch");
    expect([await ready.block(), f.registered()]).toEqual([undefined, 1]);
    f.stream.publishReadCursors("watch", { alpha: 77 });
    f.emit({ type: "hub.topics", topics: [] });
    expect((await peer.event()).message.type).toBe("hub.topics");
    const g2 = blockNext();
    const pending = f.open().then(() => "opened", () => "closed");
    await g2.entered.promise;
    expect(f.registered()).toBe(2);
    f.stream.close();
    g2.release.resolve();
    expect([await pending, await peer.block(), f.registered()]).toEqual(["closed", undefined, 0]);
    const hub = { isHandoverBarrierActive: false, hasSubmittedRequest: vi.fn(), deliverClientMessage: vi.fn() };
    const devices = { isLocalPrincipal: () => false, isActivePairedPrincipal: () => false, chatMessageSource: vi.fn() };
    const session = {
      principalId: "revoked", sourceDeviceKnown: true, selectedTopic: "root",
      selectTopic: vi.fn(), syncState: vi.fn(), onPresence: vi.fn(),
    };
    for (const msg of [{ type: "state.sync" }, { type: "chat.send", content: "stale" }] as const) {
      await expect(dispatchCmd(hub, devices, session, msg)).rejects.toMatchObject({ status: 403 });
    }
    expect([session.syncState.mock.calls.length, hub.deliverClientMessage.mock.calls.length]).toEqual([0, 0]);
  });
});

describe.skipIf(!hasWatchTestConnector)("Watch TLS SSE & HTTPS commands", () => {
  it("streams events, resumes offline & checks limits/handover", async () => {
    const f = await openWatch();
    const topic = await f.hub.createTopic("Watch transport");
    const [T, DI] = [topic.id, { hubId: f.watch.hubId, principalId: f.watch.deviceId }];
    const openSse = async (deltas: boolean, cursor?: number) => {
      const ac = new AbortController();
      const url = new URL("/api/client/events", f.origin);
      url.searchParams.set("topic", T);
      if (deltas) url.searchParams.set("ticketDeltas", "1");
      const res = await pinnedFetch(url, {
        headers: { authorization: `Bearer ${f.watch.clientToken}`, ...(cursor && { "Last-Event-ID": String(cursor) }) },
        signal: ac.signal,
      }, { expectedSpkiSHA256: f.watch.spkiSHA256 });
      return readSse(res, () => ac.abort());
    };
    const [modern, legacy] = [await openSse(true), await openSse(false)];
    const snap = (await modern.until(SNAP)).message;
    match(snap, { activeTopicId: T, activeConversationId: topic.conversationId, deliveryIdentity: DI, topicReadAt: {} });
    await legacy.until(SNAP);
    await f.hub.harness.commit((tx) => tx.appendEntry(UserEntry, topic.conversationId as ConversationId, {
      model: [{ role: "user", content: "selected SSE message", timestamp: Date.now() }],
    }), BACKGROUND_CONTEXT);
    await modern.until("hub.messages", (m) => m.topicId === T && m.messages.some((i) => i.text === "selected SSE message"));
    await seedTicket(f.hub, "local", "sse-ticket", {
      title: "SSE ticket", commandId: "sse-test", goal: "test", status: "closed",
      workspaceDir: "", workerConversationId: 5, createdAt: 1, updatedAt: 1,
    });
    const delta = await modern.until("hub.ticket_delta", (m) => m.upsert.some((t) => t.id === "sse-ticket"));
    const full = await legacy.until("hub.tickets", (m) => m.tickets.some((t) => t.id === "sse-ticket"));
    expect([delta.message.previousRevision, delta.message.upsert]).toEqual([snap.ticketRevision, full.message.tickets]);
    modern.close();
    legacy.close();
    const readAt = Date.now();
    const postRead = (ts: number) => f.request("/api/mobile/presence", "POST", { topicReadAt: { [T]: ts } }, f.phone.clientToken);
    expect((await postRead(readAt)).status).toBe(200);
    const read = await (await openSse(true, delta.id)).until(READ, (m) => m.topicReadAt[T] === readAt);
    expect(read.id).toBeGreaterThan(delta.id);
    match((await (await openSse(false)).until(SNAP)).message.topicReadAt, { [T]: readAt });
    const caughtUp = await openSse(true, read.id);
    expect((await postRead(readAt + 1)).status).toBe(200);
    expect((await caughtUp.event()).message).toEqual({ type: READ, topicReadAt: { [T]: readAt + 1 } });
    const probe = await f.sync("cap");
    expect([probe.ack, probe.events]).toEqual([{ type: ACK, action: "state.sync", requestId: "cap", topicId: "root" }, [probe.snapshot, probe.ack]]);
    match(probe.snapshot, { type: SNAP, activeTopicId: "root", deliveryIdentity: DI });
    const sel = await f.sub({ type: "topic.select", topicId: T, selectionVersion: 4, requestId: "choose" });
    match(sel.snapshot, { activeTopicId: T, activeConversationId: topic.conversationId, selectionVersion: 4 });
    expect([sel.events, (await f.sync()).snapshot?.activeTopicId]).toEqual([[sel.snapshot, sel.ack], "root"]);
    match(await f.rej({ type: "topic.select", topicId: "missing", requestId: "bad" }, 404), {
      code: "topic_not_found", topicId: "missing", requestId: "bad", retryable: false,
    });
    match(await f.rej({ type: "topic.select", topicId: T, selectionVersion: -1 }, 400), { code: "invalid_topic_selection" });
    const fullSnap = f.hub.getFullClientSnapshot.bind(f.hub);
    const spy = vi.spyOn(f.hub, "getFullClientSnapshot");
    const mockSized = (bytes: number) => spy.mockImplementationOnce(async (...args) => {
      const s = await fullSnap(...args);
      return { ...s, topics: [{ ...s.topics[0]!, title: "x".repeat(bytes) }] };
    });
    const midBytes = 4400 * 1024;
    mockSized(midBytes);
    const midRes = await f.request(CMD, "POST", { type: "state.sync", requestId: "large" });
    const midBody = JSON.parse(midRes.data) as CmdOk;
    expect([midRes.status, Buffer.byteLength(midRes.data) < 8 * 1024 * 1024, Object.hasOwn(midBody, "snapshot"), midBody.events[1]])
      .toEqual([200, true, false, midBody.ack]);
    expect(midBody.events[0]?.type === SNAP && midBody.events[0].topics[0]?.title.length).toBe(midBytes);
    mockSized(8 * 1024 * 1024);
    const over = await f.sync("over");
    expect(over).toEqual({ ok: true, ack: over.ack, events: [over.ack] });
    const pres = { type: "client.presence", state: "foreground", activeTopicId: "root", seq: 1, requestId: "pres" } as const;
    match((await f.sub(pres)).ack, { action: pres.type, requestId: "pres" });
    for (const [payload, exp] of [
      [{ ...pres, state: "other" }, { code: "invalid_presence", retryable: false }],
      [{ type: "chat.send", content: "bad", targetDeviceId: 9 }, { code: "invalid_device_target" }],
      [{ type: "settings.assistant.send", content: "hi", requestId: "ws" }, { code: "unsupported_action", action: "settings.assistant.send", requestId: "ws" }],
      [[], { code: "invalid_message" }],
    ] as const) match(await f.rej(payload, 400), exp);
    f.hub.beginHandoverBarrier();
    try {
      match((await f.sync("r1")).ack, { requestId: "r1" });
      match((await f.sub({ type: "chat.abort", requestId: "r2" })).ack, { requestId: "r2" });
      match(await f.rej({ type: "chat.send", content: "p", requestId: "r3" }, 503), { code: "cluster_handover_in_progress", retryable: true });
    } finally {
      f.hub.releaseHandoverBarrier();
    }
    expect((await f.admin(`/api/devices/${f.phone.deviceId}`, "DELETE")).status).toBe(200);
    expect(await caughtUp.block()).toBeUndefined();
    match((await (await openSse(true, delta.id)).event()).message, { type: SNAP, deliveryIdentity: { principalId: f.watch.deviceId }, topicReadAt: {} });
  });

  it("shares idempotency, conflicts & aborts across WSS/HTTPS", async () => {
    const CONF = "request_intent_conflict";
    const f = await openWatch(true);
    const sendWs = await openWatchWs(f);
    const cid = Number(f.hub.rootConversation.id);
    const chat = { type: "chat.send", content: "Watch msg", topicId: "root", requestId: "w-chat", expectedConversationId: cid } as const;
    const first = await f.sub(chat);
    match(first.ack, {
      type: ACK, action: "chat.send", requestId: chat.requestId, conversationId: cid,
      submissionId: expect.any(Number), delivery: expect.stringMatching(/^(accepted|queued)$/),
    });
    expect([first.events, await sendWs(chat), (await f.sub(chat)).ack]).toEqual([[first.ack], dup(first.ack), dup(first.ack)]);
    const conflict = await f.rej({ ...chat, content: "changed" }, 409);
    const { error: _m, ...wsConflict } = conflict;
    expect(await sendWs({ ...chat, content: "changed" })).toEqual(wsConflict);
    match(conflict, { action: "chat.send", requestId: chat.requestId, code: CONF, retryable: false });
    match(await f.rej(chat, 409, f.phone.clientToken), { code: CONF });
    match(await f.rej({ ...chat, requestId: "stale", expectedConversationId: cid + 90 }, 409), { code: "root_conversation_rotated", retryable: false });
    const afterChat = await f.sync("after");
    expect(afterChat.snapshot?.messages.filter((r) => r.requestId === chat.requestId && r.role === "user"))
      .toEqual([expect.objectContaining({ text: chat.content, sourceDeviceKind: "watchos" })]);
    const abort = { type: "chat.abort", requestId: "w-abort", topicId: "root", expectedConversationId: cid } as const;
    match((await f.sub(abort)).ack, { action: abort.type, conversationId: cid });
    match(await sendWs(abort), { action: abort.type, deduplicated: true });
    const tk = await f.hub.dispatchTicket({
      commandId: "w-disp", title: "Watch ticket", goal: "Wait", role: "coder",
      scope: f.hub.config.localEnvRoot ?? f.hub.config.stateDir, executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const detail = async () => (await f.hub.inspectTicketDetail(tk.id)).ticket;
    await vi.waitFor(async () => expect((await detail()).waiting?.reason).toBe("time"), { timeout: 5_000 });
    const steer = { type: "ticket.steer", ticketId: tk.id, text: "Updated", commandId: "w-steer" } as const;
    const steerAck = await sendWs(steer);
    match(steerAck, { type: ACK, action: steer.type, ticketId: tk.id, commandId: steer.commandId });
    const epoch = (await detail()).runEpoch;
    expect([(await f.sub(steer)).ack, (await detail()).runEpoch]).toEqual([dup(steerAck), epoch]);
    match(await f.rej({ ...steer, text: "changed" }, 409), { code: CONF });
    match(await sendWs({ type: "ticket.stop", ticketId: tk.id, commandId: "ws-stop" }), { type: ACK, action: "ticket.stop" });
    const closeCmd = { type: "ticket.close", ticketId: tk.id, kind: "obsolete", reason: "Done", commandId: "w-close" } as const;
    const closed = await f.sub(closeCmd);
    expect([closed.ack, await sendWs(closeCmd), (await detail()).status])
      .toEqual([expect.objectContaining({ action: closeCmd.type, commandId: closeCmd.commandId }), dup(closed.ack), "closed"]);
  });
});
