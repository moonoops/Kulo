import { once } from "node:events";
import { createPinnedWebSocket } from "@kulo/env";
import type { ClientHttpCommand, ClientHttpCommandSuccess, ClientHttpError, ClientToHubMessage, HubToClientMessage } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchClientCommand } from "../packages/hub/src/http/client-commands.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

type Fixture = Awaited<ReturnType<typeof openWatchTestHub>>;
type Ack = Extract<HubToClientMessage, { type: "hub.ack" }>;
type ErrorFrame = Extract<HubToClientMessage, { type: "hub.error" }>;
const endpoint = "/api/client/commands";
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});

async function setup(enableLocalEnv = false) {
  const f = await openWatchTestHub({ enableLocalEnv });
  cleanup.push(f.close);
  return f;
}

async function submit(f: Fixture, message: ClientHttpCommand, path = endpoint): Promise<ClientHttpCommandSuccess> {
  const response = await f.request(path, "POST", message);
  expect(response.status, JSON.parse(response.data).code).toBe(200);
  return JSON.parse(response.data) as ClientHttpCommandSuccess;
}

async function reject(f: Fixture, message: unknown, status: number, token?: string): Promise<ClientHttpError> {
  const response = await f.request(endpoint, "POST", message, token);
  expect(response.status).toBe(status);
  const parsed = JSON.parse(response.data) as ClientHttpError;
  expect(parsed.error).toEqual(parsed.message);
  expect(parsed.code).toBeTypeOf("string");
  return parsed;
}

async function watchSocket(f: Fixture) {
  const url = new URL("/ws/client", f.origin);
  url.protocol = "wss:";
  const ws = createPinnedWebSocket(url, {
    expectedSpkiSHA256: f.watch.spkiSHA256, headers: { authorization: `Bearer ${f.watch.clientToken}` },
  });
  const frames: HubToClientMessage[] = [];
  ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await once(ws, "open");
  cleanup.push(async () => {
    if (ws.readyState === ws.CLOSED) return;
    const closed = once(ws, "close");
    ws.close();
    await closed;
  });
  await vi.waitFor(() => expect(frames.some(frame => frame.type === "hub.snapshot")).toBe(true), { timeout: 5000 });
  return async (msg: ClientToHubMessage) => {
    const offset = frames.length;
    ws.send(JSON.stringify(msg));
    const id = "commandId" in msg ? msg.commandId : "requestId" in msg ? msg.requestId : undefined;
    return vi.waitUntil(() => frames.slice(offset).find((frame): frame is Ack | ErrorFrame =>
      (frame.type === "hub.ack" || frame.type === "hub.error") && (frame.requestId === id || frame.commandId === id)),
    { timeout: 4000, interval: 10 });
  };
}

it("rechecks a paired principal before a delayed command can read state or start work", async () => {
  const hub = { isHandoverBarrierActive: false, hasSubmittedRequest: vi.fn(), deliverClientMessage: vi.fn() };
  const devices = { isLocalPrincipal: () => false, isActivePairedPrincipal: () => false, chatMessageSource: vi.fn() };
  const session = { principalId: "revoked", sourceDeviceKnown: true, selectedTopic: "root",
    selectTopic: vi.fn(), syncState: vi.fn(), onPresence: vi.fn() };
  for (const message of [{ type: "state.sync" }, { type: "chat.send", content: "stale" }] as const) {
    await expect(dispatchClientCommand(hub, devices, session, message)).rejects.toMatchObject({ status: 403 });
  }
  expect(session.syncState).not.toHaveBeenCalled();
  expect(hub.deliverClientMessage).not.toHaveBeenCalled();
});

