import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Tx } from "@earendil-works/pi-durable";
import type { TicketCardView, TicketRecord } from "@kulo/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { ApnsRelaySender } from "../packages/hub/src/apns-relay-sender.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { createPushOutboundRequester } from "../packages/hub/src/push-outbound-guard.js";
import { bindTicketPushAuthorization } from "../packages/hub/src/push-ticket-authorization.js";
import { PushCoordinator } from "../packages/hub/src/push-wiring.js";
import { workerRelayKey, workerRelayOwnerKey } from "../packages/hub/src/scheduler-relay.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import {
  createPushCoordinatorFixture, makeApnsE2eeKey, makeApnsGrant, makeApnsToken, makeNativePushReg,
  openPushPayload, PUSH_OK_SEND, stubCleanHubEnv,
} from "./helpers/push-harness.js";
import { createGate, registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const relayOrigin = "https://relay.example.test";
const key = makeApnsE2eeKey("phone");
const ticketId = "T-0001";
const marker = "synthetic task summary";

async function fixture() {
  stubCleanHubEnv();
  const { hub, localEnvRoot } = await createHubFixture({ enableLocalEnv: false });
  const fx = await createPushCoordinatorFixture({
    hubId: "hub", on: true, devs: ["phone"], preview: "full", relayOrigin,
    makeReg: () => makeNativePushReg(makeApnsToken(1), { pushRelay: { ...makeApnsGrant("phone"), origin: relayOrigin }, e2ee: key }),
  });
  fx.coord.close();
  const bind = bindTicketPushAuthorization(hub.harness, fx.cm.redact);
  const coordinator = new PushCoordinator({
    apnsRuntime: fx.runtime, channelsRuntime: fx.chRt, privacyTracker: fx.privacy, now: () => fx.clock.now,
    bindTicketPush: bind, subscribe: (listener) => hub.subscribe(listener),
    isHandoverBarrierActive: () => hub.isHandoverBarrierActive, broadcastPushConfigUpdated: vi.fn(),
  });
  registerCleanup(() => coordinator.close());
  const pushed = vi.spyOn(coordinator, "dispatchAlert");
  const topic = await hub.createTopic("P0 push");
  const seed = async (state: TicketCardView["resultDelivery"], waiting = false) => {
    const now = fx.clock.now;
    await hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      const projects = await tx.doc(KuloProjectsDoc);
      projects.projects.demo = {
        id: "demo", name: "Demo", deviceId: "worker", directoryId: "dir", workspaceDir: localEnvRoot,
        revision: 2, grantRevision: 3, notes: "", createdAt: now, updatedAt: now,
      };
      st.topics![topic.id]!.projectId = "demo";
      const t: TicketRecord = {
        id: ticketId, commandId: "p0-push", role: "reader", title: "Review", goal: "Review", scope: "**",
        workerConversationId: 1000, originTopicId: topic.id, originConversationId: topic.conversationId,
        projectId: "demo", directoryId: "dir", projectRevision: 2, grantRevision: 3, envId: "worker",
        workspaceDir: localEnvRoot, createdAt: now, updatedAt: now, runEpoch: 7,
        status: waiting ? "waiting" : "failed",
        latestReport: { state: waiting ? "blocked" : "failed", summary: marker, at: now },
        externalExecution: { binding: { kind: "codex", envId: "worker" }, runId: "run-a" },
      };
      if (waiting) t.waiting = { reason: "user", since: now, detail: "Please confirm" };
      if (state) {
        t.relayOwnerKey = await workerRelayOwnerKey(tx, topic.conversationId);
        t.finalRelay = { runEpoch: t.runEpoch, taskId: 44, key: workerRelayKey(t), state };
        if (state === "pending") t.finalRelayPending = true;
      }
      st.tickets[ticketId] = t;
    }, BG);
    return hub.getCurrentTicketBoard().tickets.find((t) => t.id === ticketId)!;
  };
  const update = async (mutate: (t: TicketRecord, tx: Tx) => unknown) => {
    await hub.harness.commit(async (tx) => { await mutate((await tx.doc(KuloStateDoc)).tickets[ticketId]!, tx); }, BG);
    return hub.getCurrentTicketBoard().tickets.find((t) => t.id === ticketId);
  };
  const drain = async () => { await Promise.all(pushed.mock.results.map((r) => r.value)); };
  return { ...fx, hub, seed, update, drain, pushed, coordinator };
}

