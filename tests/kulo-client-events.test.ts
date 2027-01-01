import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, UserEntry, createRegistry, defineDoc, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage as openSql } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  claimKuloRuntime as claimRt, createPinnedWebSocket, discoverKuloRuntime as discover,
  pinnedFetch, savePeerConfig as savePeer, startDevicePeer as startPeer,
} from "@kulo/env";
import { startKuloHubServer as startHubSrv } from "@kulo/hub";
import type {
  ClientHttpCommand as Cmd, ClientHttpCommandSuccess as CmdOk, ClientHttpError as CmdErr,
  ClientToHubMessage as C2H, HubToClientMessage as Msg, SubagentRecord, TicketRecord,
} from "@kulo/protocol";
import { dispatchClientCommand as dispatchCmd } from "../packages/hub/src/http/client-commands.js";
import { handleExternalAgentPermission } from "../packages/hub/src/core/hub-confirmations.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { ClientEventStream } from "../packages/hub/src/http/client-event-stream.js";
import type { PublishClientSnapshot as PubSnap } from "../packages/hub/src/http/client-event-stream.js";
import { ProjectError } from "../packages/hub/src/projects.js";
import { SettingsAssistant } from "../packages/hub/src/settings-assistant.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { findRunningHub as findHub, HubStateInUseError as InUseErr, HubStateOwner as StateOwner } from "../packages/hub/src/state-owner.js";
import { prepareStateStorage as prep } from "../packages/hub/src/state-storage.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import { makePeerConfig as mkPeer } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as TOK } from "./helpers/hub-auth.js";
import { createScriptedModels, seedKuloTicket as seedTicket } from "./helpers/hub-harness.js";
import { defaultMockRolesAndClients } from "./helpers/mock-external-worker.js";
import { createMockHttpServer as mockHttp, listenServer as listen, waitWsClosed as waitClosed } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import {
  createGate, readJson, registerCleanup as onClean, stubEnv, useTempDir as tmpDir, withSqliteDb as withDb, writeFile, writeJson,
} from "./helpers/temp-env.js";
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
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const match = (got: unknown, exp: object) => expect(got).toMatchObject(exp);
const dup = <T extends object>(a: T) => ({ ...a, deduplicated: true });
const runSeq = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown>) => {
  for (const x of xs) {
    await fn(x);
  }
};
const fail = (m: string): never => {
  throw new Error(m);
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function parseSse(raw: string) {
  const m = /^id: (\d+)\nevent: ([\w.]+)\ndata: (.+)$/su.exec(raw) ?? fail("Invalid SSE event");
  const message = JSON.parse(m[3]!) as Msg;
  const id = Number(m[1]);
  eq([m[2], Number.isSafeInteger(id)], [message.type, true]);
  return { id, message };
}

function readSse(res: Response, cancel: () => void) {
  eq([
    res.status,
    /^text\/event-stream\b/u.test(res.headers.get("content-type") ?? ""),
    res.headers.get("cache-control")?.includes("no-store"),
  ], [200, true, true]);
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
      if (next.done) {
        return;
      }
      buf += next.value;
    }
  };
  const event = async () => {
    let raw = await block();
    while (raw?.startsWith(":")) {
      raw = await block();
    }
    return parseSse(raw ?? fail("EOF"));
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
    if (!cid) {
      throw new ProjectError(404, "topic_not_found", "Unknown topic");
    }
    return { topicId, conversationId: cid, live: LIVE, messages: [] };
  };
  const snapshot = vi.fn<PubSnap>(async (topicId, principalId, version, emit, opts) => {
    if (opts?.isCurrent?.() === false) {
      return;
    }
    const t = view(convs.has(topicId) ? topicId : "root");
    emit({
      type: SNAP, activeTopicId: t.topicId, activeConversationId: t.conversationId,
      deliveryIdentity: { hubId: "test", principalId }, selectionVersion: version,
      topics: [], messages: [], tickets: [], envs: [], slots: SLOTS, live: LIVE, topicReadAt: { [principalId]: 1 },
    });
  });
  const stream = new ClientEventStream(snapshot, { publishCurrentTopicView: async (topic, pub) => void pub(view(topic)) }, () => privacy);
  onClean(() => stream.close());
  const emit = (msg: Msg) => stream.broadcast(msg, JSON.stringify(msg));
  const notify = (id: string) => emit({ type: "hub.notification", event: { id, kind: "reply_completed", topicId: "alpha", createdAt: 1 } });
  return { stream, snapshot, emit, notify, convs, markPrivate: () => void privacy++ };
}

async function openJournalServer() {
  let active = 0;
  const f = makeJournal();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    void f.stream.open(req, res, url, String(req.headers["x-test-principal"]), () => (active++, () => void active--)).catch(() => res.writeHead(500).end());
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
    is(res.status, status);
    const parsed = JSON.parse(res.data) as CmdErr;
    eq([parsed.error, typeof parsed.code], [parsed.message, "string"]);
    return parsed;
  };
  return { ...f, sub, sync, rej };
}

