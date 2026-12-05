import { createDecipheriv, createHash, createHmac, hkdfSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KULO_OFFICIAL_PUSH_RELAY_ORIGIN, PushE2eeInnerPayloadSchema, PushRelaySendRequestSchema,
  type MainSessionNotificationEvent, type MobilePushE2eeRegistration, type MobilePushRegisterRequest,
  type MobilePushRelayRegistration, type PushRelaySendRequest, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import { createApnsRuntime, type ApnsRuntimeOptions } from "../packages/hub/src/apns-runtime.js";
import type { ApnsRelaySendInput, ApnsRelaySendResult } from "../packages/hub/src/apns-relay-sender.js";
import { buildRelayOuterApnsPayload } from "../packages/hub/src/apns-e2ee.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";

const epoch = 1_796_112_000_000;
const dayMs = 86_400_000;
const standardToken = "12".repeat(32);
const secondToken = "34".repeat(32);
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
function relayGrant(id: string, grantGeneration = 1, expiresAt = epoch + 90 * dayMs): MobilePushRelayRegistration {
  return {
    origin: KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
    relayToken: "kpr1.runtime." + createHash("sha384").update(id + "/" + grantGeneration).digest("base64url"),
    grantGeneration,
    expiresAt,
  };
}
function relayKey(id: string, keyVersion = 1): MobilePushE2eeRegistration {
  return {
    kid: "kid-" + id + "-" + keyVersion,
    keyVersion,
    pushKeyB64Url: createHash("sha256").update("runtime-key/" + id + "/" + keyVersion).digest("base64url"),
  };
}
function expectedBlindId(kind: "hub" | "blocked", rawId: string, key: MobilePushE2eeRegistration) {
  const idKey = hkdfSync("sha256", Buffer.from(key.pushKeyB64Url, "base64url"), "kulo.push.id.v1", "collapse", 32);
  return kind + ".h." + createHmac("sha256", Buffer.from(idKey)).update(kind + "\0" + rawId).digest("hex").slice(0, 48);
}
function openInner(request: PushRelaySendRequest, key: MobilePushE2eeRegistration) {
  const enc = request.enc!;
  const sealed = Buffer.from(enc.ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key.pushKeyB64Url, "base64url"), Buffer.from(enc.iv, "base64url"));
  decipher.setAAD(Buffer.from(["kulo.push.e2ee.v1", enc.kid, String(enc.kv), request.notificationId, request.collapseIdHash].join("\0")));
  decipher.setAuthTag(sealed.subarray(-16));
  return PushE2eeInnerPayloadSchema.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]).toString("utf8")));
}

