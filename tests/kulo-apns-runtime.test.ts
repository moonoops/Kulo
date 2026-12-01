import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApnsAlertPayloadSchema, ApnsLiveActivityStartPayloadSchema, ApnsLiveActivityUpdatePayloadSchema,
  ApnsLiveActivityEndPayloadSchema, ApnsSilentBackgroundPayloadSchema, notificationCollapseId,
  type MainSessionNotificationEvent, type MobilePushRegisterRequest, type TopicSummary,
  type TicketCardView,
} from "@kulo/protocol";
import { createApnsRuntime, type ApnsRuntimeOptions } from "../packages/hub/src/apns-runtime.js";
import type { ApnsCredentials, ApnsSendRequest, ApnsSendResult } from "../packages/hub/src/apns-sender.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";

const epoch = 1_796_112_000_000;
const standardToken = "12".repeat(32);
const secondToken = "34".repeat(32);
const startToken = "56".repeat(32);
const liveToken = "78".repeat(32);
const replacement = "9a".repeat(32);
const watchToken = "bc".repeat(32);
const watchBundle = "io.kulo.app.watchkitapp";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function ticket(id: string, status: TicketCardView["status"], extra: Partial<TicketCardView> = {}): TicketCardView {
  return { id, title: "Release review", role: "worker", roleLabel: "Worker", status,
    envId: "local", workspaceDir: "/work", createdAt: epoch, updatedAt: epoch, ...extra };
}
function topic(id: string, extra: Partial<TopicSummary> = {}): TopicSummary {
  return { id, conversationId: 1, title: "Design review", createdAt: epoch, updatedAt: epoch, ...extra };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(fulfill => { resolve = fulfill; });
  return { promise, resolve };
}

async function harness(init: { tickets?: TicketCardView[]; topics?: TopicSummary[]; sharesBadgeOwner?: ApnsRuntimeOptions["sharesBadgeOwner"] } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-runtime-apns-"));
  cleanup.push(() => fs.rmSync(stateDir, { force: true, recursive: true }));
  const vault = new Map<string, Record<string, string>>();
  const sender = {
    send: vi.fn(async (_credentials: ApnsCredentials, _request: ApnsSendRequest): Promise<ApnsSendResult> => ({ ok: true, status: 200 })),
    rotate: vi.fn(), close: vi.fn(),
  };
  const remember = new Set<string>(["private-placeholder"]);
  const registeredIds = new Set(["phone", "tablet"]);
  const identities = new Map<string, { platform: "ios" | "watchos"; companionDeviceId?: string }>([
    ["phone", { platform: "ios" }], ["tablet", { platform: "ios" }],
  ]);
  const clock = { now: epoch, barrier: false, ticketBoard: init.tickets ?? [], topicList: init.topics ?? [] };
  const mobileIdentity = (id: string) => registeredIds.has(id) ? identities.get(id) : undefined;
  const mobilePresence = new MobilePresenceRegistry(mobileIdentity, () => [...registeredIds], () => clock.now);
  const devices = {
    enabled: true, isMobilePrincipal: (id: string) => registeredIds.has(id), mobileIdentity, mobilePresence,
    chatMessageSource: (id: string) => ({ name: id === "phone" ? "My iPhone" : "My iPad" }),
  };
  const onPersist = vi.fn(), unsubscribe = vi.fn();
  let events!: Parameters<ApnsRuntimeOptions["subscribe"]>[0];
  const runtime = createApnsRuntime({
    stateDir, hubId: "studio", devices, sender, now: () => clock.now, isHandoverBarrierActive: () => clock.barrier,
    sharesBadgeOwner: init.sharesBadgeOwner,
    onPersist, getSettings: () => ({ blocks: { presentation: { value: { agentName: "Studio agent" } } } }),
    connectionManager: {
      localVault: { async ready() { return { available: true }; }, async get(ref) { return vault.get(ref); },
        async set(ref, value) { vault.set(ref, value); }, async delete(ref) { vault.delete(ref); } },
      rememberSecrets: values => values.forEach(value => remember.add(value)),
      redact: text => Array.from(remember).reduce((str, value) => value ? str.replaceAll(value, "[hidden]") : str, text),
    },
    getCurrentTicketBoard: () => ({ tickets: clock.ticketBoard }), listTopics: async () => clock.topicList,
    subscribe: handler => { events = handler; return unsubscribe; },
  });
  cleanup.push(() => runtime.close());
  await runtime.ready;
  const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  await runtime.store.saveConfig({ enabled: true, keyId: "ABC1234567", teamId: "TEAM123456", bundleId: "io.kulo.app", privateKeyPem: pem });
  const register = (id = "phone", patch: Partial<MobilePushRegisterRequest> = {}) => runtime.store.registerDevice(id, {
    apnsToken: id === "phone" ? standardToken : secondToken, bundleId: "io.kulo.app", locale: "en", environment: "sandbox", ...patch,
  });
  register();
  const registerWatch = (id = "watch", apnsToken = watchToken, companionDeviceId = "phone") => {
    registeredIds.add(id);
    identities.set(id, { platform: "watchos", companionDeviceId });
    return register(id, { apnsToken, bundleId: watchBundle });
  };
  let n = 0;
  const notify = (extra: Partial<MainSessionNotificationEvent> = {}) => events.onNotification({
    id: "event-" + ++n, kind: "reply_completed", topicId: "design",
    topicTitle: "Design private-placeholder", summary: "Reply private-placeholder", createdAt: clock.now, ...extra,
  });
  const cards = (...upsert: TicketCardView[]) => events.onTicketDelta({ upsert, removed: [] });
  const requests = () => sender.send.mock.calls.map(call => call[1]);
  const alerts = () => requests().flatMap(({ payload }) => "kulo" in payload && payload.kulo.kind !== "sync_hint" ? [ApnsAlertPayloadSchema.parse(payload)] : []);
  return { runtime, store: runtime.store, sender, register, clock, notify, cards, requests, alerts,
    events, devices, onPersist, stateDir, unsubscribe, registeredIds, identities, mobilePresence, registerWatch };
}