async function openWatchWs(f: WatchFx, frames: Msg[] = [], profile = f.watch) {
  const url = new URL("/ws/client", f.origin);
  url.protocol = "wss:";
  if (profile !== f.watch) url.search = "?presence=background&topic=root&ticketDeltas=1";
  const ws = createPinnedWebSocket(url, {
    expectedSpkiSHA256: profile.spkiSHA256,
    headers: { authorization: `Bearer ${profile.clientToken}` },
  });
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
  await once(ws, "open");
  onClean(() => {
    ws.readyState !== ws.CLOSED && ws.close();
    return waitClosed(ws);
  });
  await vi.waitFor(() => is(frames.some((fr) => fr.type === SNAP), true), { timeout: 5_000 });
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
      cursor !== undefined && (req.headers["last-event-id"] = String(cursor));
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
    eq(init.map((fr) => fr.message), [expect.objectContaining({ type: SNAP }), change]);
    expect(init[1]!.id).toBeGreaterThan(init[0]!.id);
    j.stream.disconnect();
    const offline = { type: "hub.push_config_updated", updatedAt: 11, pushRelayEnabled: false } as const;
    j.emit(offline);
    const resumedJ = await capture(init[0]!.id);
    eq(resumedJ, [init[1], { id: expect.any(Number), message: offline }]);
    eq([resumedJ[1]!.id > resumedJ[0]!.id, j.snapshot.mock.calls.length], [true, 1]);

    const f = await openJournalServer();
    const qd = "?topic=alpha&ticketDeltas=1";
    const first = await f.open(qd);
    const anchor = (await first.until(SNAP)).id;
    first.close();
    await vi.waitFor(() => is(f.registered(), 0));
    f.emit({ type: "hub.messages", topicId: "beta", messages: [{ id: 3, role: "user", text: "other" }] });
    f.emit({ type: "hub.messages", topicId: "alpha", messages: [{ id: 1, role: "user", text: "selected" }] });
    f.emit({ type: "hub.live", topicId: "alpha", live: { ...LIVE, busy: true } });
    f.emit({ type: "hub.voice", snapshot: VOICE });
    f.stream.publishReadCursors("unrelated", { privateTopic: 8 });
    f.stream.publishReadCursors("watch", { alpha: 9 });
    f.notify("offline");
    const resumed = await f.open(`${qd}&lastEventId=4`, "watch", anchor);
    const frames = [await resumed.event(), await resumed.event(), await resumed.event(), await resumed.event(), await resumed.event()];
    eq(frames.map((e) => e.message.type), ["hub.messages", "hub.live", "hub.voice", READ, "hub.notification"]);
    eq(frames[3]!.message, { type: READ, topicReadAt: { alpha: 9 } });
    is([anchor, ...frames.map((e) => e.id)].every((id, i, all) => i === 0 || id > all[i - 1]!), true);
    expect(f.snapshot).toHaveBeenCalledTimes(1);
    eq(await f.firstEv(`${qd}&Last-Event-ID=${frames[2]!.id}`), frames[3]);
    match((await f.firstEv(qd, "peer", frames[3]!.id)).message, { type: SNAP, deliveryIdentity: { principalId: "peer" }, topicReadAt: { peer: 1 } });
    match((await f.firstEv(`?topic=beta&ticketDeltas=1&lastEventId=${anchor}`)).message, { type: SNAP, activeTopicId: "beta" });
    const legacy = await f.open(`?topic=alpha&lastEventId=${anchor}`);
    is((await legacy.event()).message.type, SNAP);
    f.stream.broadcastTickets((inc) => JSON.stringify(inc
      ? { type: "hub.ticket_delta", previousRevision: 1, ticketRevision: 2, upsert: [], removed: [], slots: SLOTS }
      : { type: "hub.tickets", tickets: [], slots: SLOTS }));
    eq([(await legacy.event()).message.type, (await resumed.event()).message.type], ["hub.tickets", "hub.ticket_delta"]);

    const q = "?topic=alpha";
    const base = await f.open(q);
    const baseId = (await base.event()).id;
    base.close();
    Array.from({ length: 140 }, (_, n) => f.notify(String(n)));
    const nextReset = (since: number) => f.firstEv(q, "watch", since);
    const reset = await nextReset(baseId);
    eq([reset.message.type, reset.id > baseId], [SNAP, true]);
    f.notify("private");
    f.markPrivate();
    const fresh = await nextReset(reset.id);
    is(fresh.message.type, SNAP);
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
    eq([first.message.type, second.id > first.id], [SNAP, true]);
    match(second.message, { type: "hub.notification", event: { id: "during-snapshot" } });
    vi.advanceTimersByTime(20_000);
    is(await ready.block(), ": keepalive");
    const peer = await f.open("?topic=alpha", "phone");
    await peer.event();
    f.stream.revoke((p) => p === "watch");
    eq([await ready.block(), f.registered()], [undefined, 1]);
    f.stream.publishReadCursors("watch", { alpha: 77 });
    f.emit({ type: "hub.topics", topics: [] });
    is((await peer.event()).message.type, "hub.topics");
    const g2 = blockNext();
    const pending = f.open().then(() => "opened", () => "closed");
    await g2.entered.promise;
    is(f.registered(), 2);
    f.stream.close();
    g2.release.resolve();
    eq([await pending, await peer.block(), f.registered()], ["closed", undefined, 0]);
    const hub = { isHandoverBarrierActive: false, hasSubmittedRequest: vi.fn(), deliverClientMessage: vi.fn() };
    const devices = { isLocalPrincipal: () => false, isActivePairedPrincipal: () => false, chatMessageSource: vi.fn() };
    const session = {
      principalId: "revoked", sourceDeviceKnown: true, selectedTopic: "root",
      selectTopic: vi.fn(), syncState: vi.fn(), onPresence: vi.fn(),
    };
    await runSeq([{ type: "state.sync" }, { type: "chat.send", content: "stale" }] as const, (msg) =>
      expect(dispatchCmd(hub, devices, session, msg)).rejects.toMatchObject({ status: 403 }),
    );
    eq([session.syncState.mock.calls.length, hub.deliverClientMessage.mock.calls.length], [0, 0]);

    let committed = false;
    const raceHub = {
      isHandoverBarrierActive: false,
      hasSubmittedRequest: vi.fn(async () => {
        await Promise.resolve();
        return committed;
      }),
      deliverClientMessage: vi.fn(async () => {
        const replayed = committed;
        committed = true;
        return {
          topicId: "root", conversationId: 1, submissionId: 42, delivery: "accepted" as const,
          ...(replayed ? { deduplicated: true } : {}),
        };
      }),
    };
    const localDevs = { isLocalPrincipal: () => true, isActivePairedPrincipal: () => false, chatMessageSource: () => undefined };
    const localSess = { ...session, principalId: "local" };
    const sendMsg = { type: "chat.send" as const, topicId: "root", content: "hi", requestId: "req-brand-new-1" };
    const firstReceipt = await dispatchCmd(raceHub, localDevs, localSess, sendMsg);
    const replayReceipt = await dispatchCmd(raceHub, localDevs, localSess, sendMsg);
    eq([firstReceipt?.deduplicated, replayReceipt?.deduplicated, raceHub.hasSubmittedRequest.mock.calls.length], [undefined, true, 0]);
  });
});