it("publishes only after a durable receipt changes from pending to submitted, without waiting for another status update", async () => {
  const f = await fixture();
  const pending = await f.seed("pending");
  expect(pending.resultDelivery).toBe("pending");
  expect(f.pushed).not.toHaveBeenCalled();
  const submitted = await f.update((t) => { t.finalRelay!.state = "submitted"; });
  expect(submitted?.updatedAt).toBe(pending.updatedAt);
  expect(submitted?.resultDelivery).toBe("submitted");
  expect(submitted).not.toHaveProperty("finalRelay");
  await f.update((t) => { delete t.finalRelayPending; });
  await f.drain();
  expect(f.pushed).toHaveBeenCalledTimes(1);
  expect(f.relay.send).toHaveBeenCalledTimes(1);
  expect(openPushPayload(f.wires()[0]!, key)).toMatchObject({ kind: "ticket_failed", b: marker });
  expect(f.modes()).toEqual(["always_offline"]);
  expect(JSON.parse(f.request.mock.calls[0]![0].body).body).toBe(marker);
});

it("keeps withheld reports in task details, excludes inline reports from push, and keeps ordinary foreground questions", async () => {
  const f = await fixture();
  await f.seed("pending");
  const held = await f.update((t) => { t.finalRelay!.state = "withheld"; delete t.finalRelayPending; });
  expect(held?.latestReport).toBeUndefined();
  expect(held?.resultReview?.state).toBe("unread");
  if (held?.resultReview?.state !== "unread") throw new Error("Missing result review key");
  expect((await f.hub.inspectTicketDetail(ticketId, BG, held.resultReview.key)).ticket.latestReport?.summary).toBe(marker);
  await f.update((t) => { t.finalRelay!.state = "inline"; });
  await f.drain();
  expect(f.pushed).not.toHaveBeenCalled();
  expect(f.relay.send).not.toHaveBeenCalled();
  expect(f.request).not.toHaveBeenCalled();
  await f.seed(undefined, true);
  await f.drain();
  expect(f.relay.send).toHaveBeenCalledTimes(1);
  expect(openPushPayload(f.wires()[0]!, key)).toMatchObject({ kind: "ticket_attention", b: "Please confirm" });
  expect(f.modes()).toEqual(["always_offline"]);
});

it.each(["stop", "run", "owner", "grant", "archive", "delete", "replacement", "pausePlan", "cancelPlan", "stopOccurrence"] as const)(
  "rechecks both queued push paths after a %s change, without consuming a badge or trying a fallback", async (change) => {
    const f = await fixture();
    const gate = createGate();
    f.relay.send.mockImplementation(async () => { await gate.promise; return PUSH_OK_SEND; });
    f.request.mockImplementation(async () => { await gate.promise; return { ok: true, status: 200, bodyText: "" }; });
    const busy = ["one", "two"].map((eventId) => f.coordinator.dispatchAlert({
      eventId, category: "reply_completed", collapseId: "hub." + eventId, createdAt: f.clock.now,
      destination: { kind: "topic", hubId: "hub", topicId: "root" },
    }));
    await waitFor(() => f.relay.send.mock.calls.length === 2 && f.request.mock.calls.length === 2, {
      label: "queue occupied", diagnose: () => [f.relay.send.mock.calls.length, f.request.mock.calls.length],
    });
    const native = vi.spyOn(f.runtime, "dispatchAlert");
    const channels = vi.spyOn(f.chRt, "dispatchAlert");
    await f.seed("submitted");
    await waitFor(() => native.mock.calls.length === 1 && channels.mock.calls.length === 1, {
      label: "notification queued", diagnose: () => [native.mock.calls.length, channels.mock.calls.length],
    });
    await f.update(async (t, tx) => {
      if (change === "stop") t.status = "stopped";
      if (change === "run") t.externalExecution!.runId = "run-b";
      if (change === "owner") (await tx.doc(KuloSettingsDoc)).model.defaultModel = "other";
      if (change === "grant") (await tx.doc(KuloProjectsDoc)).projects.demo!.grantRevision++;
      if (change === "pausePlan" || change === "cancelPlan" || change === "stopOccurrence") {
        const reason = change === "pausePlan" ? { pauseReason: "已暂停" } :
          change === "cancelPlan" ? { cancelledAt: f.clock.now } : { stopRequestedAt: f.clock.now };
        t.schedule = { executeAt: t.createdAt, nextRunAt: null, plan: { revision: 2, ...reason } };
      }
      if (change === "archive") (await tx.doc(KuloStateDoc)).topics![t.originTopicId!]!.archived = true;
      if (change === "delete") delete (await tx.doc(KuloStateDoc)).tickets[t.id];
      if (change === "replacement") {
        t.runEpoch++;
        t.finalRelay = { runEpoch: t.runEpoch, taskId: 45, state: "submitted", key: workerRelayKey(t) };
      }
    });
    gate.resolve();
    await Promise.all(busy);
    await f.drain();
    expect(f.relay.send).toHaveBeenCalledTimes(2);
    expect(f.modes()).toEqual(["always_offline", "always_offline"]);
    expect(f.chStore.listViews().some((c) => c.lastErrorCode)).toBe(false);
    expect(f.runtime.store.getDeviceState("phone").pendingBadgeCount).toBe(2);
  },
);