function bindToken(h: Awaited<ReturnType<typeof harness>>, kind: "device" | "start" | "activity") {
  const token = kind === "activity" ? liveToken : kind === "start" ? startToken : standardToken;
  const register = () => kind === "activity"
    ? h.store.registerLiveActivity("phone", { activityId: "act", ticketId: "task", pushToken: token, environment: "sandbox" })
    : h.register("phone", { pushToStartToken: startToken });
  const record = () => kind === "activity" ? h.store.getDevice("phone")?.liveActivities.task : h.store.getDevice("phone");
  register();
  let sequence = 0;
  const send = () => {
    if (kind === "device") return h.runtime.sendTestPush({ deviceId: "phone" });
    sequence++;
    if (kind === "activity") h.cards(ticket("task", "running", { userSummary: "Update " + sequence }));
    else h.cards(ticket("task-" + sequence, "blocked"));
    return nextTurn();
  };
  return { token, register, record, send };
}

describe("Hub push routing", () => {
  it("requires a fresh open foreground socket, never resets on dial, and ignores stale presence sequences", async () => {
    const h = await harness();
    const mobile = { readyState: 1 }, second = { readyState: 1 };
    h.store.updateDeviceState("phone", { pendingBadgeCount: 3 });
    h.runtime.onSocketOpen(mobile, "phone");
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    h.runtime.onSocketOpen(second, "phone", "foreground");
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(3);
    h.notify();
    expect(h.requests()).toHaveLength(0);
    h.notify({ kind: "assistant_alert", breakthroughForeground: true, urgency: "critical" });
    await nextTurn();
    expect(h.alerts()[0]?.aps).toMatchObject({ badge: 4, "interruption-level": "time-sensitive" });
    h.runtime.onClientPresence(second, "background", undefined, 8);
    h.runtime.onClientPresence(second, "foreground", "design", 7);
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(4);
    h.runtime.onClientPresence(mobile, "foreground", "design", 0);
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(0);
    h.clock.now += 14_999;
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(true);
    h.clock.now += 1;
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    h.notify();
    await nextTurn();
    h.runtime.onSocketActivity(mobile);
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(true);
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(1);
    mobile.readyState = 2;
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    h.runtime.onSocketClose(second);
    expect(h.runtime.isDeviceOnline("phone")).toBe(false);
    for (const args of [["hidden"], ["foreground", "two/segments"], ["background", null], ["foreground", undefined, -1],
      ["background", undefined, 1.25]]) {
      expect(() => h.runtime.onClientPresence(mobile, args[0], args[1], args[2])).toThrowError(expect.objectContaining({ code: "invalid_presence", status: 400 }));
    }
  });

  it("routes every main-session category with passive destinations, shared IDs, and volatile-only badges and diagnostics", async () => {
    const h = await harness();
    h.onPersist.mockClear();
    h.store.updateDeviceState("phone", { pendingBadgeCount: 97 });
    for (const kind of ["reply_completed", "attention_required", "run_failed", "assistant_alert"] as const) {
      h.notify({ kind, id: "notice-" + kind, urgency: kind === "assistant_alert" ? "high" : "normal" });
    }
    await nextTurn();
    expect(h.alerts().map(p => p.aps.badge)).toEqual([98, 99, 99, 99]);
    expect(h.alerts().map(p => p.aps["interruption-level"])).toEqual(["active", "time-sensitive", "active", "time-sensitive"]);
    for (const request of h.requests()) {
      const payload = ApnsAlertPayloadSchema.parse(request.payload);
      expect(payload.kulo.destination).toEqual({ kind: "topic", topicId: "design", hubId: "studio" });
      expect(request.collapseId).toBe(payload.kulo.collapseId);
      expect(request.collapseId).toBe(notificationCollapseId("hub", payload.kulo.notificationId));
      expect(payload.aps.alert).toMatchObject({ title: "Studio agent", subtitle: "Design [hidden]" });
      expect(payload.aps.alert.body).not.toContain("Reply");
    }
    expect(h.onPersist).not.toHaveBeenCalled();
    const state = JSON.parse(fs.readFileSync(path.join(h.stateDir, "cache/apns-runtime-state.json"), "utf8"));
    expect(state.devices.phone).toMatchObject({ pendingBadgeCount: 99, lastSuccessAt: epoch });
    const registry = fs.readFileSync(path.join(h.stateDir, "apns-devices.json"), "utf8");
    expect(registry).not.toMatch(/pendingBadgeCount|lastSuccessAt|consecutiveBadTokenErrors/);
  });

  it("applies preview changes to alerts and never exports health output, including unlabeled tool-derived values", async () => {
    const h = await harness();
    await h.store.saveConfig({ contentPreview: "none" });
    h.notify();
    await nextTurn();
    expect(h.alerts().at(-1)?.aps.alert).toEqual({ title: "Kulo", body: "You have a new notification." });
    await h.store.saveConfig({ contentPreview: "full" });
    h.notify();
    await nextTurn();
    expect(h.alerts().at(-1)?.aps.alert.body).toBe("Reply [hidden]");
    h.notify({ summary: "Your heart rate was 74 BPM." });
    await nextTurn();
    expect(h.alerts().at(-1)?.aps.alert).toEqual({ title: "Kulo", body: "You have a new notification." });
    h.events.onTopicView("design", [{ id: 1, role: "assistant", text: "", toolCalls: [{
      id: "call-1", name: "kulo_apple_health", argsSummary: "summary", result: { text: "61.73", isError: false },
    }] }], { busy: false, queuedCount: 0, activeTools: [] });
    h.notify({ topicTitle: "61.73", summary: "Your result was 61.73." });
    h.register("phone", { supportsLiveActivities: true, pushToStartToken: startToken });
    h.cards(ticket("private-task", "blocked", { title: "61.73", originTopicId: "design" }));
    await nextTurn();
    expect(h.requests().some(r => "event" in r.payload.aps)).toBe(true);
    expect(JSON.stringify(h.requests().slice(-3).map(request => request.payload))).not.toContain("61.73");
    h.notify({ topicId: "other", summary: "📱界".repeat(2500) });
    await nextTurn();
    const payload = h.alerts().at(-1)!;
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(4096);
    expect(payload.aps.alert.body.endsWith("…")).toBe(true);
  });

  it("honors the handover fence, pairing, app bundle, muting, and event freshness", async () => {
    const h = await harness();
    h.clock.barrier = true; h.notify();
    h.clock.barrier = false; h.devices.enabled = false; h.notify();
    h.devices.enabled = true;
    h.notify({ createdAt: epoch - 300_001 });
    h.register("phone", { mutedCategories: ["reply_completed"] }); h.notify();
    h.register("phone", { bundleId: "wrong.bundle" }); h.notify();
    h.register("phone", { mutedCategories: [] });
    h.registeredIds.delete("phone"); h.notify();
    expect(h.requests()).toHaveLength(0);
    h.registeredIds.add("phone");
    h.notify();
    await nextTurn();
    expect(h.requests()).toHaveLength(1);
    h.runtime.onDeviceRemoved("phone");
    expect(h.store.getDevice("phone")).toBeUndefined();
    h.notify();
    expect(h.requests()).toHaveLength(1);
  });

  it("recognizes natural-language measurements on alerts and activities while preserving ordinary task steps in full previews", async () => {
    const h = await harness();
    await h.store.saveConfig({ contentPreview: "full" });
    h.events.onTopics([topic("design", { title: "Deployment steps", lastMessagePreview: "The next step is a rebuild." })]);
    h.notify({ summary: "The next step is a rebuild. Review the deployment steps." });
    await nextTurn();
    expect(h.alerts().at(-1)?.aps.alert.body).toBe("The next step is a rebuild. Review the deployment steps.");
    const samples = ["Your weight today is 72.4 kg and your oxygen saturation is 96%.", "You walked 12,340 steps.",
      "Steps: 16,000", "Resting pulse was 68.", "你的呼吸率是每分钟 16 次", "Your standing minutes averaged 21."];
    for (const summary of samples) h.notify({ summary });
    await nextTurn();
    for (const alert of h.alerts().slice(1)) expect(alert.aps.alert).toEqual({ title: "Kulo", body: "You have a new notification." });
    h.register("phone", { pushToStartToken: startToken });
    h.cards(ticket("metrics", "blocked", { title: samples[0] }));
    await nextTurn();
    h.store.registerLiveActivity("phone", { activityId: "act", ticketId: "metrics", pushToken: liveToken, environment: "sandbox" });
    h.cards(ticket("metrics", "running", { userSummary: "The result was 72.4." }));
    await nextTurn();
    h.cards(ticket("metrics", "ready", { userSummary: "Confirmed 72.4." }));
    await nextTurn();
    const activities = h.requests().filter(request => "event" in request.payload.aps).map(request => request.payload);
    expect(activities).toHaveLength(3);
    expect(JSON.stringify(activities)).not.toMatch(/72\.4|96%/);
  });

  it("isolates a load failure and makes a successful reload visible to subsequent routes", async () => {
    const h = await harness(), file = path.join(h.stateDir, "apns-config.json");
    const saved = fs.readFileSync(file);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fs.writeFileSync(file, "{bad input");
      const failing = h.runtime.reloadFromDisk();
      expect(h.runtime.ready).toBe(failing);
      await nextTurn();
      await expect(failing).rejects.toThrow();
      expect(warning).toHaveBeenCalledWith("APNs state could not be loaded.");
      fs.writeFileSync(file, saved);
      expect(h.runtime.reloadFromDisk()).toBe(h.runtime.ready);
      await h.runtime.ready;
      expect((await h.runtime.sendTestPush({})).results[0]?.ok).toBe(true);
    } finally { warning.mockRestore(); }
  });

  it("seeds topics and tickets without startup pushes, deduplicates a situation for five minutes, and reseeds on promotion", async () => {
    const h = await harness({ topics: [topic("old", { origin: "proactive" })], tickets: [ticket("old-task", "blocked")] });
    h.events.onTopics([topic("old", { origin: "proactive" }), topic("gone", { origin: "proactive", deletedAt: epoch })]);
    h.cards(ticket("old-task", "blocked"));
    h.notify({ id: "once", kind: "assistant_alert", dedupeKey: "situation:release" });
    h.events.onTopics([topic("new", { origin: "proactive", situationId: "release" })]);
    h.notify({ id: "once", kind: "assistant_alert" });
    await nextTurn();
    expect(h.alerts().map(p => p.kulo.kind)).toEqual(["assistant_alert"]);
    h.clock.now += 300_001;
    h.events.onTopics([topic("fresh", { origin: "proactive", situationId: "release", createdAt: h.clock.now })]);
    await nextTurn();
    expect(h.alerts().at(-1)?.kulo).toMatchObject({ kind: "proactive_topic", destination: { topicId: "fresh" } });
    const generation = h.store.credentialGeneration;
    h.clock.topicList = [topic("replicated", { origin: "proactive" })];
    h.clock.ticketBoard = [ticket("replicated-task", "blocked")];
    await h.runtime.reloadFromDisk();
    h.events.onTopics(h.clock.topicList); h.cards(...h.clock.ticketBoard);
    await nextTurn();
    expect(h.store.credentialGeneration).toBeGreaterThan(generation);
    expect(h.alerts()).toHaveLength(2);
  });

  it("starts activities only on attention transitions, updates existing tokens, and ends them on terminal status", async () => {
    const h = await harness({ tickets: [ticket("seed", "blocked")] });
    h.register("phone", { supportsLiveActivities: true, pushToStartToken: startToken });
    h.cards(ticket("seed", "blocked"), ticket("task", "running"), ticket("other", "waiting", { waiting: { since: epoch, reason: "time" } }));
    expect(h.requests()).toHaveLength(0);
    h.cards(ticket("task", "waiting", { waiting: { since: epoch, reason: "user", detail: "private-placeholder" } }));
    await nextTurn();
    const start = h.requests().find(r => r.token === startToken)!;
    expect(ApnsLiveActivityStartPayloadSchema.parse(start.payload).aps).toMatchObject({
      event: "start", "attributes-type": "KuloTaskActivityAttributes", attributes: { hubId: "studio", ticketId: "task" },
      "content-state": { needsAttention: true, summary: "A task needs your attention." },
    });
    expect(h.alerts()[0]?.kulo).toMatchObject({ kind: "ticket_attention", collapseId: notificationCollapseId("blocked", "task"),
      destination: { kind: "task", ticketId: "task", hubId: "studio" } });
    h.store.registerLiveActivity("phone", { ticketId: "task", activityId: "act", pushToken: liveToken, environment: "production" });
    h.cards(ticket("task", "running"));
    await nextTurn();
    expect(ApnsLiveActivityUpdatePayloadSchema.parse(h.requests().at(-1)!.payload).aps["content-state"].needsAttention).toBe(false);
    h.cards(ticket("task", "blocked"));
    await nextTurn();
    const attention = h.requests().at(-1)!;
    expect(attention.environment).toBe("production");
    expect(ApnsLiveActivityUpdatePayloadSchema.parse(attention.payload).aps["content-state"].needsAttention).toBe(true);
    h.cards(ticket("task", "failed", { recovery: { state: "recovering", attempts: 1, startedAt: epoch, deadlineAt: epoch + 100 } }));
    await nextTurn();
    expect(h.alerts().filter(a => a.kulo.kind === "ticket_failed")).toHaveLength(0);
    h.cards(ticket("task", "failed", { recovery: { state: "exhausted", attempts: 2, startedAt: epoch, deadlineAt: epoch + 100 } }));
    await nextTurn();
    expect(h.alerts().at(-1)?.kulo.kind).toBe("ticket_failed");
    expect(ApnsLiveActivityEndPayloadSchema.parse(h.requests().at(-1)!.payload).aps.event).toBe("end");
    expect(h.store.getDevice("phone")?.liveActivities.task).toBeUndefined();
    expect(h.requests().filter(r => r.token === startToken)).toHaveLength(1);
  });

  it("ends background activities for removed tickets, including private and unknown tickets", async () => {
    const h = await harness({ tickets: [
      ticket("known", "running", { userSummary: "Review ready." }),
      ticket("sensitive", "running", { title: "Heart rate", userSummary: "74 BPM" }),
    ] });
    await h.store.saveConfig({ contentPreview: "full" });
    h.cards(ticket("sensitive", "running", { title: "Measurement 61.73", userSummary: "Result 61.73" }));
    h.register("phone", { pushToStartToken: startToken });
    h.register("tablet");
    const activities = [["known", liveToken], ["sensitive", replacement], ["unknown", secondToken]] as const;
    for (const [ticketId, pushToken] of activities) {
      h.store.registerLiveActivity("phone", { ticketId, activityId: ticketId, pushToken, environment: "production" });
    }
    h.store.registerLiveActivity("tablet", { ticketId: "known", activityId: "fg", pushToken: startToken, environment: "sandbox" });
    h.clock.now += 360_000;
    h.runtime.onSocketOpen({ readyState: 1 }, "tablet", "foreground");
    h.events.onTicketDelta({ upsert: [], removed: ["known", "sensitive", "unknown", "without-activity"] });
    await nextTurn();

    const timestamp = Math.floor(h.clock.now / 1000);
    expect(h.requests()).toHaveLength(activities.length);
    for (const [ticketId, token] of activities) {
      const request = h.requests().find(req => req.token === token)!;
      expect(request).toMatchObject({ environment: "production", collapseId: notificationCollapseId("hub", "activity." + ticketId) });
      const { aps } = ApnsLiveActivityEndPayloadSchema.parse(request.payload);
      expect(aps).toMatchObject({ event: "end", timestamp, "dismissal-date": timestamp + 300,
        "content-state": { status: "Closed", needsAttention: false } });
      if (ticketId === "sensitive") expect(aps["content-state"].summary).toBe("You have a new notification.");
      expect(JSON.stringify(aps)).not.toMatch(/Release review|Review ready|heart rate|74 BPM|61\.73/i);
      expect(h.store.getDevice("phone")?.liveActivities[ticketId]).toBeUndefined();
    }
    expect(h.store.getDevice("tablet")?.liveActivities.known?.activityId).toBe("fg");
  });

  it.each(["none", "title"] as const)("supersedes a queued update on removal and honors %s previews", async contentPreview => {
    const h = await harness();
    await h.store.saveConfig({ contentPreview });
    h.store.registerLiveActivity("phone", { ticketId: "task", activityId: "act", pushToken: liveToken, environment: "sandbox" });
    const first = deferred<ApnsSendResult>();
    h.sender.send.mockImplementationOnce(() => first.promise);
    h.cards(ticket("task", "running", { userSummary: "Earlier draft." }));
    h.cards(ticket("task", "running", { userSummary: "Confidential revision." }));
    h.events.onTicketDelta({ upsert: [], removed: ["task"] });
    expect(h.requests()).toHaveLength(1);
    first.resolve({ ok: true, status: 200 });
    await nextTurn();
    expect(h.requests()).toHaveLength(2);
    const [update, end] = h.requests();
    expect(end!.collapseId).toBe(update!.collapseId);
    const { aps } = ApnsLiveActivityEndPayloadSchema.parse(end!.payload);
    expect(aps["content-state"].summary).not.toMatch(/Release review|draft|revision/i);
    expect(h.store.getDevice("phone")?.liveActivities.task).toBeUndefined();
  });

  it("sends content-free badge sync hints after explicit foreground clears and throttles each destination", async () => {
    const h = await harness({ sharesBadgeOwner: (source, target) => source === "phone" && target === "tablet" });
    h.register("tablet");
    const ws = { readyState: 1 };
    h.notify(); await nextTurn();
    h.runtime.onSocketOpen(ws, "phone", "foreground");
    expect(h.requests()).toHaveLength(2);
    h.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    const hint = h.requests().at(-1)!;
    expect(hint.token).toBe(secondToken);
    expect(ApnsSilentBackgroundPayloadSchema.parse(hint.payload)).toEqual({
      aps: { "content-available": 1 }, kulo: { v: 1, hubId: "studio", createdAt: epoch, kind: "sync_hint", badge: 0 },
    });
    h.runtime.onClientPresence(ws, "background"); h.notify(); await nextTurn();
    h.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    expect(h.requests().filter(r => "content-available" in r.payload.aps)).toHaveLength(1);
    h.clock.now += 60_000;
    h.runtime.onClientPresence(ws, "background"); h.notify(); await nextTurn();
    h.runtime.onClientPresence(ws, "foreground"); await nextTurn();
    expect(h.requests().filter(r => "content-available" in r.payload.aps)).toHaveLength(2);
  });

  it.each([["unknown", undefined], ["different", () => false]] as const)("clears only the opening device when badge ownership is %s", async (_label, sharesBadgeOwner) => {
    const h = await harness({ sharesBadgeOwner });
    h.register("tablet");
    h.notify();
    await nextTurn();
    const ws = { readyState: 1 };
    h.runtime.onSocketOpen(ws, "phone");
    h.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    expect(h.requests().filter(r => "content-available" in r.payload.aps)).toHaveLength(0);
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(0);
    expect(h.store.getDeviceState("tablet").pendingBadgeCount).toBe(1);
  });
});