describe.skipIf(!hasWatchTestConnector)("Watch TLS SSE & HTTPS commands", () => {
  it("binds a live shortcut to the same paired Android TLS identity for the approval POST", async () => {
    const f = await openWatch(true);
    const android = await f.pairAndroid(), frames: Msg[] = [];
    await openWatchWs(f, frames, android);
    const cid = f.hub.rootConversation.id, ticketId = "T-LIVE";
    const sourceEntryId = await f.hub.harness.commit(async tx => Number((await tx.appendEntry(KuloUserEntry, cid, {
      data: { kuloContentVersion: 1, text: "Review project documentation", attachments: [] },
      model: [{ role: "user", content: "Review project documentation", timestamp: Date.now() }],
    })).id), BACKGROUND_CONTEXT);
    const permission = {
      id: "read", toolKind: "read", title: "Read README.md", operationHash: "a".repeat(64), verifiedReadPath: "README.md",
      choices: [{ id: "no", kind: "reject_once", label: "Decline" }, { id: "yes", kind: "allow_once", label: "Allow" }],
    };
    await seedTicket(f.hub, "local", ticketId, {
      status: "running", startedRunningAt: Date.now() - 30_000, workerConversationId: 5,
      originTopicId: "root", originConversationId: Number(cid), workspaceDir: f.hub.config.localEnvRoot,
      agentAssignment: { agentId: "worker", source: "manual", sourceEntryId },
      externalExecution: { binding: { kind: "acp", envId: "local" }, runId: "sample-run", pendingPermissions: [permission] },
    });
    await handleExternalAgentPermission(f.hub, { ticketId, runEpoch: 1, mode: "ask_user", permissionId: "read" },
      { conversationId: Number(cid), callId: "ask" });
    const ref = await vi.waitUntil(() => frames.find(m => m.type === "hub.live_task" && m.task.phase === "approval"), { timeout: 5_000 });
    if (ref.type !== "hub.live_task") throw new Error("Missing Android approval event");
    is(ref.task.privacy, "public_status");
    is(typeof ref.task.approvalRef, "string");
    const dispatch = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockResolvedValue({
      type: "run", run: { id: "sample-run", taskId: ticketId, runEpoch: 1, kind: "acp", state: "running",
        text: "", events: [], permissions: [], nextSequence: 1 },
    });
    const submit = (token: string) => f.request("/api/live/approval", "POST", { approvalRef: ref.task.approvalRef, decision: "reject_once" }, token);
    is((await submit(f.watch.clientToken)).status, 403);
    is((await submit(android.clientToken)).status, 200);
    match(JSON.parse((await submit(android.clientToken)).data), { deduplicated: true });
    eq(dispatch.mock.calls.filter(([, r]) => r.operation === "respond").map(([, r]) => r), [
      { operation: "respond", runId: "sample-run", permissionId: "read", choiceId: "no", operationHash: permission.operationHash },
    ]);
  });

  it("delivers only an opaque live task to a paired Android socket, never to a Watch", async () => {
    const f = await openWatch();
    const android: Msg[] = [], watch: Msg[] = [];
    await openWatchWs(f, watch);
    await openWatchWs(f, android, await f.pairAndroid());
    const cid = f.hub.rootConversation.id;
    const sourceEntryId = await f.hub.harness.commit(async tx => Number((await tx.appendEntry(UserEntry, cid, {
      model: [{ role: "user", content: "Analyze Apple Health records", timestamp: Date.now() }],
    })).id), BACKGROUND_CONTEXT);
    await seedTicket(f.hub, "local", "private-task", {
      status: "running", startedRunningAt: Date.now() - 30_000, workerConversationId: 5,
      originTopicId: "root", originConversationId: Number(cid), agentAssignment: { sourceEntryId },
    });
    const frame = await vi.waitUntil(() => android.find(m => m.type === "hub.live_task"), { timeout: 5_000 });
    eq(frame.task, {
      taskRef: expect.stringMatching(/^[0-9a-f]{32}$/u), runEpoch: 1, revision: expect.any(Number),
      phase: "running", privacy: "restricted", expiresAt: expect.any(Number),
    });
    is(watch.some(m => m.type === "hub.live_task"), false);
  });

  it("streams events, resumes offline & checks limits/handover", async () => {
    const f = await openWatch();
    const topic = await f.hub.createTopic("Watch transport");
    const [T, DI] = [topic.id, { hubId: f.watch.hubId, principalId: f.watch.deviceId }];
    const openSse = async (deltas: boolean, cursor?: number) => {
      const ac = new AbortController();
      const url = new URL("/api/client/events", f.origin);
      url.searchParams.set("topic", T);
      deltas && url.searchParams.set("ticketDeltas", "1");
      const res = await pinnedFetch(url, {
        headers: { authorization: `Bearer ${f.watch.clientToken}`, ...(cursor && { "Last-Event-ID": String(cursor) }) },
        signal: ac.signal,
      }, { expectedSpkiSHA256: f.watch.spkiSHA256 });
      return readSse(res, () => ac.abort());
    };
    const [modern, legacy] = [await openSse(true), await openSse(false)];
    const snap = (await modern.until(SNAP)).message;
    match(snap, { activeTopicId: T, activeConversationId: topic.conversationId, deliveryIdentity: DI, topicReadAt: {} });
    const projection = { streamEpoch: snap.streamEpoch, messagesRevision: snap.messagesRevision,
      liveRevision: snap.liveRevision, privacyRevision: snap.privacyRevision, maxCommittedEntryId: snap.maxCommittedEntryId };
    match((await legacy.until(SNAP)).message, projection);
    match((await f.sub({ type: "topic.select", topicId: T, selectionVersion: 1 })).snapshot, projection);
    await f.hub.harness.commit((tx) => tx.appendEntry(UserEntry, topic.conversationId as ConversationId, {
      model: [{ role: "user", content: "selected SSE message", timestamp: Date.now() }],
    }), BACKGROUND_CONTEXT);
    const update = (await modern.until("hub.messages", (m) => m.topicId === T && m.messages.some((i) => i.text === "selected SSE message"))).message;
    expect(update.messagesRevision).toBeGreaterThan(snap.messagesRevision!);
    match((await modern.until("hub.live", m => m.messagesRevision === update.messagesRevision)).message, {
      streamEpoch: snap.streamEpoch, messagesRevision: update.messagesRevision, liveRevision: update.liveRevision,
    });
    await seedTicket(f.hub, "local", "sse-ticket", {
      title: "SSE ticket", commandId: "sse-test", goal: "test", status: "closed",
      workspaceDir: "", workerConversationId: 5, createdAt: 1, updatedAt: 1,
    });
    const delta = await modern.until("hub.ticket_delta", (m) => m.upsert.some((t) => t.id === "sse-ticket"));
    const full = await legacy.until("hub.tickets", (m) => m.tickets.some((t) => t.id === "sse-ticket"));
    eq([delta.message.previousRevision, delta.message.upsert], [snap.ticketRevision, full.message.tickets]);
    modern.close();
    legacy.close();
    const readAt = Date.now();
    const postRead = (ts: number) => f.request("/api/mobile/presence", "POST", { topicReadAt: { [T]: ts } }, f.phone.clientToken);
    is((await postRead(readAt)).status, 200);
    const read = await (await openSse(true, delta.id)).until(READ, (m) => m.topicReadAt[T] === readAt);
    expect(read.id).toBeGreaterThan(delta.id);
    match((await (await openSse(false)).until(SNAP)).message.topicReadAt, { [T]: readAt });
    const caughtUp = await openSse(true, read.id);
    is((await postRead(readAt + 1)).status, 200);
    eq((await caughtUp.event()).message, { type: READ, topicReadAt: { [T]: readAt + 1 } });
    const probe = await f.sync("cap");
    eq([probe.ack, probe.events], [{ type: ACK, action: "state.sync", requestId: "cap", topicId: "root" }, [probe.snapshot, probe.ack]]);
    match(probe.snapshot, { type: SNAP, activeTopicId: "root", deliveryIdentity: DI });
    const sel = await f.sub({ type: "topic.select", topicId: T, selectionVersion: 4, requestId: "choose" });
    match(sel.snapshot, { activeTopicId: T, activeConversationId: topic.conversationId, selectionVersion: 4 });
    eq([sel.events, (await f.sync()).snapshot?.activeTopicId], [[sel.snapshot, sel.ack], "root"]);
    match(await f.rej({ type: "topic.select", topicId: "missing", requestId: "bad" }, 404), { code: "topic_not_found", topicId: "missing", requestId: "bad", retryable: false });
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
    eq([midRes.status, Buffer.byteLength(midRes.data) < 8 * 1024 * 1024, Object.hasOwn(midBody, "snapshot"), midBody.events[1]],
      [200, true, false, midBody.ack]);
    is(midBody.events[0]?.type === SNAP && midBody.events[0].topics[0]?.title.length, midBytes);
    mockSized(8 * 1024 * 1024);
    const over = await f.sync("over");
    eq(over, { ok: true, ack: over.ack, events: [over.ack] });
    const pres = { type: "client.presence", state: "foreground", activeTopicId: "root", seq: 1, requestId: "pres" } as const;
    match((await f.sub(pres)).ack, { action: pres.type, requestId: "pres" });
    await runSeq([
      [{ ...pres, state: "other" }, { code: "invalid_presence", retryable: false }],
      [{ type: "chat.send", content: "bad", targetDeviceId: 9 }, { code: "invalid_device_target" }],
      [{ type: "settings.assistant.send", content: "hi", requestId: "ws" }, { code: "unsupported_action", action: "settings.assistant.send", requestId: "ws" }],
      [[], { code: "invalid_message" }],
    ] as const, async ([payload, exp]) => match(await f.rej(payload, 400), exp));
    f.hub.beginHandoverBarrier();
    try {
      match((await f.sync("r1")).ack, { requestId: "r1" });
      match((await f.sub({ type: "chat.abort", requestId: "r2" })).ack, { requestId: "r2" });
      match(await f.rej({ type: "chat.send", content: "p", requestId: "r3" }, 503), { code: "cluster_handover_in_progress", retryable: true });
    } finally {
      f.hub.releaseHandoverBarrier();
    }
    is((await f.admin(`/api/devices/${f.phone.deviceId}`, "DELETE")).status, 200);
    is(await caughtUp.block(), undefined);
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
    eq([first.events, await sendWs(chat), (await f.sub(chat)).ack], [[first.ack], dup(first.ack), dup(first.ack)]);
    const conflict = await f.rej({ ...chat, content: "changed" }, 409);
    const { error: _m, ...wsConflict } = conflict;
    eq(await sendWs({ ...chat, content: "changed" }), wsConflict);
    match(conflict, { action: "chat.send", requestId: chat.requestId, code: CONF, retryable: false });
    match(await f.rej(chat, 409, f.phone.clientToken), { code: CONF });
    match(await f.rej({ ...chat, requestId: "stale", expectedConversationId: cid + 90 }, 409), { code: "root_conversation_rotated", retryable: false });
    const afterChat = await f.sync("after");
    eq(afterChat.snapshot?.messages.filter((r) => r.requestId === chat.requestId && r.role === "user"),
      [expect.objectContaining({ text: chat.content, sourceDeviceKind: "watchos" })]);
    const abort = { type: "chat.abort", requestId: "w-abort", topicId: "root", expectedConversationId: cid } as const;
    match((await f.sub(abort)).ack, { action: abort.type, conversationId: cid });
    match(await sendWs(abort), { action: abort.type, deduplicated: true });
    const member = await saveFixtureMember(f.hub);
    const tk = await f.hub.dispatchTicket({
      commandId: "w-disp", title: "Watch ticket", goal: "Wait", memberId: member.id,
      scope: f.hub.config.localEnvRoot ?? f.hub.config.stateDir, executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const detail = async () => (await f.hub.inspectTicketDetail(tk.id)).ticket;
    await vi.waitFor(async () => is((await detail()).waiting?.reason, "time"), { timeout: 5_000 });
    const steer = { type: "ticket.steer", ticketId: tk.id, text: "Updated", commandId: "w-steer" } as const;
    const steerAck = await sendWs(steer);
    match(steerAck, { type: ACK, action: steer.type, ticketId: tk.id, commandId: steer.commandId });
    const epoch = (await detail()).runEpoch;
    eq([(await f.sub(steer)).ack, (await detail()).runEpoch], [dup(steerAck), epoch]);
    match(await f.rej({ ...steer, text: "changed" }, 409), { code: CONF });
    match(await sendWs({ type: "ticket.stop", ticketId: tk.id, commandId: "ws-stop" }), { type: ACK, action: "ticket.stop" });
    const closeCmd = { type: "ticket.close", ticketId: tk.id, kind: "obsolete", reason: "Done", commandId: "w-close" } as const;
    const closed = await f.sub(closeCmd);
    eq([closed.ack, await sendWs(closeCmd), (await detail()).status],
      [expect.objectContaining({ action: closeCmd.type, commandId: closeCmd.commandId }), dup(closed.ack), "closed"]);
  });
});

const ctx = BACKGROUND_CONTEXT;
const j = path.join;
const [DB, BACKUP, MARKER] = ["kulo.sqlite", "backups/kulo-before-state-v4.sqlite", "state-version.json"];
const readTxt = (p: string) => fs.readFileSync(p, "utf8");
const exists = (p: string) => fs.existsSync(p);
const peerCfg = (d: string, deviceId: string) => mkPeer({ deviceId, hubUrl: "http://127.0.0.1:9", rootDir: j(d, "ws") });
const mkTicket = (id: string, extra: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `cmd:${id}`, title: id, goal: "g", scope: "s", role: "coder",
  status: "blocked", envId: "legacy-device", workspaceDir: `/legacy/${id}`, scratchDir: `/scratch/${id}`,
  workerConversationId: 7, runEpoch: 5, createdAt: 10, updatedAt: 20,
  latestReport: { state: "blocked", summary: "wait", question: "continue?", at: 20 }, ...extra,
});
const mkChild = (ticketId: string, extra: Partial<SubagentRecord> = {}): SubagentRecord => ({
  id: `${ticketId}:S1`, ticketId, name: "child", role: "scout", roleLabel: "S",
  readOnly: true, conversationId: 8, parentConversationId: 7, runs: 1, createdAt: 10, updatedAt: 20, ...extra,
});
const mkState = (...tickets: TicketRecord[]): KuloDurableState & JsonObject => ({
  nextTicketNumber: 17, tickets: Object.fromEntries(tickets.map((t) => [t.id, t])),
  commandIndex: { "cmd:T1": "T1" }, conversationToTicket: { "7": "T1" }, subagents: {},
  topics: { ordinary: { id: "ordinary", conversationId: 3, title: "Topic", createdAt: 1, updatedAt: 2 } },
  slots: { holders: tickets.map((t) => t.id) },
}) as KuloDurableState & JsonObject;
const migrateV1 = (v: KuloDurableState & JsonObject) => KuloStateDoc.definition.migrate!(v, 1) as KuloDurableState;
const sha256 = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const storedVer = (file: string) =>
  withDb(file, (db) => (db.prepare("SELECT MAX(version) AS v FROM document_revisions").get() as { v: number }).v, true);

async function openHarness(root: string) {
  const h = await Harness.open(await openSql(j(root, DB)), { models: createModels(), registry: createRegistry() }, ctx);
  onClean(() => h.close(ctx));
  return h;
}

async function seedState(root: string, value = mkState(mkTicket("T1")), version = 1) {
  const legacy = defineDoc<KuloDurableState & JsonObject>({
    kind: "kulo.state", version, scope: "session", initial: () => structuredClone(value), checkpointWhen: () => true,
  });
  const h = await openHarness(root);
  await h.commit(async (tx) => void (await tx.doc(legacy)), ctx);
  await h.close(ctx);
  return legacy;
}

function isolateOwnerEnv(): string {
  const realExists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) !== ".env" && realExists(f));
  stubEnv({ KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
  return tmpDir();
}

function openOwnerHub(dir: string, port = 0) {
  const { roles } = defaultMockRolesAndClients();
  return openTestHub({
    models: createScriptedModels({ modelId: "m" }).models,
    config: {
      stateDir: dir, identityDir: j(dir, "id"), authToken: TOK, envTokens: {}, port,
      enableLocalEnv: true, localEnvRoot: j(dir, "ws"), workerEnvIds: [],
      memory: { enabled: false }, watchdogMinutes: 0,
      roles: Object.fromEntries(Object.entries(roles).map(([k, r]) => [k, { ...r, dispatchPolicy: undefined }])),
      model: { defaultProvider: "openai", defaultModel: "m", thinkingLevel: "off" },
    },
  });
}

function cliSpec(dir: string, args: string[]) {
  const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const pkgs = new URL("../packages/", import.meta.url).href;
  const script = [
    'import { registerHooks } from "node:module";',
    `const root = ${JSON.stringify(pkgs)};`,
    'registerHooks({ resolve(id, c, n) { return n(id.startsWith("@kulo/") ? new URL(id.slice(6) + "/src/index.ts", root).href : id, c); } });',
    `process.argv = [process.execPath, "kulo", "open", ...${JSON.stringify(args)}];`,
    'await import(new URL("cli/src/bin.ts", root));',
  ].join("\n");
  return {
    args: ["--import", loader, "--input-type=module", "-e", script], cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, KULO_STATE_DIR: dir, KULO_PEER_CONFIG: j(dir, "peer", "connection.json"), KULO_AUTH_TOKEN: TOK },
  };
}