it("stops a channel retry and fallback after the first attempts lose their grant", async () => {
  const f = await fixture();
  const started = createGate(), revoked = createGate();
  f.relay.send.mockImplementationOnce(async () => {
    started.resolve();
    await revoked.promise;
    return { ok: false, status: 403, reason: "RelayRejected" };
  });
  f.request.mockImplementationOnce(async () => {
    await started.promise;
    await f.update(async (_t, tx) => { (await tx.doc(KuloProjectsDoc)).needsAuthorization.demo = true; });
    revoked.resolve();
    return { ok: true, status: 503, bodyText: "" };
  });
  await f.seed("submitted", true);
  await f.drain();
  expect(f.relay.send).toHaveBeenCalledTimes(1);
  expect(openPushPayload(f.wires()[0]!, key)).toMatchObject({ kind: "ticket_attention", b: marker });
  expect(f.modes()).toEqual(["always_offline"]);
  expect(f.chStore.listViews().find((c) => c.triggerMode === "fallback_when_no_apns")?.lastErrorCode).toBeUndefined();
});

it("rechecks grants between APNs retries and before writing a channel request to a connected socket", async () => {
  stubEnv({ NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" });
  const f = await fixture();
  const receiver = await createMockHttpServer({
    "/v1/push": { status: 503, body: { ok: false, code: "temporarily_busy" } },
    "/hook": { status: 200, body: "ok" },
  });
  const sender = new ApnsRelaySender({
    now: () => f.clock.now, endpointOverride: receiver.origin, allowInsecureEndpointForTest: true,
    sleep: async () => { await f.update(async (_t, tx) => { (await tx.doc(KuloProjectsDoc)).needsAuthorization.demo = true; }); },
  });
  registerCleanup(() => sender.close());
  f.relay.send.mockImplementation((input) => sender.send(input));
  await f.seed("submitted");
  await f.drain();
  expect(receiver.requests.map((r) => r.pathname)).toEqual(["/v1/push"]);
  expect(f.modes()).toEqual(["always_offline"]);
  const authorize = f.request.mock.calls[0]![2]!;
  expect(await authorize()).toBe(false);
  const send = createPushOutboundRequester({ getForbiddenSelfPorts: () => new Set() });
  const req = { ...f.request.mock.calls[0]![0], url: receiver.origin + "/hook" };
  await expect(send(req, undefined, authorize)).resolves.toMatchObject({ ok: false, code: "outbound_blocked" });
  expect(receiver.requests).toHaveLength(1);
  await expect(send(req, undefined, async () => true)).resolves.toMatchObject({ ok: true });
  expect(receiver.requests.map((r) => r.pathname)).toEqual(["/v1/push", "/hook"]);
});