describe("iPhone and Apple Watch notification routing", () => {
  it.each(["WebSocket", "HTTPS"])("suppresses both endpoints for a fresh foreground phone on %s, including a detached Watch", async transport => {
    const h = await harness();
    h.registerWatch();
    if (transport === "WebSocket") h.runtime.onSocketOpen({ readyState: 1 }, "phone", "foreground");
    else h.mobilePresence.report("phone", { presence: "foreground" });
    h.notify();
    h.notify({ breakthroughForeground: true });
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([standardToken]);
    h.sender.send.mockClear();
    h.mobilePresence.report("watch", { presence: "background", transportRoute: "public", detachedDirect: true });
    h.clock.now += 14_999;
    h.notify();
    expect(h.requests()).toHaveLength(0);
    h.notify({ breakthroughForeground: true });
    await nextTurn();
    expect(h.requests().map(request => request.token).sort()).toEqual([standardToken, watchToken].sort());
    h.sender.send.mockClear();
    h.clock.now++;
    h.notify();
    await nextTurn();
    expect(h.requests()).toHaveLength(2);
  });

  it.each(["background", "locked"])("leaves a nearby Watch to iPhone mirroring when the phone is %s", async state => {
    const h = await harness();
    h.registerWatch();
    if (state === "background") h.mobilePresence.report("phone", { presence: "background" });
    h.notify({ dedupeKey: "release-reply" });
    h.notify({ dedupeKey: "release-reply" });
    h.cards(ticket("blocked", "blocked"), ticket("waiting", "waiting", { waiting: { since: epoch, reason: "user" } }));
    h.events.onTopics([topic("new", { origin: "proactive" })]);
    await nextTurn();
    expect(h.requests().map(request => request.bundleId)).toEqual(Array(4).fill("io.kulo.app"));
    expect(h.alerts().map(alert => [alert.kulo.collapseId, alert.aps.category])).toEqual([
      ["hub.release-reply", "KULO_HUB_NOTIFICATION"], ["blocked.blocked", "KULO_TICKET_ATTENTION"],
      ["blocked.waiting", "KULO_TICKET_ATTENTION"], ["hub.proactive.new", "KULO_PROACTIVE_PUSH"],
    ]);
  });

  it("adds the Watch's direct topic only while detached and stops a pending retry as soon as the phone confirms reconnection", async () => {
    const h = await harness();
    expect(h.registerWatch()).toMatchObject({ bundleIdMatches: true, apnsReady: true });
    const detached = () => h.mobilePresence.report("watch", { presence: "background", detachedDirect: true, transportRoute: "public" });
    detached();
    h.notify({ dedupeKey: "same-on-both" });
    await nextTurn();
    expect(h.requests().map(request => [request.token, request.bundleId, request.collapseId])).toEqual([
      [standardToken, "io.kulo.app", "hub.same-on-both"], [watchToken, watchBundle, "hub.same-on-both"],
    ]);
    const watchRetry = h.requests()[1]!.shouldSend!;
    expect(watchRetry()).toBe(true);
    h.mobilePresence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true } });
    expect(watchRetry()).toBe(false);
    h.sender.send.mockClear();
    h.notify();
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([standardToken]);
    h.clock.now++;
    detached();
    h.clock.now += 120_001;
    h.sender.send.mockClear();
    h.notify();
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([standardToken]);
  });

  it("sends directly to the Watch when the phone has no usable registration and preserves foreground and mute checks", async () => {
    const h = await harness();
    h.registerWatch();
    h.store.removeDevice("phone");
    h.mobilePresence.report("phone", { presence: "foreground" });
    h.notify();
    expect(h.requests()).toHaveLength(0);
    h.mobilePresence.report("phone", { presence: "background" });
    h.notify();
    await nextTurn();
    h.register("phone", { environment: "production" });
    await h.store.saveConfig({ keyScope: "sandbox" });
    h.notify();
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([watchToken, watchToken]);
    h.sender.send.mockClear();
    h.register("watch", { apnsToken: watchToken, bundleId: watchBundle, mutedCategories: ["reply_completed"] });
    h.notify();
    h.mobilePresence.report("watch", { presence: "foreground", visibleTopicId: "design" });
    h.notify({ kind: "run_failed" });
    await nextTurn();
    expect(h.requests()).toHaveLength(0);
  });

  it("refreshes registration identity from paired devices on reload and after an iPhone is unpaired", async () => {
    const h = await harness();
    h.registerWatch();
    const file = path.join(h.stateDir, "apns-devices.json");
    const legacy = JSON.parse(fs.readFileSync(file, "utf8"));
    delete legacy.devices.phone.platform;
    legacy.devices.watch.companionDeviceId = "tablet";
    fs.writeFileSync(file, JSON.stringify(legacy));
    await h.runtime.reloadFromDisk();
    expect(h.store.getDevice("phone")).toMatchObject({ platform: "ios" });
    expect(h.store.getDevice("watch")).toMatchObject({ platform: "watchos", companionDeviceId: "phone" });
    h.identities.set("watch", { platform: "watchos" });
    h.runtime.onSocketOpen({ readyState: 1 }, "phone", "foreground");
    h.notify();
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([watchToken]);
    expect(h.store.getDevice("watch")?.companionDeviceId).toBeUndefined();
  });

  it("clears each advanced topic only on current companions, even when the reader has no push registration", async () => {
    const h = await harness();
    h.registerWatch();
    h.registerWatch("second-watch", replacement);
    h.register("tablet");
    const read = (from: string, topicReadAt: Record<string, number>) => {
      const result = h.mobilePresence.report(from, { topicReadAt });
      h.runtime.onTopicsRead(from, result.advancedTopicIds);
    };
    read("watch", { first: epoch, second: epoch });
    read("watch", { first: epoch - 10, second: epoch });
    await nextTurn();
    const hints = h.requests().map(request => {
      const payload = ApnsSilentBackgroundPayloadSchema.parse(request.payload);
      expect(payload.aps).toEqual({ "content-available": 1 });
      expect(payload.kulo).toEqual({ v: 1, hubId: "studio", kind: "sync_hint", clearedTopicId: payload.kulo.clearedTopicId, createdAt: epoch });
      expect(request.collapseId).toBe("hub.topic-read." + payload.kulo.clearedTopicId);
      return [request.token, payload.kulo.clearedTopicId];
    });
    expect(hints.sort()).toEqual([[standardToken, "first"], [standardToken, "second"], [replacement, "first"], [replacement, "second"]].sort());
    const siblingHint = h.requests().find(request => request.token === replacement)!;
    expect(siblingHint.shouldSend?.()).toBe(true);
    h.identities.set("second-watch", { platform: "watchos", companionDeviceId: "tablet" });
    expect(siblingHint.shouldSend?.()).toBe(false);
    h.store.removeDevice("phone");
    h.sender.send.mockClear();
    h.clock.now++;
    read("phone", { first: h.clock.now });
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([watchToken]);
    h.sender.send.mockClear();
    h.notify({ topicId: "first", createdAt: epoch });
    await nextTurn();
    expect(h.requests().map(request => request.token)).toEqual([secondToken]);
    expect(h.alerts()[0]?.aps.badge).toBe(1);
  });

  it("delivers a full read-cursor snapshot without blocking alerts or evicting its first topics", async () => {
    const h = await harness();
    h.registerWatch();
    h.store.removeDevice("phone");
    const firstHint = deferred<ApnsSendResult>();
    h.sender.send.mockImplementationOnce(() => firstHint.promise);
    const cursors = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["topic-" + i, epoch]));
    const { advancedTopicIds } = h.mobilePresence.report("phone", { topicReadAt: cursors });
    h.runtime.onTopicsRead("phone", advancedTopicIds);
    h.notify({ topicId: "unread" });
    expect(h.requests()).toHaveLength(2);
    expect(h.alerts()[0]?.kulo.destination).toMatchObject({ topicId: "unread" });
    firstHint.resolve({ ok: true, status: 200 });
    await nextTurn();
    const cleared = h.requests().flatMap(({ payload }) => "kulo" in payload && payload.kulo.kind === "sync_hint" ? [payload.kulo.clearedTopicId] : []);
    expect(cleared).toEqual(Object.keys(cursors));
  });
});