const runCliOpen = (dir: string, args: string[]) => {
  const s = cliSpec(dir, args);
  return promisify(execFile)(process.execPath, s.args, { cwd: s.cwd, env: s.env, timeout: 15_000 });
};

function spawnTracked(args: string[], opts: Parameters<typeof spawn>[2], sig: NodeJS.Signals = "SIGKILL") {
  const child = spawn(process.execPath, args, opts);
  const exited = once(child, "exit");
  onClean(async () => {
    child.exitCode === null && child.signalCode === null && child.kill(sig);
    const t = sig === "SIGTERM" ? setTimeout(() => child.kill("SIGKILL"), 2_000) : undefined;
    await exited.finally(() => clearTimeout(t));
  });
  return { child, exited };
}

describe("Kulo state v4 migration", () => {
  it("migrates blocked trees & retains active child slots", () => {
    const old = mkState(mkTicket("T1"), mkTicket("T2", { cleanupPending: true }));
    old.subagents![mkChild("T1").id] = mkChild("T1", { state: "ready", lastSummary: "done" });
    const before = structuredClone(old);
    const mig = migrateV1(old);
    eq(old, before);
    eq(mig.tickets.T1, { ...before.tickets.T1, status: "waiting", waiting: { reason: "user", since: 20, detail: "continue?" } });
    eq([mig.tickets.T2?.status, mig.slots, mig.topics, mig.commandIndex, mig.nextTicketNumber],
      ["waiting", { holders: [], writeHolders: ["T2"] }, before.topics, before.commandIndex, 17]);
    ([["running", undefined], [undefined, undefined], [undefined, "prev"]] as const).forEach(([state, lastSummary]) => {
      const s = mkState(mkTicket("T1"), mkTicket("T2"));
      const active = mkChild("T2", { state, lastSummary });
      s.subagents![active.id] = active;
      s.slots = { normalHolders: ["T1"], urgentHolders: [] } as unknown as KuloDurableState["slots"];
      const res = migrateV1(s);
      is(res.tickets.T1?.status, "waiting");
      match(res.tickets.T2, { status: "pausing", waiting: { reason: "user" }, envId: "legacy-device", workspaceDir: "/legacy/T2", runEpoch: 5 });
      eq([res.slots, res.subagents?.[active.id]], [expect.objectContaining({ holders: ["T2"], writeHolders: ["T2"] }), active]);
    });
  });

  it.each([
    [1, mkTicket("T1"), 17],
    [2, mkTicket("T1", { status: "waiting", waiting: { reason: "user", since: 20, detail: "wait" } }), 18],
    [3, mkTicket("T1", { status: "waiting", waiting: { reason: "user", since: 20, detail: "wait" } }), 19],
  ] as const)("persists v%d -> v4 & blocks older readers", async (ver, rec, nextNum) => {
    const root = tmpDir();
    const legacy = await seedState(root, mkState(rec), ver);
    if (ver === 3) {
      writeFile(j(root, MARKER), JSON.stringify({version: 3, preparedAt: 1, backupFile: "backups/kulo-before-state-v3.sqlite"}));
    }
    await prep(root);
    const cur = await openHarness(root);
    await cur.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      is(s.tickets.T1?.status, "waiting");
      s.nextTicketNumber = nextNum;
    }, ctx);
    await cur.close(ctx);
    eq([storedVer(j(root, DB)), storedVer(j(root, BACKUP))], [4, ver]);
    const oldProg = await openHarness(root);
    const re = new RegExp(`newer version 4 than ${ver}`);
    const failP = (p: Promise<unknown>, r: RegExp | string) => expect(p).rejects.toThrow(r);
    await failP(oldProg.snapshot(legacy, ctx), re);
    await failP(oldProg.commit(async (tx) => void ((await tx.doc(legacy)).nextTicketNumber = 0), ctx), re);
    is((await oldProg.snapshot(KuloStateDoc, ctx))?.nextTicketNumber, nextNum);
  });

  it("backs up WAL once, reuses backups & rejects bad states", async () => {
    const root = tmpDir();
    await seedState(root);
    const writer = new DatabaseSync(j(root, DB));
    onClean(() => writer.close());
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE wal_probe(v TEXT); INSERT INTO wal_probe VALUES('before');");
    expect(fs.statSync(j(root, `${DB}-wal`)).size).toBeGreaterThan(32);
    await prep(root);
    match(readJson(root, MARKER), { version: 4, backupFile: BACKUP });
    const firstMarker = readTxt(j(root, MARKER));
    const bPath = j(root, BACKUP);
    const initHash = sha256(bPath);
    match(withDb(bPath, (db) => db.prepare("SELECT v FROM wal_probe").get(), true), { v: "before" });
    eq([storedVer(bPath), storedVer(j(root, DB))], [1, 1]);
    writer.exec("INSERT INTO wal_probe VALUES('after');");
    await prep(root);
    eq([sha256(bPath), readTxt(j(root, MARKER))], [initHash, firstMarker]);
    if (process.platform !== "win32") {
      eq([fs.statSync(bPath).mode & 0o777, fs.statSync(j(root, MARKER)).mode & 0o777], [0o600, 0o600]);
    }
    const reuse = tmpDir();
    await seedState(reuse);
    fs.mkdirSync(j(reuse, "backups"));
    const src = new DatabaseSync(j(reuse, DB));
    await backup(src, j(reuse, BACKUP));
    const reuseHash = sha256(j(reuse, BACKUP));
    src.exec("CREATE TABLE after_backup(v TEXT);");
    src.close();
    await prep(reuse);
    eq([sha256(j(reuse, BACKUP)), readJson<{ backupFile: string }>(reuse, MARKER).backupFile], [reuseHash, BACKUP]);
    const fresh = j(tmpDir(), "new-state");
    await prep(fresh);
    match(readJson(fresh, MARKER), { version: 4 });
    await prep(fresh);
    eq(fs.readdirSync(fresh), [MARKER]);
    const d = (id: string) => j(tmpDir(), id);
    const badCase = async (setup: (d: string) => Promise<void> | void, re: RegExp | undefined, check: (d: string) => void) => {
      const dir = d("bad");
      await setup(dir);
      const p = expect(prep(dir)).rejects;
      await (re ? p.toThrow(re) : p.toThrow());
      check(dir);
    };
    await runSeq([
      [(dir: string) => writeFile(j(dir, MARKER), '{"version":5}'), /newer version 5 than 4/, (dir: string) => eq(fs.readdirSync(dir), [MARKER])],
      [async (dir: string) => {
        await seedState(dir);
        withDb(j(dir, DB), (db) => db.exec("UPDATE document_revisions SET version = 5;"));
        writeFile(j(dir, MARKER), '{"version":4,"preparedAt":0}');
      }, /newer version 5 than 4/, (dir: string) => eq([exists(j(dir, "backups")), storedVer(j(dir, DB))], [false, 5])],
      [async (dir: string) => {
        await seedState(dir);
        withDb(j(dir, DB), (db) => db.exec(`UPDATE documents SET kind = '"kulo.state"' WHERE kind = 'kulo.state'; UPDATE document_revisions SET version = 5;`));
        writeFile(j(dir, MARKER), '{"version":4,"preparedAt":0}');
      }, /newer version 5 than 4/, (dir: string) => eq([exists(j(dir, "backups")), storedVer(j(dir, DB))], [false, 5])],
      [async (dir: string) => {
        await seedState(dir);
        writeFile(j(dir, BACKUP), "incomplete");
      }, undefined, (dir: string) => is(exists(j(dir, MARKER)), false)],
      [async (dir: string) => {
        await seedState(dir);
        writeFile(j(dir, MARKER), '{"version":4,"preparedAt":0,"backupFile":true}');
      }, /Invalid Kulo state storage version marker/, (dir: string) => is(exists(j(dir, "backups")), false)],
    ] as const, ([s, r, c]) => badCase(s, r, c));
  });
});