async function harness(init: { tickets?: TicketCardView[]; topics?: TopicSummary[]; sharesBadgeOwner?: ApnsRuntimeOptions["sharesBadgeOwner"] } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-runtime-apns-"));
  cleanup.push(() => fs.rmSync(stateDir, { force: true, recursive: true }));
  const vault = new Map<string, Record<string, string>>();
  const relaySender = {
    send: vi.fn(async (_input: ApnsRelaySendInput): Promise<ApnsRelaySendResult> => ({ ok: true, status: 200 })),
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
    stateDir, hubId: "studio", devices, relaySender, now: () => clock.now, isHandoverBarrierActive: () => clock.barrier,
    sharesBadgeOwner: init.sharesBadgeOwner,
    onPersist, getSettings: () => ({ blocks: { presentation: { value: { agentName: "Studio agent" } } } }),
    connectionManager: {
      localVault: {
        async ready() { return { available: true }; },
        async entries() { return [...vault.entries()].map(([ref, fields]) => ({ ref, fields })); },
        async get(ref) { return vault.get(ref); },
        async set(ref, value) { vault.set(ref, value); },
        async delete(ref) { vault.delete(ref); },
      },
      rememberSecrets: values => values.forEach(value => remember.add(value)),
      redact: text => Array.from(remember).reduce((str, value) => value ? str.replaceAll(value, "[hidden]") : str, text),
    },
    getCurrentTicketBoard: () => ({ tickets: clock.ticketBoard }), listTopics: async () => clock.topicList,
    subscribe: handler => { events = handler; return unsubscribe; },
  });
  cleanup.push(() => runtime.close());
  await runtime.ready;
  await runtime.store.saveConfig({ pushRelayEnabled: true });
  const pendingDispatches = new Set<Promise<unknown>>();
  const origDispatch = runtime.dispatchAlert.bind(runtime);
  vi.spyOn(runtime, "dispatchAlert").mockImplementation((...args) => {
    const p = origDispatch(...args);
    pendingDispatches.add(p);
    void p.finally(() => pendingDispatches.delete(p));
    return p;
  });
  const flush = async () => {
    while (pendingDispatches.size > 0) await Promise.all([...pendingDispatches]);
    await nextTurn();
  };
  const deviceKeys = new Map<string, MobilePushE2eeRegistration>();
  const register = async (id = "phone", patch: Partial<MobilePushRegisterRequest> = {}) => {
    const grant = patch.pushRelay === undefined ? relayGrant(id) : patch.pushRelay;
    const key = patch.e2ee === undefined ? relayKey(id) : patch.e2ee;
    if (grant && key) deviceKeys.set(grant.relayToken, key);
    return runtime.store.registerDevice(id, {
      apnsToken: id === "phone" ? standardToken : secondToken, bundleId: "io.kulo.app", locale: "en", environment: "sandbox",
      pushRelay: grant, e2ee: key, ...patch,
    }, { protocolVersion: 2 });
  };
  await register();
  const registerWatch = async (id = "watch", apnsToken = watchToken, companionDeviceId = "phone") => {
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
  const inputs = () => relaySender.send.mock.calls.map(([input]) => input);
  const requests = () => inputs().map(input => PushRelaySendRequestSchema.parse(input.request));
  const open = (wire: PushRelaySendRequest) => openInner(wire, deviceKeys.get(wire.relayToken)!);
  const alerts = () => requests().filter(wire => wire.pushType === "e2ee_alert").map(wire => {
    const inner = open(wire);
    if (inner.kind === "sync_hint") throw new Error("Expected alert inner payload");
    return { wire, inner };
  });
  return { runtime, store: runtime.store, relaySender, register, clock, notify, cards, inputs, requests, open, alerts,
    flush, events, devices, onPersist, stateDir, unsubscribe, registeredIds, identities, mobilePresence, registerWatch };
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
    await h.flush();
    expect(h.requests()).toHaveLength(0);
    h.notify({ kind: "assistant_alert", breakthroughForeground: true, urgency: "critical" });
    await h.flush();
    expect(h.alerts()[0]?.wire).toMatchObject({ badge: 4, urgent: true });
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
    await h.flush();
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

  it("routes every main-session category with passive destinations, blinded IDs, and volatile-only badges and diagnostics", async () => {
    const h = await harness();
    h.onPersist.mockClear();
    h.store.updateDeviceState("phone", { pendingBadgeCount: 97 });
    for (const kind of ["reply_completed", "attention_required", "run_failed", "assistant_alert"] as const) {
      h.notify({ kind, id: "notice-" + kind, urgency: kind === "assistant_alert" ? "high" : "normal" });
    }
    await h.flush();
    const sent = h.alerts();
    expect(sent.map(p => p.wire.badge)).toEqual([98, 99, 99, 99]);
    expect(sent.map(p => p.wire.urgent)).toEqual([false, true, false, true]);
    const key = relayKey("phone");
    for (const { wire, inner } of sent) {
      expect(inner.dst).toEqual({ kind: "topic", topicId: "design", hubId: "studio" });
      expect(wire.collapseIdHash).toBe(expectedBlindId("hub", "notice-" + inner.kind, key));
      expect(inner).toMatchObject({ t: "Studio agent", st: "Design [hidden]" });
      expect(inner.b).not.toContain("Reply");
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
    await h.flush();
    expect(h.alerts().at(-1)?.inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
    await h.store.saveConfig({ contentPreview: "full" });
    h.notify();
    await h.flush();
    expect(h.alerts().at(-1)?.inner.b).toBe("Reply [hidden]");
    h.notify({ summary: "Your heart rate was 74 BPM." });
    await h.flush();
    expect(h.alerts().at(-1)?.inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
    h.events.onTopicView("design", [{ id: 1, role: "assistant", text: "", toolCalls: [{
      id: "call-1", name: "kulo_apple_health", argsSummary: "summary", result: { text: "61.73", isError: false },
    }] }], { busy: false, queuedCount: 0, activeTools: [] });
    h.notify({ topicTitle: "61.73", summary: "Your result was 61.73." });
    h.cards(ticket("private-task", "blocked", { title: "61.73", originTopicId: "design" }));
    await h.flush();
    expect(JSON.stringify(h.alerts().slice(-2).map(a => a.inner))).not.toContain("61.73");
    h.notify({ topicId: "other", summary: "📱界".repeat(2500) });
    await h.flush();
    const last = h.alerts().at(-1)!;
    const outer = buildRelayOuterApnsPayload(last.wire, last.wire.enc);
    expect(Buffer.byteLength(JSON.stringify(outer))).toBeLessThanOrEqual(4096);
    expect(last.inner.b.endsWith("…")).toBe(true);
  });

  it("honors the handover fence, pairing, relay toggle, muting, and event freshness", async () => {
    const h = await harness();
    h.clock.barrier = true; h.notify();
    h.clock.barrier = false; h.devices.enabled = false; h.notify();
    h.devices.enabled = true;
    h.notify({ createdAt: epoch - 300_001 });
    await h.register("phone", { mutedCategories: ["reply_completed"] }); h.notify();
    await h.store.saveConfig({ pushRelayEnabled: false }); h.notify();
    await h.store.saveConfig({ pushRelayEnabled: true });
    await h.register("phone", { mutedCategories: [] });
    h.registeredIds.delete("phone"); h.notify();
    await h.flush();
    expect(h.requests()).toHaveLength(0);
    h.registeredIds.add("phone");
    h.notify();
    await h.flush();
    expect(h.requests()).toHaveLength(1);
    await h.runtime.onDeviceRemoved("phone");
    expect(h.store.getDevice("phone")).toBeUndefined();
    h.notify();
    await h.flush();
    expect(h.requests()).toHaveLength(1);
  });

  it("recognizes natural-language measurements on alerts while preserving ordinary task steps in full previews", async () => {
    const h = await harness();
    await h.store.saveConfig({ contentPreview: "full" });
    h.events.onTopics([topic("design", { title: "Deployment steps", lastMessagePreview: "The next step is a rebuild." })]);
    h.notify({ summary: "The next step is a rebuild. Review the deployment steps." });
    await h.flush();
    expect(h.alerts().at(-1)?.inner.b).toBe("The next step is a rebuild. Review the deployment steps.");
    const samples = ["Your weight today is 72.4 kg and your oxygen saturation is 96%.", "You walked 12,340 steps.",
      "Steps: 16,000", "Resting pulse was 68.", "你的呼吸率是每分钟 16 次", "Your standing minutes averaged 21."];
    for (const summary of samples) h.notify({ summary });
    await h.flush();
    for (const alert of h.alerts().slice(1)) expect(alert.inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
  });

  it("isolates a load failure and makes a successful reload visible to subsequent routes", async () => {
    const h = await harness(), file = path.join(h.stateDir, "apns-config.json");
    await h.store.saveConfig({ contentPreview: "full" });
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
    await h.flush();
    expect(h.alerts().map(p => p.inner.kind)).toEqual(["assistant_alert"]);
    h.clock.now += 300_001;
    h.events.onTopics([topic("fresh", { origin: "proactive", situationId: "release", createdAt: h.clock.now })]);
    await h.flush();
    expect(h.alerts().at(-1)?.inner).toMatchObject({ kind: "proactive_topic", dst: { topicId: "fresh" } });
    const generation = h.store.credentialGeneration;
    h.clock.topicList = [topic("replicated", { origin: "proactive" })];
    h.clock.ticketBoard = [ticket("replicated-task", "blocked")];
    await h.runtime.reloadFromDisk();
    h.events.onTopics(h.clock.topicList); h.cards(...h.clock.ticketBoard);
    await h.flush();
    expect(h.store.credentialGeneration).toBeGreaterThan(generation);
    expect(h.alerts()).toHaveLength(2);
  });

  it("emits task attention and terminal failure alerts while skipping recovering failures", async () => {
    const h = await harness({ tickets: [ticket("seed", "blocked")] });
    h.cards(ticket("seed", "blocked"), ticket("task", "running"), ticket("other", "waiting", { waiting: { since: epoch, reason: "time" } }));
    await h.flush();
    expect(h.requests()).toHaveLength(0);
    h.cards(ticket("task", "waiting", { waiting: { since: epoch, reason: "user", detail: "private-placeholder" } }));
    await h.flush();
    expect(h.alerts()[0]?.inner).toMatchObject({ kind: "ticket_attention", dst: { kind: "task", ticketId: "task", hubId: "studio" } });
    expect(h.alerts()[0]?.wire.collapseIdHash).toBe(expectedBlindId("blocked", "task", relayKey("phone")));
    h.cards(ticket("task", "failed", { recovery: { state: "recovering", attempts: 1, startedAt: epoch, deadlineAt: epoch + 100 } }));
    await h.flush();
    expect(h.alerts().filter(a => a.inner.kind === "ticket_failed")).toHaveLength(0);
    h.cards(ticket("task", "failed", { recovery: { state: "exhausted", attempts: 2, startedAt: epoch, deadlineAt: epoch + 100 } }));
    await h.flush();
    expect(h.alerts().at(-1)?.inner.kind).toBe("ticket_failed");
  });

  it("sends content-free badge sync hints after explicit foreground clears and throttles each destination", async () => {
    const h = await harness({ sharesBadgeOwner: (source, target) => source === "phone" && target === "tablet" });
    await h.register("tablet");
    const ws = { readyState: 1 };
    h.notify(); await h.flush();
    h.runtime.onSocketOpen(ws, "phone", "foreground");
    expect(h.requests()).toHaveLength(2);
    h.runtime.onClientPresence(ws, "foreground");
    await vi.waitFor(() => expect(h.requests().filter(r => r.pushType === "e2ee_background")).toHaveLength(1));
    const hint = h.requests().at(-1)!;
    expect(hint).toMatchObject({ pushType: "e2ee_background", relayToken: relayGrant("tablet").relayToken });
    expect(h.open(hint)).toEqual({ kind: "sync_hint", badge: 0 });
    h.runtime.onClientPresence(ws, "background"); h.notify(); await h.flush();
    h.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    expect(h.requests().filter(r => r.pushType === "e2ee_background")).toHaveLength(1);
    h.clock.now += 60_000;
    h.runtime.onClientPresence(ws, "background"); h.notify(); await h.flush();
    h.runtime.onClientPresence(ws, "foreground");
    await vi.waitFor(() => expect(h.requests().filter(r => r.pushType === "e2ee_background")).toHaveLength(2));
  });

  it.each([["unknown", undefined], ["different", () => false]] as const)("clears only the opening device when badge ownership is %s", async (_label, sharesBadgeOwner) => {
    const h = await harness({ sharesBadgeOwner });
    await h.register("tablet");
    h.notify();
    await h.flush();
    const ws = { readyState: 1 };
    h.runtime.onSocketOpen(ws, "phone");
    h.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    expect(h.requests().filter(r => r.pushType === "e2ee_background")).toHaveLength(0);
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(0);
    expect(h.store.getDeviceState("tablet").pendingBadgeCount).toBe(1);
  });
});

describe("iPhone and Apple Watch notification routing", () => {
  it.each(["WebSocket", "HTTPS"])("suppresses both endpoints for a fresh foreground phone on %s, including a detached Watch", async transport => {
    const h = await harness();
    await h.registerWatch();
    if (transport === "WebSocket") h.runtime.onSocketOpen({ readyState: 1 }, "phone", "foreground");
    else h.mobilePresence.report("phone", { presence: "foreground" });
    h.notify();
    h.notify({ breakthroughForeground: true });
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("phone").relayToken]);
    h.relaySender.send.mockClear();
    h.mobilePresence.report("watch", { presence: "background", transportRoute: "public", detachedDirect: true });
    h.clock.now += 14_999;
    h.notify();
    await h.flush();
    expect(h.requests()).toHaveLength(0);
    h.notify({ breakthroughForeground: true });
    await h.flush();
    expect(h.requests().map(r => r.relayToken).sort()).toEqual([relayGrant("phone").relayToken, relayGrant("watch").relayToken].sort());
    h.relaySender.send.mockClear();
    h.clock.now++;
    h.notify();
    await h.flush();
    expect(h.requests()).toHaveLength(2);
  });

  it.each(["background", "locked"])("leaves a nearby Watch to iPhone mirroring when the phone is %s", async state => {
    const h = await harness();
    await h.registerWatch();
    if (state === "background") h.mobilePresence.report("phone", { presence: "background" });
    h.notify({ dedupeKey: "release-reply" });
    h.notify({ dedupeKey: "release-reply" });
    h.cards(ticket("blocked", "blocked"), ticket("waiting", "waiting", { waiting: { since: epoch, reason: "user" } }));
    h.events.onTopics([topic("new", { origin: "proactive" })]);
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual(Array(4).fill(relayGrant("phone").relayToken));
    const key = relayKey("phone");
    expect(h.alerts().map(({ wire }) => [wire.collapseIdHash, wire.category])).toEqual([
      [expectedBlindId("hub", "release-reply", key), "KULO_HUB_NOTIFICATION"],
      [expectedBlindId("blocked", "blocked", key), "KULO_TICKET_ATTENTION"],
      [expectedBlindId("blocked", "waiting", key), "KULO_TICKET_ATTENTION"],
      [expectedBlindId("hub", "proactive.new", key), "KULO_PROACTIVE_PUSH"],
    ]);
  });

  it("adds the Watch relay route only while detached and stops a pending retry as soon as the phone confirms reconnection", async () => {
    const h = await harness();
    expect(await h.registerWatch()).toMatchObject({ bundleIdMatches: true, apnsReady: true, activeRoute: "pushRelay" });
    const detached = () => h.mobilePresence.report("watch", { presence: "background", detachedDirect: true, transportRoute: "public" });
    detached();
    h.notify({ dedupeKey: "same-on-both" });
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("phone").relayToken, relayGrant("watch").relayToken]);
    const watchRetry = h.inputs()[1]!.shouldSend!;
    expect(watchRetry()).toBe(true);
    h.mobilePresence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true } });
    expect(watchRetry()).toBe(false);
    h.relaySender.send.mockClear();
    h.notify();
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("phone").relayToken]);
    h.clock.now++;
    detached();
    h.clock.now += 120_001;
    h.relaySender.send.mockClear();
    h.notify();
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("phone").relayToken]);
  });

  it("sends to the Watch when the phone has no usable relay grant and preserves foreground and mute checks", async () => {
    const h = await harness();
    await h.registerWatch();
    await h.store.removeDevice("phone");
    h.mobilePresence.report("phone", { presence: "foreground" });
    h.notify();
    await h.flush();
    expect(h.requests()).toHaveLength(0);
    h.mobilePresence.report("phone", { presence: "background" });
    h.notify();
    await h.flush();
    await h.store.registerDevice("phone", { apnsToken: standardToken, bundleId: "io.kulo.app", environment: "sandbox" }, { protocolVersion: 2 });
    h.notify();
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("watch").relayToken, relayGrant("watch").relayToken]);
    h.relaySender.send.mockClear();
    await h.register("watch", { apnsToken: watchToken, bundleId: watchBundle, mutedCategories: ["reply_completed"] });
    h.notify();
    h.mobilePresence.report("watch", { presence: "foreground", visibleTopicId: "design" });
    h.notify({ kind: "run_failed" });
    await h.flush();
    expect(h.requests()).toHaveLength(0);
  });

  it("refreshes registration identity from paired devices on reload and after an iPhone is unpaired", async () => {
    const h = await harness();
    await h.registerWatch();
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
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("watch").relayToken]);
    expect(h.store.getDevice("watch")?.companionDeviceId).toBeUndefined();
  });

  it("clears each advanced topic only on current companions, even when the reader has no push registration", async () => {
    const h = await harness();
    await h.registerWatch();
    await h.registerWatch("second-watch", replacement);
    await h.register("tablet");
    const read = async (from: string, topicReadAt: Record<string, number>) => {
      const result = h.mobilePresence.report(from, { topicReadAt });
      await h.runtime.onTopicsRead(from, result.advancedTopicIds);
    };
    await read("watch", { first: epoch, second: epoch });
    await read("watch", { first: epoch - 10, second: epoch });
    const hints = h.requests().map(wire => {
      expect(wire.pushType).toBe("e2ee_background");
      const inner = h.open(wire);
      if (inner.kind !== "sync_hint") throw new Error("Expected sync_hint");
      return [wire.relayToken, inner.clearedTopicId];
    });
    expect(hints.sort()).toEqual([
      [relayGrant("phone").relayToken, "first"], [relayGrant("phone").relayToken, "second"],
      [relayGrant("second-watch").relayToken, "first"], [relayGrant("second-watch").relayToken, "second"],
    ].sort());
    const siblingHint = h.inputs().find(input => input.request.relayToken === relayGrant("second-watch").relayToken)!;
    expect(siblingHint.shouldSend?.()).toBe(true);
    h.identities.set("second-watch", { platform: "watchos", companionDeviceId: "tablet" });
    expect(siblingHint.shouldSend?.()).toBe(false);
    await h.store.removeDevice("phone");
    h.relaySender.send.mockClear();
    h.clock.now++;
    await read("phone", { first: h.clock.now });
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("watch").relayToken]);
    h.relaySender.send.mockClear();
    h.notify({ topicId: "first", createdAt: epoch });
    await h.flush();
    expect(h.requests().map(r => r.relayToken)).toEqual([relayGrant("tablet").relayToken]);
    expect(h.alerts()[0]?.wire.badge).toBe(1);
  });

  it("delivers a full read-cursor snapshot without blocking alerts or evicting its first topics", async () => {
    const h = await harness();
    await h.registerWatch();
    await h.store.removeDevice("phone");
    const firstHint = deferred<ApnsRelaySendResult>();
    let blockedFirstHint = false;
    h.relaySender.send.mockImplementation(async (input) => {
      if (!blockedFirstHint && input.request.pushType === "e2ee_background") {
        blockedFirstHint = true;
        return firstHint.promise;
      }
      return { ok: true, status: 200 };
    });
    const cursors = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["topic-" + i, epoch]));
    const { advancedTopicIds } = h.mobilePresence.report("phone", { topicReadAt: cursors });
    const reading = h.runtime.onTopicsRead("phone", advancedTopicIds);
    h.notify({ topicId: "unread" });
    await vi.waitFor(() => expect(h.requests()).toHaveLength(2));
    expect(h.alerts()[0]?.inner.dst).toMatchObject({ topicId: "unread" });
    firstHint.resolve({ ok: true, status: 200 });
    await Promise.all([reading, h.flush()]);
    const cleared = h.requests().flatMap(wire => {
      if (wire.pushType !== "e2ee_background") return [];
      const inner = h.open(wire);
      return inner.kind === "sync_hint" && inner.clearedTopicId ? [inner.clearedTopicId] : [];
    });
    expect(cleared).toEqual(Object.keys(cursors));
  });
});