describe.skipIf(!hasWatchTestConnector)("paired Watch HTTPS client commands", () => {
  it("returns a correlated probe and identity-bound snapshot; topic selection stays scoped to this request", async () => {
    const f = await setup();
    const probe = await submit(f, { type: "state.sync", requestId: "capability" });
    expect(probe.ack).toEqual({ type: "hub.ack", action: "state.sync", requestId: "capability", topicId: "root" });
    expect(probe.snapshot).toMatchObject({ type: "hub.snapshot", activeTopicId: "root",
      deliveryIdentity: { hubId: f.watch.hubId, principalId: f.watch.deviceId } });
    expect(probe.events).toEqual([probe.snapshot, probe.ack]);

    const topic = await f.hub.createTopic("Watch selection");
    const selected = await submit(f, { type: "topic.select", topicId: topic.id, selectionVersion: 4, requestId: "choose" });
    expect(selected.snapshot).toMatchObject({ activeTopicId: topic.id, activeConversationId: topic.conversationId, selectionVersion: 4 });
    expect(selected.events).toEqual([selected.snapshot, selected.ack]);
    const sync = await submit(f, { type: "state.sync" });
    expect(sync.snapshot?.activeTopicId).toBe("root");
    expect(await reject(f, { type: "topic.select", topicId: "missing", requestId: "bad-topic" }, 404))
      .toMatchObject({ code: "topic_not_found", topicId: "missing", requestId: "bad-topic", retryable: false });
    expect(await reject(f, { type: "topic.select", topicId: topic.id, selectionVersion: -1 }, 400))
      .toMatchObject({ code: "invalid_topic_selection" });
  });

  it("keeps the probe within the Watch reader limit, including when the snapshot alone exceeds 8 MiB", async () => {
    const f = await setup();
    const full = f.hub.getFullClientSnapshot.bind(f.hub);
    const length = 4400 * 1024;
    const getSnapshot = vi.spyOn(f.hub, "getFullClientSnapshot");
    const withTitle = (bytes: number) => getSnapshot.mockImplementationOnce(async (...args) => {
      const snapshot = await full(...args);
      return { ...snapshot, topics: [{ ...snapshot.topics[0]!, title: "x".repeat(bytes) }] };
    });
    withTitle(length);
    const result = await f.request(endpoint, "POST", { type: "state.sync", requestId: "large" });
    expect(result.status).toBe(200);
    expect(Buffer.byteLength(result.data)).toBeLessThan(8 * 1024 * 1024);
    const response = JSON.parse(result.data) as ClientHttpCommandSuccess;
    expect(Object.hasOwn(response, "snapshot")).toBe(false);
    expect(response.events[0]?.type === "hub.snapshot" && response.events[0].topics[0]?.title.length).toBe(length);
    expect(response.events[1]).toEqual(response.ack);
    withTitle(8 * 1024 * 1024);
    const oversized = await submit(f, { type: "state.sync", requestId: "oversized" });
    expect(oversized).toEqual({ ok: true, ack: oversized.ack, events: [oversized.ack] });
    expect(oversized.ack).toMatchObject({ action: "state.sync", requestId: "oversized" });
  });

  it("replays a chat delivery across WSS and HTTPS, rejects a changed intent, sender or conversation, and aborts", async () => {
    const f = await setup();
    const socket = await watchSocket(f);
    const chat = { type: "chat.send", content: "Watch message", topicId: "root", requestId: "watch-chat",
      expectedConversationId: Number(f.hub.rootConversation.id) } as const;
    const first = await submit(f, chat);
    expect(first.ack).toMatchObject({ type: "hub.ack", action: "chat.send", requestId: chat.requestId,
      conversationId: chat.expectedConversationId, submissionId: expect.any(Number), delivery: expect.stringMatching(/^(accepted|queued)$/) });
    expect(first.events).toEqual([first.ack]);
    expect(await socket(chat)).toEqual({ ...first.ack, deduplicated: true });
    expect((await submit(f, chat)).ack).toEqual({ ...first.ack, deduplicated: true });
    const conflict = await reject(f, { ...chat, content: "changed" }, 409);
    const { error: _message, ...wsConflict } = conflict;
    expect(await socket({ ...chat, content: "changed" })).toEqual(wsConflict);
    expect(conflict).toMatchObject({ action: "chat.send", requestId: chat.requestId, code: "request_intent_conflict", retryable: false });
    expect(await reject(f, chat, 409, f.phone.clientToken)).toMatchObject({ code: "request_intent_conflict" });
    expect(await reject(f, { ...chat, requestId: "stale", expectedConversationId: chat.expectedConversationId + 90 }, 409))
      .toMatchObject({ code: "root_conversation_rotated", retryable: false });
    const { snapshot } = await submit(f, { type: "state.sync", requestId: "after-chat" });
    expect(snapshot?.messages.filter(row => row.requestId === chat.requestId && row.role === "user"))
      .toEqual([expect.objectContaining({ text: chat.content, sourceDeviceKind: "watchos" })]);
    const abort = { type: "chat.abort", requestId: "watch-abort", topicId: "root", expectedConversationId: chat.expectedConversationId } as const;
    expect((await submit(f, abort)).ack).toMatchObject({ action: abort.type, conversationId: chat.expectedConversationId });
    expect(await socket(abort)).toMatchObject({ action: abort.type, deduplicated: true });
  });

  it("shares ticket steering and closure receipts after switching transports", async () => {
    const f = await setup(true);
    const socket = await watchSocket(f);
    const ticket = await f.hub.dispatchTicket({ commandId: "watch-dispatch", title: "Watch ticket", goal: "Wait for instructions",
      scope: f.hub.config.localEnvRoot ?? f.hub.config.stateDir, role: "coder", executeAt: new Date(Date.now() + 86400_000).toISOString() });
    await vi.waitFor(async () => expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.waiting?.reason).toBe("time"), { timeout: 5000 });
    const steer = { type: "ticket.steer", ticketId: ticket.id, text: "Follow the updated instructions", commandId: "watch-steer" } as const;
    const first = await socket(steer);
    expect(first).toMatchObject({ type: "hub.ack", action: steer.type, ticketId: ticket.id, commandId: steer.commandId });
    const after = await f.hub.inspectTicketDetail(ticket.id);
    expect((await submit(f, steer)).ack).toEqual({ ...first, deduplicated: true });
    expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.runEpoch).toBe(after.ticket.runEpoch);
    expect(await reject(f, { ...steer, text: "changed" }, 409)).toMatchObject({ code: "request_intent_conflict" });
    expect(await socket({ type: "ticket.stop", ticketId: ticket.id, commandId: "ws-only-stop" }))
      .toMatchObject({ type: "hub.ack", action: "ticket.stop" });
    const close = { type: "ticket.close", ticketId: ticket.id, kind: "obsolete", reason: "Done", commandId: "watch-close" } as const;
    const closed = await submit(f, close);
    expect(closed.ack).toMatchObject({ action: close.type, commandId: close.commandId });
    expect(await socket(close)).toEqual({ ...closed.ack, deduplicated: true });
    expect((await f.hub.inspectTicketDetail(ticket.id)).ticket.status).toBe("closed");
  });

  it("applies the same handover and validation rules, and excludes WS-only commands", async () => {
    const f = await setup();
    const presence = { type: "client.presence", state: "foreground", activeTopicId: "root", seq: 1, requestId: "presence" } as const;
    expect((await submit(f, presence)).ack).toMatchObject({ action: presence.type, requestId: "presence" });
    expect(await reject(f, { ...presence, state: "other" }, 400)).toMatchObject({ code: "invalid_presence", retryable: false });
    expect(await reject(f, { type: "chat.send", content: "bad target", targetDeviceId: 9 }, 400)).toMatchObject({ code: "invalid_device_target" });
    expect(await reject(f, { type: "settings.assistant.send", content: "hi", requestId: "ws-only" }, 400))
      .toMatchObject({ code: "unsupported_action", action: "settings.assistant.send", requestId: "ws-only" });
    expect(await reject(f, [], 400)).toMatchObject({ code: "invalid_message" });
    f.hub.beginHandoverBarrier();
    try {
      expect((await submit(f, { type: "state.sync", requestId: "still-readable" })).ack).toMatchObject({ requestId: "still-readable" });
      expect((await submit(f, { type: "chat.abort", requestId: "still-stoppable" })).ack).toMatchObject({ requestId: "still-stoppable" });
      expect(await reject(f, { type: "chat.send", content: "pending", requestId: "retry-after-handover" }, 503))
        .toMatchObject({ code: "cluster_handover_in_progress", retryable: true });
    } finally { f.hub.releaseHandoverBarrier(); }
  });
});