describe("Hub state ownership", () => {
  it("fences aliased dirs, rejects dup Hubs & recovers init", async () => {
    const dir = isolateOwnerEnv();
    const [root, alias] = [j(dir, "state"), j(dir, "alias")];
    fs.mkdirSync(root);
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    const src = new URL("../packages/env/src/local-instance.ts", import.meta.url).href;
    const { child, exited } = spawnTracked([
      "--import", "tsx", "--input-type=module", "-e",
      `import { LocalInstanceOwner } from ${JSON.stringify(src)};
       const o = LocalInstanceOwner.acquire({ directory: process.argv[1], name: "hub" }, "busy");
       process.send("ready"); process.on("message", () => o.close());`,
      root,
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    await expect(Promise.race([once(child, "message"), exited.then(() => fail("Owner exited early"))])).resolves.toMatchObject({ 0: "ready" });
    expect(() => StateOwner.acquire(alias)).toThrow(InUseErr);
    StateOwner.acquire(j(dir, "other")).close();
    child.kill("SIGKILL");
    await exited;
    StateOwner.acquire(alias).close();

    const hub = await openOwnerHub(dir);
    onClean(() => hub.close());
    const opening = findHub(dir, TOK);
    const server = await startHubSrv(hub, { host: "localhost", port: 0 });
    onClean(() => server.close());
    const member = await saveFixtureMember(hub);
    const ticket = await hub.dispatchTicket({
      commandId: "owner-fence", title: "Later", goal: "wait", scope: dir, memberId: member.id,
      executeAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const epoch = (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticket.id]!.runEpoch;
    const markerPath = j(dir, MARKER);
    const saved = fs.readFileSync(markerPath);
    fs.writeFileSync(markerPath, "invalid-if-opened");
    try {
      await expect(openOwnerHub(dir, server.port + 1)).rejects.toBeInstanceOf(InUseErr);
      is((await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[ticket.id]!.runEpoch, epoch);
    } finally {
      fs.writeFileSync(markerPath, saved);
    }
    const url = await opening;
    eq([url?.origin, url?.searchParams.get("token")], [server.localUrl, TOK]);
    await runSeq(["wrong", undefined], (badTok) => expect(findHub(dir, badTok)).rejects.toThrow("管理密钥"));
    expect(readTxt(j(dir, "hub-endpoint.json"))).not.toContain(TOK);
    const { stdout } = await runCliOpen(dir, ["--standalone", "--no-open"]);
    eq([stdout.includes("Kulo 已在运行"), stdout.includes(server.localUrl), stdout.includes(TOK)], [true, true, false]);

    const retryDir = tmpDir();
    const rMarker = j(retryDir, MARKER);
    writeJson(rMarker, { version: 999, preparedAt: 1 });
    await expect(openOwnerHub(retryDir)).rejects.toThrow("newer version");
    fs.unlinkSync(rMarker);
    const rec = await openOwnerHub(retryDir);
    await Promise.all([rec.close(withAbortSignal(AbortSignal.abort(), ctx)), rec.close()]);
    vi.spyOn(SettingsAssistant.prototype, "start").mockRejectedValueOnce(new Error("readiness failure"));
    await expect(openOwnerHub(retryDir)).rejects.toThrow("readiness failure");
    await (await openOwnerHub(retryDir)).close();
  });

  it("keeps ownership across handover, guards listeners & CLI", async () => {
    const dir = isolateOwnerEnv();
    const owner = claimRt(dir);
    onClean(() => owner.close());
    const hub = await openOwnerHub(dir);
    onClean(() => hub.close());
    const server = await startHubSrv(hub, { host: "127.0.0.1", port: 0, runtimeOwner: owner });
    is((await discover(dir, TOK))?.status.role, "hub");
    await server.close();
    await hub.close();
    expect(() => claimRt(dir)).toThrow("已在运行");
    const finding = discover(dir, TOK);
    const cli = runCliOpen(dir, ["--standalone", "--no-open"]);
    const cfgPath = j(dir, "peer", "connection.json");
    const cfg = peerCfg(dir, "test-peer");
    const peer = await startPeer(cfg, { configPath: cfgPath, port: 0, authToken: TOK, runtimeOwner: owner });
    onClean(() => peer.close());
    const found = await finding;
    match(found?.status, { role: "joined", ready: false });
    is(found?.url.origin, peer.url);
    const { stdout } = await cli;
    eq([stdout.includes(peer.url), stdout.includes(TOK)], [true, false]);
    savePeer(cfg, cfgPath);
    expect((await runCliOpen(dir, ["--no-open", "--port", "0"])).stdout).toContain(peer.url);

    const staleDir = tmpDir();
    const staleOwner = StateOwner.acquire(staleDir);
    onClean(() => staleOwner.close());
    const unrelated = await mockHttp({ "*": "ok" });
    const unpublish = staleOwner.publish(unrelated.server.address() as { port: number; address: string; family: string });
    await expect(findHub(staleDir, TOK, 30)).rejects.toThrow("暂未就绪");
    eq([unrelated.requests.length > 0, JSON.stringify(unrelated.requests).includes(TOK)], [true, false]);
    unpublish();
    const wait = findHub(staleDir, TOK, 2_000);
    staleOwner.close();
    is(await wait, undefined);

    const raceDir = tmpDir();
    savePeer(peerCfg(raceDir, "concurrent-open"), j(raceDir, "peer", "connection.json"));
    const spec = cliSpec(raceDir, ["--no-open", "--port", "0"]);
    const attempts = Array.from({ length: 2 }, () => {
      const { child } = spawnTracked(spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["ignore", "pipe", "ignore"] }, "SIGTERM");
      let out = "";
      child.stdout!.on("data", (c) => void (out += String(c)));
      return { child, out: () => out };
    });
    await vi.waitFor(() => expect(attempts.filter((a) => a.child.exitCode === 0)).toHaveLength(1), { timeout: 12_000 });
    const running = await discover(raceDir, TOK);
    match(running?.status, { role: "joined", pid: attempts.find((a) => a.child.exitCode === null)?.child.pid });
    attempts.forEach((a) => eq([a.out().includes(running!.url.origin), a.out().includes(TOK)], [true, false]));
  }, 20_000);
});