describe("APNs delivery and binding lifecycle", () => {
  it("counts consecutive bad-token errors on relay and clears the grant on the second failure", async () => {
    const h = await harness();
    h.relaySender.send.mockResolvedValue({ ok: false, status: 400, reason: "BadDeviceToken" });
    await h.runtime.sendTestPush({ deviceId: "phone" });
    expect(h.store.getDeviceState("phone").consecutiveBadTokenErrors).toBe(1);
    expect(h.store.getDevice("phone")?.pushRelay).toBeDefined();
    await h.runtime.sendTestPush({ deviceId: "phone" });
    expect(h.store.getDevice("phone")?.pushRelay).toBeUndefined();
    expect(h.store.getDevice("phone")).toBeDefined();
    expect(h.runtime.getDeviceRouteLabel("phone")).toBe("pending");
  });

  it("fences requests during a handover and after config rotation", async () => {
    const h = await harness();
    const old = deferred<ApnsRelaySendResult>();
    h.relaySender.send.mockImplementationOnce(() => old.promise);
    const oldPush = h.runtime.sendTestPush({});
    await vi.waitFor(() => expect(h.inputs()).toHaveLength(1));
    const first = h.inputs()[0]!;
    h.clock.barrier = true;
    expect(first.shouldSend?.()).toBe(false);
    h.clock.barrier = false;
    expect(first.shouldSend?.()).toBe(true);
    await h.store.saveConfig({ contentPreview: "none" });
    expect(first.shouldSend?.()).toBe(false);
    old.resolve({ ok: false, status: 503, reason: "ServiceUnavailable" });
    await oldPush;
    expect(h.store.getDeviceState("phone").lastErrorCode).toBeUndefined();
  });

  it("bounds concurrency and pending work, replaces queued matching collapse IDs, and increments badges only on dispatch", async () => {
    const h = await harness();
    let inflight = 0, maximum = 0;
    const release = deferred<void>();
    h.relaySender.send.mockImplementation(async () => {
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
    await vi.waitFor(() => expect(h.requests()).toHaveLength(2));
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(2);
    release.resolve();
    await h.flush();
    expect(maximum).toBe(2);
    expect(h.requests()).toHaveLength(66);
    const key = relayKey("phone");
    expect(h.alerts().some(a => a.wire.collapseIdHash === expectedBlindId("hub", "queued-0", key))).toBe(false);
    expect(h.alerts().filter(a => a.wire.collapseIdHash === expectedBlindId("hub", "queued-64", key))).toHaveLength(1);
    expect(h.alerts().at(-1)?.inner.b).toBe("newest copy");
    expect(h.store.getDeviceState("phone").pendingBadgeCount).toBe(66);
  });
});