describe("APNs delivery and binding lifecycle", () => {
  it.each(["device", "start", "activity"] as const)("persists a successful alternate environment for the %s token", async kind => {
    const h = await harness();
    const binding = bindToken(h, kind);
    const { updatedAt, tokenGeneration } = binding.record()!;
    if (kind === "device") {
      h.register("tablet", { apnsToken: standardToken, environment: "production" });
      h.store.updateDeviceState("tablet", { pendingBadgeCount: 9 });
    }
    h.store.updateDeviceState("phone", { pendingBadgeCount: 3 });
    h.clock.now += 1_000;
    h.sender.send.mockImplementation(async (_credentials, req) => req.token === binding.token && req.environment === "sandbox"
      ? { ok: false, status: 400, reason: "BadDeviceToken" } : { ok: true, status: 200 });
    const environments = () => h.requests().filter(req => req.token === binding.token).map(req => req.environment);
    const first = await binding.send();
    if (kind === "device") {
      expect(first).toMatchObject({ results: [{ ok: true, environment: "production", deviceName: "My iPhone" }] });
      expect(h.store.getDevice("tablet")).toBeUndefined();
      h.register("tablet");
      expect(h.store.getDeviceState("tablet").pendingBadgeCount).toBe(0);
    }
    expect(environments()).toEqual(["sandbox", "production"]);
    expect(binding.record()).toMatchObject({ environment: "production", tokenGeneration, updatedAt });
    await h.runtime.reloadFromDisk();
    expect(binding.record()).toMatchObject({ environment: "production", tokenGeneration, updatedAt });
    expect(h.store.getDevice("phone")?.environment).toBe(kind === "activity" ? "sandbox" : "production");
    expect(h.store.getDeviceState("phone")).toMatchObject({ consecutiveBadTokenErrors: 0,
      pendingBadgeCount: kind === "activity" ? 3 : 4, lastSuccessAt: h.clock.now });
    h.sender.send.mockClear();
    await binding.send();
    expect(environments()).toEqual(["production"]);
  });

  it("counts bad tokens after the permitted environments fail and evicts on the second failure", async () => {
    const h = await harness();
    h.sender.send.mockResolvedValue({ ok: false, status: 400, reason: "BadDeviceToken" });
    await h.runtime.sendTestPush({ deviceId: "phone" });
    expect(h.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(1);
    await h.runtime.sendTestPush({ deviceId: "phone" });
    expect(h.requests().map(req => req.environment)).toEqual(["sandbox", "production", "sandbox", "production"]);
    expect(h.store.getDevice("phone")).toBeUndefined();
    h.register("phone");
    await h.store.saveConfig({ keyScope: "sandbox" });
    await h.runtime.sendTestPush({});
    expect(h.requests()).toHaveLength(5);
    expect(h.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(1);
  });

  it.each(["device", "activity", "start"] as const)("protects the rotated %s token from an older 410", async kind => {
    const h = await harness();
    h.register("phone", { pushToStartToken: startToken, supportsLiveActivities: true });
    const registerActivity = (token: string) => h.store.registerLiveActivity("phone", {
      activityId: "activity", ticketId: "task", pushToken: token, environment: "sandbox",
    });
    if (kind === "activity") registerActivity(liveToken);
    const stale = deferred<ApnsSendResult>();
    const targeted = kind === "activity" ? liveToken : kind === "start" ? startToken : standardToken;
    h.sender.send.mockImplementation(async (_credentials, req) => req.token === targeted ? stale.promise : { ok: true, status: 200 });
    if (kind === "device") h.notify();
    else h.cards(ticket("task", kind === "activity" ? "ready" : "blocked"));
    expect(h.requests().some(r => r.token === targeted)).toBe(true);
    if (kind === "activity") registerActivity(replacement);
    else h.register("phone", kind === "start" ? { pushToStartToken: replacement } : { apnsToken: replacement });
    stale.resolve({ ok: false, status: 410, reason: "Unregistered", timestamp: epoch });
    await nextTurn();
    const current = h.store.getDevice("phone")!;
    expect(kind === "activity" ? current.liveActivities.task!.pushToken : kind === "start" ? current.pushToStartToken : current.apnsToken).toBe(replacement);
    expect(h.store.getDeviceState("phone").lastErrorCode).toBeUndefined();
  });

  it.each(["device", "start", "activity"] as const)("keeps a re-confirmed %s token when a 410 predates the registration", async kind => {
    const h = await harness();
    const binding = bindToken(h, kind);
    const original = { ...binding.record()! };
    const stale = deferred<ApnsSendResult>();
    h.sender.send.mockImplementation(async (_credentials, req) => req.token === binding.token ? stale.promise : { ok: true, status: 200 });
    const sending = binding.send();
    await nextTurn();
    expect(h.requests().some(req => req.token === binding.token)).toBe(true);
    const updatedAt = ++h.clock.now;
    h.onPersist.mockClear();
    binding.register();
    binding.register();
    h.clock.now--;
    binding.register();
    expect(h.onPersist).toHaveBeenCalledTimes(1);
    stale.resolve({ ok: false, status: 410, reason: "Unregistered", timestamp: updatedAt - 1 });
    await sending;
    await nextTurn();
    await h.runtime.reloadFromDisk();
    expect(binding.record()).toMatchObject({ ...original, updatedAt });
  });

  it.each([epoch, epoch + 1, undefined])("removes only the rejected binding for a current 410 or missing timestamp (%s)", async timestamp => {
    const h = await harness();
    h.register("phone", { pushToStartToken: startToken, supportsLiveActivities: true });
    h.store.registerLiveActivity("phone", { activityId: "act", ticketId: "task", pushToken: liveToken, environment: "sandbox" });
    const unregistered: ApnsSendResult = { ok: false, status: 410, reason: "Unregistered" };
    if (timestamp !== undefined) unregistered.timestamp = timestamp;
    h.sender.send.mockResolvedValue(unregistered);
    h.cards(ticket("task", "running"));
    await nextTurn();
    expect(h.requests()).toHaveLength(1);
    expect(h.store.getDevice("phone")?.liveActivities.task).toBeUndefined();
    expect(h.store.getDevice("phone")?.apnsToken).toBe(standardToken);
    h.sender.send.mockImplementation(async (_c, r) => r.token === startToken ? unregistered : { ok: true, status: 200 });
    h.cards(ticket("task", "blocked"));
    await nextTurn();
    expect(h.store.getDevice("phone")?.pushToStartToken).toBeUndefined();
    h.sender.send.mockResolvedValue(unregistered);
    await h.runtime.sendTestPush({});
    expect(h.store.getDevice("phone")).toBeUndefined();
    expect(h.requests()).toHaveLength(4);
  });

  it("fences requests during a handover and after rotation, and records configuration errors without dirtying cluster state", async () => {
    const h = await harness();
    const old = deferred<ApnsSendResult>();
    h.sender.send.mockImplementationOnce(() => old.promise);
    const oldPush = h.runtime.sendTestPush({});
    await nextTurn();
    const first = h.requests()[0]!;
    h.clock.barrier = true;
    expect(first.shouldSend?.()).toBe(false);
    h.clock.barrier = false;
    expect(first.shouldSend?.()).toBe(true);
    await h.store.saveConfig({ contentPreview: "none" });
    expect(first.shouldSend?.()).toBe(false);
    old.resolve({ ok: false, status: 403, reason: "InvalidProviderToken" });
    await oldPush;
    expect(h.store.getConfigView(true).lastConfigError).toBeUndefined();
    h.onPersist.mockClear();
    h.sender.send.mockResolvedValueOnce({ ok: false, status: 403, reason: "InvalidProviderToken" });
    await h.runtime.sendTestPush({});
    expect(h.store.getConfigView(true)).toMatchObject({ ready: false, lastConfigError: "InvalidProviderToken" });
    await expect(h.runtime.sendTestPush({})).rejects.toMatchObject({ status: 409, code: "apns_not_configured" });
    expect(h.onPersist).not.toHaveBeenCalled();
    h.clock.now += 60_001;
    expect((await h.runtime.sendTestPush({})).results[0]?.ok).toBe(true);
    expect(h.store.getConfigView(true).lastConfigError).toBeUndefined();
    expect(h.onPersist).not.toHaveBeenCalled();
  });

  it("bounds concurrency and pending work, replaces queued matching collapse IDs, and increments badges only on dispatch", async () => {
    const h = await harness();
    let inflight = 0, maximum = 0;
    const release = deferred<void>();
    h.sender.send.mockImplementation(async () => {
      inflight++;
      maximum = Math.max(maximum, inflight);
      await release.promise;
      inflight--;
      return { ok: true, status: 200 };
    });
    await h.store.saveConfig({ contentPreview: "full" });
    h.notify(); h.notify();
    for (let i = 0; i < 65; i++) h.notify({ id: "queued-" + i });
    h.notify({ id: "queued-64", summary: "newest copy" });
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(2);
    expect(h.requests()).toHaveLength(2);
    release.resolve();
    await nextTurn();
    expect(maximum).toBe(2);
    expect(h.requests()).toHaveLength(66);
    expect(h.alerts().some(a => a.kulo.notificationId === "queued-0")).toBe(false);
    expect(h.alerts().filter(a => a.kulo.notificationId === "queued-64")).toHaveLength(1);
    expect(h.alerts().at(-1)?.aps.alert.body).toBe("newest copy");
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(66);
  });
});
