import { createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ApnsPushConfigViewSchema, KULO_OFFICIAL_PUSH_RELAY_ORIGIN, MOBILE_HUB_CAPABILITIES,
  MobilePushRegisterRequestSchema, PushE2eeInnerPayloadSchema, PushRelaySendRequestSchema,
  type ApnsPushConfigView, type ApnsTestPushResponse, type HubToClientMessage, type MainSessionNotificationEvent,
  type MobileInvitation, type MobileInvitationData, type MobilePairingProfile, type MobilePushE2eeRegistration,
  type MobilePushRegisterRequest, type MobilePushRelayRegistration, type MobilePushStatusView,
  type PushRelaySendRequest, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import { buildRelayOuterApnsPayload } from "../packages/hub/src/apns-e2ee.js";
import { ApnsRelaySender, type ApnsRelaySendInput, type ApnsRelaySendResult } from "../packages/hub/src/apns-relay-sender.js";
import { createApnsRuntime, type ApnsRuntimeOptions } from "../packages/hub/src/apns-runtime.js";
import { ApnsStore } from "../packages/hub/src/apns-store.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { ConnectionVaultError } from "../packages/hub/src/connection-vault-errors.js";
import { handleApnsRoutes } from "../packages/hub/src/http/apns-routes.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { MobileConnector, type MobileConnectorStatus } from "../packages/hub/src/mobile-connector.js";
import { MobilePresenceRegistry } from "../packages/hub/src/mobile-presence.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture, type HubFixture } from "./helpers/hub-harness.js";
import { connectWsClient } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const epoch = 1_796_112_000_000;
const dayMs = 86_400_000;
const stdTok = "12".repeat(32);
const secTok = "34".repeat(32);
const repTok = "9a".repeat(32);
const watchTok = "bc".repeat(32);
const watchBundle = "io.kulo.app.watchkitapp";
const v2Hdr = { "x-kulo-push-protocol": "2" };
const regUrl = new URL("../packages/protocol/fixtures/apns-register.json", import.meta.url);
const regFix = MobilePushRegisterRequestSchema.parse(JSON.parse(fs.readFileSync(regUrl, "utf8")));

const grant = (tag: string, gen = 1, exp = epoch + 90 * dayMs): MobilePushRelayRegistration => ({
  origin: KULO_OFFICIAL_PUSH_RELAY_ORIGIN,
  relayToken: "kpr1.rt." + createHash("sha384").update(`${tag}/${gen}`).digest("base64url"),
  grantGeneration: gen, expiresAt: exp,
});
const e2eeKey = (tag: string, kv = 1): MobilePushE2eeRegistration => ({
  kid: `kid-${tag}-${kv}`, keyVersion: kv,
  pushKeyB64Url: createHash("sha256").update(`key/${tag}/${kv}`).digest("base64url"),
});
const blindId = (kind: "hub" | "blocked", rawId: string, key: MobilePushE2eeRegistration) => {
  const k = hkdfSync("sha256", Buffer.from(key.pushKeyB64Url, "base64url"), "kulo.push.id.v1", "collapse", 32);
  return `${kind}.h.${createHmac("sha256", Buffer.from(k)).update(`${kind}\0${rawId}`).digest("hex").slice(0, 48)}`;
};
function openInner(req: PushRelaySendRequest, key: MobilePushE2eeRegistration) {
  const enc = req.enc!;
  const sealed = Buffer.from(enc.ct, "base64url");
  const dec = createDecipheriv("aes-256-gcm", Buffer.from(key.pushKeyB64Url, "base64url"), Buffer.from(enc.iv, "base64url"));
  dec.setAAD(Buffer.from(["kulo.push.e2ee.v1", enc.kid, String(enc.kv), req.notificationId, req.collapseIdHash].join("\0")));
  dec.setAuthTag(sealed.subarray(-16));
  return PushE2eeInnerPayloadSchema.parse(JSON.parse(Buffer.concat([dec.update(sealed.subarray(0, -16)), dec.final()]).toString("utf8")));
}
const mkTicket = (id: string, status: TicketCardView["status"], x: Partial<TicketCardView> = {}): TicketCardView => ({
  id, title: "Release review", role: "worker", roleLabel: "Worker", status,
  envId: "local", workspaceDir: "/work", createdAt: epoch, updatedAt: epoch, ...x,
});
const mkTopic = (id: string, x: Partial<TopicSummary> = {}): TopicSummary => ({
  id, conversationId: 1, title: "Design review", createdAt: epoch, updatedAt: epoch, ...x,
});
function testVault(stateDir: string, getErr: () => ConnectionVaultError["code"] | undefined = () => undefined) {
  const chk = () => {
    const code = getErr();
    if (code) throw new ConnectionVaultError(code);
  };
  return new LocalConnectionVault({
    stateDir,
    keyStore: {
      async getOrCreateKey(ns) {
        chk();
        return createHash("sha256").update(ns).update(stateDir).digest();
      },
      async checkAvailability() {
        chk();
      },
    },
  });
}

async function rtHarness(init: { tickets?: TicketCardView[]; topics?: TopicSummary[]; sharesBadgeOwner?: ApnsRuntimeOptions["sharesBadgeOwner"] } = {}) {
  const stateDir = useTempDir("kulo-runtime-apns-");
  const vault = new Map<string, Record<string, string>>();
  const relaySender = {
    send: vi.fn(async (_i: ApnsRelaySendInput): Promise<ApnsRelaySendResult> => ({ ok: true, status: 200 })),
    rotate: vi.fn(), close: vi.fn(),
  };
  const remember = new Set(["private-placeholder"]);
  const regIds = new Set(["phone", "tablet"]);
  const ids = new Map<string, { platform: "ios" | "watchos"; companionDeviceId?: string }>([
    ["phone", { platform: "ios" }], ["tablet", { platform: "ios" }],
  ]);
  const clock = { now: epoch, barrier: false, ticketBoard: init.tickets ?? [], topicList: init.topics ?? [] };
  const mobId = (id: string) => (regIds.has(id) ? ids.get(id) : undefined);
  const mobilePresence = new MobilePresenceRegistry(mobId, () => [...regIds], () => clock.now);
  const devices = {
    enabled: true, isMobilePrincipal: (id: string) => regIds.has(id), mobileIdentity: mobId, mobilePresence,
    chatMessageSource: (id: string) => ({ name: id === "phone" ? "My iPhone" : "My iPad" }),
  };
  const onPersist = vi.fn();
  let events!: Parameters<ApnsRuntimeOptions["subscribe"]>[0];
  const runtime = createApnsRuntime({
    stateDir, hubId: "studio", devices, relaySender, now: () => clock.now, isHandoverBarrierActive: () => clock.barrier,
    sharesBadgeOwner: init.sharesBadgeOwner, onPersist,
    getSettings: () => ({ blocks: { presentation: { value: { agentName: "Studio agent" } } } }),
    connectionManager: {
      localVault: {
        ready: async () => ({ available: true }),
        entries: async () => [...vault.entries()].map(([ref, fields]) => ({ ref, fields })),
        get: async (r) => vault.get(r),
        set: async (r, v) => { vault.set(r, v); },
        delete: async (r) => { vault.delete(r); },
      },
      rememberSecrets: (vs) => vs.forEach((v) => remember.add(v)),
      redact: (t) => Array.from(remember).reduce((s, v) => (v ? s.replaceAll(v, "[hidden]") : s), t),
    },
    getCurrentTicketBoard: () => ({ tickets: clock.ticketBoard }),
    listTopics: async () => clock.topicList,
    subscribe: (fn) => {
      events = fn;
      return vi.fn();
    },
  });
  registerCleanup(() => runtime.close());
  await runtime.ready;
  await runtime.store.saveConfig({ pushRelayEnabled: true });
  const pending = new Set<Promise<unknown>>();
  const orig = runtime.dispatchAlert.bind(runtime);
  vi.spyOn(runtime, "dispatchAlert").mockImplementation((...args) => {
    const p = orig(...args);
    pending.add(p);
    void p.finally(() => pending.delete(p));
    return p;
  });
  const flush = async () => {
    while (pending.size > 0) await Promise.all([...pending]);
    await nextTurn();
  };
  const keys = new Map<string, MobilePushE2eeRegistration>();
  const register = async (id = "phone", patch: Partial<MobilePushRegisterRequest> = {}) => {
    const g = patch.pushRelay === undefined ? grant(id) : patch.pushRelay;
    const k = patch.e2ee === undefined ? e2eeKey(id) : patch.e2ee;
    if (g && k) keys.set(g.relayToken, k);
    return runtime.store.registerDevice(id, {
      apnsToken: id === "phone" ? stdTok : secTok, bundleId: "io.kulo.app", locale: "en",
      environment: "sandbox", pushRelay: g, e2ee: k, ...patch,
    }, { protocolVersion: 2 });
  };
  await register();
  const regWatch = async (id = "watch", apnsToken = watchTok, companionDeviceId = "phone") => {
    regIds.add(id);
    ids.set(id, { platform: "watchos", companionDeviceId });
    return register(id, { apnsToken, bundleId: watchBundle });
  };
  let seq = 0;
  const notify = (x: Partial<MainSessionNotificationEvent> = {}) => events.onNotification({
    id: "event-" + ++seq, kind: "reply_completed", topicId: "design",
    topicTitle: "Design private-placeholder", summary: "Reply private-placeholder", createdAt: clock.now, ...x,
  });
  const send = async (x: Partial<MainSessionNotificationEvent> = {}) => {
    notify(x);
    await flush();
  };
  const cards = (...upsert: TicketCardView[]) => events.onTicketDelta({ upsert, removed: [] });
  const inputs = () => relaySender.send.mock.calls.map(([i]) => i);
  const reqs = () => inputs().map((i) => PushRelaySendRequestSchema.parse(i.request));
  const toks = () => reqs().map((r) => r.relayToken);
  const open = (w: PushRelaySendRequest) => openInner(w, keys.get(w.relayToken)!);
  const alerts = () => reqs().filter((w) => w.pushType === "e2ee_alert").map((wire) => {
    const inner = open(wire);
    if (inner.kind === "sync_hint") throw new Error("Expected alert");
    return { wire, inner };
  });
  const badge = (id = "phone") => runtime.store.getDeviceState(id).pendingBadgeCount;
  return {
    runtime, store: runtime.store, relaySender, register, regWatch, clock, notify, send, cards,
    inputs, reqs, toks, open, alerts, flush, events, devices, onPersist, stateDir, regIds, ids, mobilePresence, badge,
  };
}

describe("Hub push routing", () => {
  it("enforces fresh foreground sockets, preserves dial badges, and rejects stale/invalid presence", async () => {
    const h = await rtHarness();
    const s1 = { readyState: 1 };
    const s2 = { readyState: 1 };
    h.store.updateDeviceState("phone", { pendingBadgeCount: 3 });
    h.runtime.onSocketOpen(s1, "phone");
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    h.runtime.onSocketOpen(s2, "phone", "foreground");
    expect(h.badge()).toBe(3);
    await h.send();
    expect(h.reqs()).toHaveLength(0);
    await h.send({ kind: "assistant_alert", breakthroughForeground: true, urgency: "critical" });
    expect(h.alerts()[0]?.wire).toMatchObject({ badge: 4, urgent: true });
    h.runtime.onClientPresence(s2, "background", undefined, 8);
    h.runtime.onClientPresence(s2, "foreground", "design", 7);
    expect([h.runtime.isDeviceActivelyForeground("phone"), h.badge()]).toEqual([false, 4]);
    h.runtime.onClientPresence(s1, "foreground", "design", 0);
    expect(h.badge()).toBe(0);
    h.clock.now += 14_999;
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(true);
    h.clock.now += 1;
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    await h.send();
    h.runtime.onSocketActivity(s1);
    expect([h.runtime.isDeviceActivelyForeground("phone"), h.badge()]).toEqual([true, 1]);
    s1.readyState = 2;
    expect(h.runtime.isDeviceActivelyForeground("phone")).toBe(false);
    h.runtime.onSocketClose(s2);
    expect(h.runtime.isDeviceOnline("phone")).toBe(false);
    const bad = [
      ["hidden"], ["foreground", "two/segments"], ["background", null],
      ["foreground", undefined, -1], ["background", undefined, 1.25],
    ];
    for (const a of bad) {
      expect(() => h.runtime.onClientPresence(s1, a[0], a[1], a[2])).toThrowError(expect.objectContaining({ code: "invalid_presence", status: 400 }));
    }
  });

  it("routes main categories with blinded IDs, volatile cache, preview/health redaction, and 4096B truncation", async () => {
    const h = await rtHarness();
    h.onPersist.mockClear();
    h.store.updateDeviceState("phone", { pendingBadgeCount: 97 });
    for (const kind of ["reply_completed", "attention_required", "run_failed", "assistant_alert"] as const) {
      h.notify({ kind, id: "notice-" + kind, urgency: kind === "assistant_alert" ? "high" : "normal" });
    }
    await h.flush();
    const sent = h.alerts();
    expect([sent.map((p) => p.wire.badge), sent.map((p) => p.wire.urgent)]).toEqual([[98, 99, 99, 99], [false, true, false, true]]);
    const key = e2eeKey("phone");
    for (const { wire, inner } of sent) {
      expect(inner).toMatchObject({ dst: { kind: "topic", topicId: "design", hubId: "studio" }, t: "Studio agent", st: "Design [hidden]" });
      expect([wire.collapseIdHash, inner.b.includes("Reply")]).toEqual([blindId("hub", "notice-" + inner.kind, key), false]);
    }
    expect(h.onPersist).not.toHaveBeenCalled();
    const cache = JSON.parse(fs.readFileSync(path.join(h.stateDir, "cache/apns-runtime-state.json"), "utf8"));
    expect(cache.devices.phone).toMatchObject({ pendingBadgeCount: 99, lastSuccessAt: epoch });
    expect(fs.readFileSync(path.join(h.stateDir, "apns-devices.json"), "utf8")).not.toMatch(/pendingBadgeCount|lastSuccessAt|consecutiveBadTokenErrors/);

    await h.store.saveConfig({ contentPreview: "none" });
    await h.send();
    expect(h.alerts().at(-1)?.inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
    await h.store.saveConfig({ contentPreview: "full" });
    await h.send();
    expect(h.alerts().at(-1)?.inner.b).toBe("Reply [hidden]");
    await h.send({ summary: "Your heart rate was 74 BPM." });
    expect(h.alerts().at(-1)?.inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });
    const tool = { id: "call-1", name: "kulo_apple_health", argsSummary: "summary", result: { text: "61.73", isError: false } };
    h.events.onTopicView("design", [{ id: 1, role: "assistant", text: "", toolCalls: [tool] }], { busy: false, queuedCount: 0, activeTools: [] });
    h.notify({ topicTitle: "61.73", summary: "Your result was 61.73." });
    h.cards(mkTicket("private-task", "blocked", { title: "61.73", originTopicId: "design" }));
    await h.flush();
    expect(JSON.stringify(h.alerts().slice(-2).map((a) => a.inner))).not.toContain("61.73");
    await h.send({ topicId: "other", summary: "📱界".repeat(2500) });
    const last = h.alerts().at(-1)!;
    expect(Buffer.byteLength(JSON.stringify(buildRelayOuterApnsPayload(last.wire, last.wire.enc)))).toBeLessThanOrEqual(4096);
    expect(last.inner.b.endsWith("…")).toBe(true);
  });

  it("honors fence/pairing/toggle/mute/freshness, natural-language health, and reload failure isolation", async () => {
    const h = await rtHarness();
    h.clock.barrier = true;
    h.notify();
    h.clock.barrier = false;
    h.devices.enabled = false;
    h.notify();
    h.devices.enabled = true;
    h.notify({ createdAt: epoch - 300_001 });
    await h.register("phone", { mutedCategories: ["reply_completed"] });
    h.notify();
    await h.store.saveConfig({ pushRelayEnabled: false });
    h.notify();
    await h.store.saveConfig({ pushRelayEnabled: true });
    await h.register("phone", { mutedCategories: [] });
    h.regIds.delete("phone");
    await h.send();
    expect(h.reqs()).toHaveLength(0);
    h.regIds.add("phone");
    await h.store.saveConfig({ contentPreview: "full" });
    h.events.onTopics([mkTopic("design", { title: "Deployment steps", lastMessagePreview: "The next step is a rebuild." })]);
    await h.send({ summary: "The next step is a rebuild. Review the deployment steps." });
    expect(h.alerts().at(-1)?.inner.b).toBe("The next step is a rebuild. Review the deployment steps.");
    const samples = [
      "Your weight today is 72.4 kg and your oxygen saturation is 96%.", "You walked 12,340 steps.",
      "Steps: 16,000", "Resting pulse was 68.", "你的呼吸率是每分钟 16 次", "Your standing minutes averaged 21.",
    ];
    for (const summary of samples) h.notify({ summary });
    await h.flush();
    for (const a of h.alerts().slice(1)) expect(a.inner).toMatchObject({ t: "Kulo", b: "You have a new notification." });

    const cfgFile = path.join(h.stateDir, "apns-config.json");
    const saved = fs.readFileSync(cfgFile);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      fs.writeFileSync(cfgFile, "{bad input");
      const failing = h.runtime.reloadFromDisk();
      expect(h.runtime.ready).toBe(failing);
      await nextTurn();
      await expect(failing).rejects.toThrow();
      expect(warn).toHaveBeenCalledWith("APNs state could not be loaded.");
      fs.writeFileSync(cfgFile, saved);
      expect(h.runtime.reloadFromDisk()).toBe(h.runtime.ready);
      await h.runtime.ready;
      expect((await h.runtime.sendTestPush({})).results[0]?.ok).toBe(true);
    } finally {
      warn.mockRestore();
    }
    const n = h.reqs().length;
    await h.runtime.onDeviceRemoved("phone");
    expect(h.store.getDevice("phone")).toBeUndefined();
    await h.send();
    expect(h.reqs()).toHaveLength(n);
  });

  it("seeds startup state, deduplicates situations, emits task alerts, and throttles badge sync hints", async () => {
    const h = await rtHarness({ topics: [mkTopic("old", { origin: "proactive" })], tickets: [mkTicket("old-task", "blocked")] });
    h.events.onTopics([mkTopic("old", { origin: "proactive" }), mkTopic("gone", { origin: "proactive", deletedAt: epoch })]);
    h.cards(mkTicket("old-task", "blocked"), mkTicket("task", "running"), mkTicket("other", "waiting", { waiting: { since: epoch, reason: "time" } }));
    h.notify({ id: "once", kind: "assistant_alert", dedupeKey: "situation:release" });
    h.events.onTopics([mkTopic("new", { origin: "proactive", situationId: "release" })]);
    h.notify({ id: "once", kind: "assistant_alert" });
    h.cards(mkTicket("task", "waiting", { waiting: { since: epoch, reason: "user", detail: "private-placeholder" } }));
    h.cards(mkTicket("task", "failed", { recovery: { state: "recovering", attempts: 1, startedAt: epoch, deadlineAt: epoch + 100 } }));
    await h.flush();
    expect(h.alerts().map((a) => a.inner.kind)).toEqual(["assistant_alert", "ticket_attention"]);
    expect(h.alerts()[1]?.inner).toMatchObject({ dst: { kind: "task", ticketId: "task", hubId: "studio" } });
    expect(h.alerts()[1]?.wire.collapseIdHash).toBe(blindId("blocked", "task", e2eeKey("phone")));
    h.clock.now += 300_001;
    h.events.onTopics([mkTopic("fresh", { origin: "proactive", situationId: "release", createdAt: h.clock.now })]);
    await h.flush();
    h.cards(mkTicket("task", "failed", { updatedAt: h.clock.now, recovery: { state: "exhausted", attempts: 2, startedAt: epoch, deadlineAt: epoch + 100 } }));
    await h.flush();
    expect(h.alerts().slice(2).map((a) => a.inner.kind)).toEqual(["proactive_topic", "ticket_failed"]);
    expect(h.alerts()[2]?.inner).toMatchObject({ dst: { topicId: "fresh" } });
    const gen = h.store.credentialGeneration;
    h.clock.topicList = [mkTopic("replicated", { origin: "proactive" })];
    h.clock.ticketBoard = [mkTicket("replicated-task", "blocked")];
    await h.runtime.reloadFromDisk();
    h.events.onTopics(h.clock.topicList);
    h.cards(...h.clock.ticketBoard);
    await h.flush();
    expect([h.store.credentialGeneration > gen, h.alerts().length]).toEqual([true, 4]);

    const b = await rtHarness({ sharesBadgeOwner: (s, t) => s === "phone" && t === "tablet" });
    await b.register("tablet");
    const ws = { readyState: 1 };
    await b.send();
    b.runtime.onSocketOpen(ws, "phone", "foreground");
    b.runtime.onClientPresence(ws, "foreground");
    await vi.waitFor(() => expect(b.reqs().filter((r) => r.pushType === "e2ee_background")).toHaveLength(1));
    const hint = b.reqs().at(-1)!;
    expect([hint.relayToken, b.open(hint)]).toEqual([grant("tablet").relayToken, { kind: "sync_hint", badge: 0 }]);
    b.runtime.onClientPresence(ws, "background");
    await b.send();
    b.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    expect(b.reqs().filter((r) => r.pushType === "e2ee_background")).toHaveLength(1);
    b.clock.now += 60_000;
    b.runtime.onClientPresence(ws, "background");
    await b.send();
    b.runtime.onClientPresence(ws, "foreground");
    await vi.waitFor(() => expect(b.reqs().filter((r) => r.pushType === "e2ee_background")).toHaveLength(2));
  });

  it.each([["unknown", undefined], ["different", () => false]] as const)("clears only opener when badge owner is %s", async (_l, sharesBadgeOwner) => {
    const h = await rtHarness({ sharesBadgeOwner });
    await h.register("tablet");
    await h.send();
    const ws = { readyState: 1 };
    h.runtime.onSocketOpen(ws, "phone");
    h.runtime.onClientPresence(ws, "foreground");
    await nextTurn();
    expect([h.reqs().filter((r) => r.pushType === "e2ee_background").length, h.badge("phone"), h.badge("tablet")]).toEqual([0, 0, 1]);
  });
});

describe("iPhone and Apple Watch notification routing", () => {
  it.each(["WebSocket", "HTTPS"])("suppresses phone+Watch for foreground phone on %s", async (tr) => {
    const h = await rtHarness();
    await h.regWatch();
    if (tr === "WebSocket") h.runtime.onSocketOpen({ readyState: 1 }, "phone", "foreground");
    else h.mobilePresence.report("phone", { presence: "foreground" });
    h.notify();
    await h.send({ breakthroughForeground: true });
    expect(h.toks()).toEqual([grant("phone").relayToken]);
    h.relaySender.send.mockClear();
    h.mobilePresence.report("watch", { presence: "background", transportRoute: "public", detachedDirect: true });
    h.clock.now += 14_999;
    await h.send();
    expect(h.reqs()).toHaveLength(0);
    await h.send({ breakthroughForeground: true });
    expect(h.toks().sort()).toEqual([grant("phone").relayToken, grant("watch").relayToken].sort());
    h.relaySender.send.mockClear();
    h.clock.now++;
    await h.send();
    expect(h.reqs()).toHaveLength(2);
  });

  it.each(["background", "locked"])("mirrors nearby Watch to iPhone when phone is %s", async (st) => {
    const h = await rtHarness();
    await h.regWatch();
    if (st === "background") h.mobilePresence.report("phone", { presence: "background" });
    h.notify({ dedupeKey: "release-reply" });
    h.notify({ dedupeKey: "release-reply" });
    h.cards(mkTicket("blocked", "blocked"), mkTicket("waiting", "waiting", { waiting: { since: epoch, reason: "user" } }));
    h.events.onTopics([mkTopic("new", { origin: "proactive" })]);
    await h.flush();
    expect(h.toks()).toEqual(Array(4).fill(grant("phone").relayToken));
    const k = e2eeKey("phone");
    const sent = h.alerts().map(({ wire }) => [wire.collapseIdHash, wire.category]);
    expect(sent).toHaveLength(4);
    expect(sent).toEqual(expect.arrayContaining([
      [blindId("hub", "release-reply", k), "KULO_HUB_NOTIFICATION"],
      [blindId("blocked", "blocked", k), "KULO_TICKET_ATTENTION"],
      [blindId("blocked", "waiting", k), "KULO_TICKET_ATTENTION"],
      [blindId("hub", "proactive.new", k), "KULO_PROACTIVE_PUSH"],
    ]));
  });

  it("handles detached Watch retry/expiry, grantless phone fallback, identity reload, and companion read sync", async () => {
    const h = await rtHarness();
    expect(await h.regWatch()).toMatchObject({ bundleIdMatches: true, apnsReady: true, activeRoute: "pushRelay" });
    const detach = () => h.mobilePresence.report("watch", { presence: "background", detachedDirect: true, transportRoute: "public" });
    detach();
    await h.send({ dedupeKey: "same-on-both" });
    expect(h.toks().sort()).toEqual([grant("phone").relayToken, grant("watch").relayToken].sort());
    const wRetry = h.inputs().find((i) => i.request.relayToken === grant("watch").relayToken)!.shouldSend!;
    expect(wRetry()).toBe(true);
    h.mobilePresence.report("phone", { watchLinkState: { watchDeviceId: "watch", reachable: true } });
    expect(wRetry()).toBe(false);
    h.relaySender.send.mockClear();
    await h.send();
    expect(h.toks()).toEqual([grant("phone").relayToken]);
    h.clock.now++;
    detach();
    h.clock.now += 120_001;
    h.relaySender.send.mockClear();
    await h.send();
    expect(h.toks()).toEqual([grant("phone").relayToken]);

    const devFile = path.join(h.stateDir, "apns-devices.json");
    const leg = JSON.parse(fs.readFileSync(devFile, "utf8"));
    delete leg.devices.phone.platform;
    leg.devices.watch.companionDeviceId = "tablet";
    fs.writeFileSync(devFile, JSON.stringify(leg));
    await h.runtime.reloadFromDisk();
    expect(h.store.getDevice("phone")).toMatchObject({ platform: "ios" });
    expect(h.store.getDevice("watch")).toMatchObject({ platform: "watchos", companionDeviceId: "phone" });
    h.ids.set("watch", { platform: "watchos" });
    h.runtime.onSocketOpen({ readyState: 1 }, "phone", "foreground");
    h.relaySender.send.mockClear();
    await h.send();
    expect([h.toks(), h.store.getDevice("watch")?.companionDeviceId]).toEqual([[grant("watch").relayToken], undefined]);

    const f2 = await rtHarness();
    await f2.regWatch();
    await f2.store.removeDevice("phone");
    f2.mobilePresence.report("phone", { presence: "foreground" });
    await f2.send();
    expect(f2.reqs()).toHaveLength(0);
    f2.mobilePresence.report("phone", { presence: "background" });
    await f2.send();
    await f2.store.registerDevice("phone", { apnsToken: stdTok, bundleId: "io.kulo.app", environment: "sandbox" }, { protocolVersion: 2 });
    await f2.send();
    expect(f2.toks()).toEqual([grant("watch").relayToken, grant("watch").relayToken]);
    f2.relaySender.send.mockClear();
    await f2.register("watch", { apnsToken: watchTok, bundleId: watchBundle, mutedCategories: ["reply_completed"] });
    f2.notify();
    f2.mobilePresence.report("watch", { presence: "foreground", visibleTopicId: "design" });
    await f2.send({ kind: "run_failed" });
    expect(f2.reqs()).toHaveLength(0);

    const c = await rtHarness();
    await c.regWatch();
    await c.regWatch("second-watch", repTok);
    await c.register("tablet");
    const read = async (from: string, topicReadAt: Record<string, number>) => {
      const r = c.mobilePresence.report(from, { topicReadAt });
      await c.runtime.onTopicsRead(from, r.advancedTopicIds);
    };
    await read("watch", { first: epoch, second: epoch });
    await read("watch", { first: epoch - 10, second: epoch });
    const hints = c.reqs().map((w) => {
      const inner = c.open(w);
      return [w.pushType, w.relayToken, inner.kind === "sync_hint" ? inner.clearedTopicId : ""];
    });
    expect(hints.sort()).toEqual([
      ["e2ee_background", grant("phone").relayToken, "first"],
      ["e2ee_background", grant("phone").relayToken, "second"],
      ["e2ee_background", grant("second-watch").relayToken, "first"],
      ["e2ee_background", grant("second-watch").relayToken, "second"],
    ].sort());
    const sib = c.inputs().find((i) => i.request.relayToken === grant("second-watch").relayToken)!;
    expect(sib.shouldSend?.()).toBe(true);
    c.ids.set("second-watch", { platform: "watchos", companionDeviceId: "tablet" });
    expect(sib.shouldSend?.()).toBe(false);
    await c.store.removeDevice("phone");
    c.relaySender.send.mockClear();
    c.clock.now++;
    await read("phone", { first: c.clock.now });
    expect(c.toks()).toEqual([grant("watch").relayToken]);
    c.relaySender.send.mockClear();
    await c.send({ topicId: "first", createdAt: epoch });
    expect([c.toks(), c.alerts()[0]?.wire.badge]).toEqual([[grant("tablet").relayToken], 1]);

    const c2 = await rtHarness();
    await c2.regWatch();
    const firstHint = Promise.withResolvers<ApnsRelaySendResult>();
    let blocked = false;
    c2.relaySender.send.mockImplementation(async (inp) => {
      if (!blocked && inp.request.pushType === "e2ee_background") {
        blocked = true;
        return firstHint.promise;
      }
      return { ok: true, status: 200 };
    });
    const cursors = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ["topic-" + i, epoch]));
    const { advancedTopicIds } = c2.mobilePresence.report("phone", { topicReadAt: cursors });
    const reading = c2.runtime.onTopicsRead("phone", advancedTopicIds);
    c2.notify({ topicId: "unread" });
    await vi.waitFor(() => expect(c2.reqs()).toHaveLength(2));
    expect(c2.alerts()[0]?.inner.dst).toMatchObject({ topicId: "unread" });
    firstHint.resolve({ ok: true, status: 200 });
    await Promise.all([reading, c2.flush()]);
    const cleared = c2.reqs().flatMap((w) => {
      if (w.pushType !== "e2ee_background") return [];
      const inner = c2.open(w);
      return inner.kind === "sync_hint" && inner.clearedTopicId ? [inner.clearedTopicId] : [];
    });
    expect(cleared).toEqual(Object.keys(cursors));
  });
});

describe("APNs fencing, queue bounds, and store promotion", () => {
  it("fences handover/config rotation, bounds concurrency=2/queue=64, and reconciles promoted stores", async () => {
    const f = await rtHarness();
    const old = Promise.withResolvers<ApnsRelaySendResult>();
    f.relaySender.send.mockImplementationOnce(() => old.promise);
    const oldPush = f.runtime.sendTestPush({});
    await vi.waitFor(() => expect(f.inputs()).toHaveLength(1));
    const first = f.inputs()[0]!;
    f.clock.barrier = true;
    expect(first.shouldSend?.()).toBe(false);
    f.clock.barrier = false;
    expect(first.shouldSend?.()).toBe(true);
    await f.store.saveConfig({ contentPreview: "none" });
    expect(first.shouldSend?.()).toBe(false);
    old.resolve({ ok: false, status: 503, reason: "ServiceUnavailable" });
    await oldPush;
    expect(f.store.getDeviceState("phone").lastErrorCode).toBeUndefined();

    const q = await rtHarness();
    let inflight = 0;
    let peak = 0;
    const rel = Promise.withResolvers<void>();
    q.relaySender.send.mockImplementation(async () => {
      peak = Math.max(++inflight, peak);
      await rel.promise;
      inflight--;
      return { ok: true, status: 200 };
    });
    await q.store.saveConfig({ contentPreview: "full" });
    q.notify();
    q.notify();
    for (let i = 0; i < 65; i++) q.notify({ id: "queued-" + i });
    q.notify({ id: "queued-64", summary: "newest copy" });
    await vi.waitFor(() => expect(q.reqs()).toHaveLength(2));
    expect(q.badge()).toBe(2);
    rel.resolve();
    await q.flush();
    const k = e2eeKey("phone");
    expect([peak, q.reqs().length, q.badge(), q.alerts().at(-1)?.inner.b]).toEqual([2, 66, 66, "newest copy"]);
    expect(q.alerts().some((a) => a.wire.collapseIdHash === blindId("hub", "queued-0", k))).toBe(false);
    expect(q.alerts().filter((a) => a.wire.collapseIdHash === blindId("hub", "queued-64", k))).toHaveLength(1);

    const pDir = useTempDir("kulo-apns-prom-");
    const sDir = useTempDir("kulo-apns-stby-");
    const mkOpts = (stateDir: string, onPersist: () => void) => ({
      stateDir, onPersist, env: {}, devices: { isMobilePrincipal: (id: string) => id === "phone" },
      connectionManager: { localVault: testVault(stateDir), rememberSecrets: () => {} },
    });
    const prim = new ApnsStore(mkOpts(pDir, vi.fn()));
    await prim.ready;
    prim.registerDevice("phone", regFix);
    const repl = () => fs.copyFileSync(path.join(pDir, "apns-devices.json"), path.join(sDir, "apns-devices.json"));
    repl();
    const dirty = vi.fn();
    const stby = new ApnsStore(mkOpts(sDir, dirty));
    await stby.ready;
    stby.updateDeviceState("phone", { pendingBadgeCount: 5, consecutiveBadTokenErrors: 1, lastErrorCode: "BadDeviceToken", lastErrorAt: 123, lastSuccessAt: 122 });
    prim.registerDevice("phone", { ...regFix, apnsToken: randomBytes(32).toString("hex"), tokenGeneration: 4 });
    repl();
    await stby.reloadFromDisk();
    const st = stby.getDeviceState("phone");
    expect([st.pendingBadgeCount, st.consecutiveBadTokenErrors, st.lastErrorAt, st.lastErrorCode, st.lastSuccessAt]).toEqual([5, 0, undefined, undefined, undefined]);
    expect(dirty).not.toHaveBeenCalled();

    const rDir = useTempDir("kulo-apns-rec-");
    const lv = testVault(rDir);
    const paired = new Set(["a", "b"]);
    const onPersist = vi.fn();
    const rOpts = { stateDir: rDir, connectionManager: { localVault: lv, rememberSecrets: vi.fn() }, onPersist, devices: { isMobilePrincipal: (id: string) => paired.has(id) } };
    const store = new ApnsStore(rOpts);
    await store.ready;
    await store.saveConfig({ pushRelayEnabled: true });
    const a = await store.registerDevice("a", { ...regFix, pushRelay: grant("a"), e2ee: e2eeKey("a") }, { protocolVersion: 2 });
    await store.registerDevice("b", { ...regFix, apnsToken: randomBytes(32).toString("hex"), pushRelay: grant("b"), e2ee: e2eeKey("b") }, { protocolVersion: 2 });
    onPersist.mockClear();
    store.updateDeviceState("a", { pendingBadgeCount: 3, consecutiveBadTokenErrors: 1, lastSuccessAt: Date.now() });
    expect(fs.statSync(path.join(rDir, "cache", "apns-runtime-state.json")).mode & 0o777).toBe(0o600);
    expect(onPersist).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(rDir, "apns-devices.json"), "utf8")).not.toMatch(/pendingBadgeCount|consecutiveBadTokenErrors|lastSuccessAt/);
    paired.delete("b");
    const promoted = new ApnsStore(rOpts);
    await promoted.ready;
    expect(promoted.listDevices().map((d) => d.deviceId)).toEqual(["a"]);
    const oldGen = store.credentialGeneration;
    await store.reloadFromDisk();
    expect([store.credentialGeneration > oldGen, store.getDevice("a")?.tokenGeneration, store.getDeviceState("a").pendingBadgeCount]).toEqual([true, a.tokenGeneration, 3]);
    vi.spyOn(lv, "ready").mockResolvedValue({ available: false, error: "connection_vault_locked" });
    await store.reloadFromDisk();
    expect(store.getConfigView(false)).toMatchObject({ vaultAvailable: false, vaultError: "connection_vault_locked" });
  });
});

async function jsonRes<T = Record<string, unknown>>(pending: Promise<Response>, expected = 200): Promise<T> {
  const res = await pending;
  expect(res.headers.get("cache-control")).toContain("no-store");
  const data = (await res.json()) as T & { code?: string };
  expect(res.status, data.code).toBe(expected);
  return data;
}

describe("APNs HTTP routes", () => {
  let fx: HubFixture;
  let connTok = "";
  let cToks: { desktop: string; ssh: string };
  let delivered: ReturnType<typeof vi.spyOn>;
  const pairedIds: string[] = [];

  const req = (r: string, m = "GET", b?: unknown, t = HUB_TEST_ADMIN_TOKEN, h: Record<string, string> = {}) =>
    fetch(fx.server!.url + r, {
      method: m,
      headers: { ...(t ? { authorization: "Bearer " + t } : {}), ...(b !== undefined ? { "content-type": "application/json" } : {}), ...h },
      ...(b === undefined ? {} : { body: JSON.stringify(b) }),
    });
  const connH = () => ({ "x-kulo-connector": connTok, "x-forwarded-proto": "https" });
  const push = (r: string, m = "GET", b?: unknown, t = HUB_TEST_ADMIN_TOKEN, h?: Record<string, string>) => req("/api/mobile/push/" + r, m, b, t, h);
  const mob = (p: MobilePairingProfile, r: string, m = "GET", b?: unknown, h: Record<string, string> = {}) => push(r, m, b, p.clientToken, { ...connH(), ...h });
  async function pair(name: string, comp?: MobilePairingProfile) {
    const inv = await jsonRes<MobileInvitation>(
      comp
        ? req("/api/mobile/invitations", "POST", { targetPlatform: "watchos", deviceNameHint: name }, comp.clientToken, connH())
        : req("/api/mobile/invitations", "POST", { name }),
      201,
    );
    const data = JSON.parse(Buffer.from(new URL(inv.qrValue).searchParams.get("data")!, "base64url").toString()) as MobileInvitationData;
    const prof = await jsonRes<MobilePairingProfile>(req("/api/mobile/pair", "POST", {
      invitationId: data.invitationId, invitationToken: data.invitationToken, installationId: randomUUID(), attemptId: randomUUID(),
      deviceName: name, info: { hostname: name, platform: comp ? "watchos" : "ios", arch: "arm64", release: "18", cpu: "", memoryBytes: 0, ips: [] },
    }, "", connH()));
    pairedIds.push(prof.deviceId);
    return prof;
  }

  beforeAll(async () => {
    const hubId = randomUUID();
    cToks = { desktop: randomUUID(), ssh: randomUUID() };
    const status: MobileConnectorStatus = {
      hubId, spkiSHA256: "a".repeat(64), candidates: [{ route: "lan", origin: "https://192.0.2.10:7789" }],
      tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
    };
    vi.spyOn(MobileConnector.prototype, "ensure").mockResolvedValue(status);
    vi.spyOn(MobileConnector.prototype, "status").mockImplementation(async function (this: MobileConnector) {
      connTok = this.token;
      return status;
    });
    delivered = vi.spyOn(ApnsRelaySender.prototype, "send").mockImplementation(async () => ({ ok: true, status: 200, apnsId: randomUUID() }));
    const stateDir = useTempDir("kulo-apns-routes-", { autoCleanup: false });
    fs.writeFileSync(path.join(stateDir, "devices.json"), JSON.stringify({
      version: 1, enabled: true, hubId,
      devices: Object.entries(cToks).map(([id, clientToken]) => ({
        id, name: id, kind: id === "ssh" ? "ssh" : "reverse-ws", rootDir: "", pairedAt: Date.now(), clientToken, envToken: randomUUID(),
      })),
    }), { mode: 0o600 });
    fx = await createHubFixture({ autoCleanup: false, http: true, config: { stateDir } });
  });

  afterEach(async () => {
    for (const id of pairedIds.splice(0).reverse()) await req("/api/devices/" + id, "DELETE", { force: true }).catch(() => {});
    await push("config", "PUT", { pushRelayEnabled: false, contentPreview: "title" }).catch(() => {});
    delivered.mockClear();
  });

  afterAll(async () => {
    try {
      await fx?.close();
    } finally {
      vi.restoreAllMocks();
      if (fx) fs.rmSync(fx.stateDir, { recursive: true, force: true });
    }
  });

  it("enforces auth/channel trust, rejects query/SSH/cross-site/forwarded/oversized/legacy inputs, and persists config", async () => {
    const phone = await pair("Phone");
    for (const tok of ["", randomUUID(), phone.envToken]) {
      await jsonRes(push("status", "GET", undefined, tok), 401);
      await jsonRes(push("register", "POST", regFix, tok, { "x-real-ip": "192.0.2.2" }), 401);
    }
    expect(await jsonRes(push("register", "POST", regFix, phone.clientToken), 403)).toMatchObject({ code: "mobile_tls_required" });
    const rejected: Array<[Promise<Response>, number]> = [
      [push("status?token=" + phone.clientToken, "GET", undefined, "", connH()), 403],
      [mob(phone, "status?token=unused"), 403], [mob(phone, "status", "GET", undefined, { "x-real-ip": "192.0.2.5" }), 403],
      [mob(phone, "register", "POST", regFix, { "sec-fetch-site": "cross-site" }), 403],
      [mob(phone, "test", "POST", {}, { origin: "https://example.test" }), 403],
      [push("config", "GET", undefined, HUB_TEST_ADMIN_TOKEN, { "x-forwarded-proto": "https" }), 403],
      [push("status", "GET", undefined, cToks.desktop, connH()), 403],
      [mob(phone, "register", "POST", { ...regFix, deviceId: "other" }), 400],
      [mob(phone, "register", "POST", { ...regFix, apnsToken: "short" }), 400],
      [mob(phone, "register", "POST", { ...regFix, appVersion: "x".repeat(16 * 1024) }), 413],
      [push("config", "PUT", { contentPreview: "x".repeat(16 * 1024) }), 413],
      [push("config", "POST", {}), 405], [push("config", "DELETE"), 405],
    ];
    for (const [p, code] of rejected) await jsonRes(p, code);
    for (const m of ["GET", "PUT"]) {
      const b = m === "PUT" ? { pushRelayEnabled: false } : undefined;
      expect(await jsonRes(mob(phone, "config", m, b), 403)).toMatchObject({ code: "device_owner_control_required" });
      expect(await jsonRes(push("config", m, b, cToks.ssh), 403)).toMatchObject({ code: "device_owner_control_required" });
      await jsonRes(push("config?token=" + HUB_TEST_ADMIN_TOKEN, m, b, ""), 403);
      await jsonRes(push("config?token=unused", m, b), 403);
    }
    const sshRoutes = [["status", "GET"], ["test", "POST", {}], ["register", "POST", regFix], ["register", "DELETE"], ["live-activity", "POST", {}], ["live-activity/ticket", "DELETE"]] as const;
    for (const [r, m, b] of sshRoutes) await jsonRes(push(r, m, b, cToks.ssh, connH()), 403);
    expect(await jsonRes(push("config", "GET", undefined, cToks.desktop))).toMatchObject({
      canManageApnsCredentials: true, contentPreview: "title", vaultAvailable: true, pushRelayEnabled: false, relayPolicy: { enabled: false }, registeredDevices: [],
    });
    const badCfg = [
      { enabled: true }, { keyId: "A123456789", teamId: "B123456789" },
      { privateKeyPem: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" },
      { proxyUrl: "http://proxy.example.test:3128" }, { contentPreview: "invalid" },
    ];
    for (const b of badCfg) expect(await jsonRes(push("config", "PUT", b), 400)).toMatchObject({ code: "invalid_apns_request" });
    const saved = ApnsPushConfigViewSchema.parse(await jsonRes(push("config", "PUT", { pushRelayEnabled: true, contentPreview: "full" })));
    expect(saved).toMatchObject({ pushRelayEnabled: true, relayPolicy: { enabled: true, origin: KULO_OFFICIAL_PUSH_RELAY_ORIGIN }, contentPreview: "full", vaultAvailable: true });
    const cPath = path.join(fx.stateDir, "apns-config.json");
    const rPath = path.join(fx.stateDir, "push-relay.json");
    expect([fs.statSync(cPath).mode & 0o777, fs.statSync(rPath).mode & 0o777]).toEqual([0o600, 0o600]);
    expect(JSON.parse(fs.readFileSync(cPath, "utf8"))).toMatchObject({ version: 1, contentPreview: "full" });
    expect(JSON.parse(fs.readFileSync(rPath, "utf8"))).toMatchObject({ version: 1, enabled: true });
    const off = ApnsPushConfigViewSchema.parse(await jsonRes(push("config", "PUT", { pushRelayEnabled: false })));
    expect(off).toMatchObject({ pushRelayEnabled: false, relayPolicy: { enabled: false }, contentPreview: "full" });
  });

  it("scopes registrations, evicts activities, purges unpairs, enforces test rate limits, and binds Watch", async () => {
    const a = await pair("iPhone");
    const b = await pair("iPad");
    await jsonRes(push("config", "PUT", { pushRelayEnabled: true }));
    const gA = grant("ip", 1, Date.now() + 90 * dayMs);
    const kA = e2eeKey("ip");
    const gB = grant("pd", 1, Date.now() + 90 * dayMs);
    const kB = e2eeKey("pd");
    const regA = await jsonRes(mob(a, "register", "POST", { ...regFix, pushRelay: gA, e2ee: kA }, v2Hdr));
    expect(regA).toMatchObject({ registered: true, deviceId: a.deviceId, apnsReady: true, activeRoute: "pushRelay" });
    expect(await jsonRes(mob(a, "status", "GET", undefined, v2Hdr))).toMatchObject({ apnsReady: true, directReady: false, activeRoute: "pushRelay", deviceRegistered: true });
    expect(await jsonRes(mob(b, "status", "GET", undefined, v2Hdr))).toMatchObject({ deviceRegistered: false });
    await jsonRes(mob(b, "register", "POST", { ...regFix, pushRelay: gB, e2ee: kB }, v2Hdr));
    expect(await jsonRes(mob(a, "status"))).toMatchObject({ deviceRegistered: false });
    await jsonRes(mob(a, "register", "POST", { ...regFix, environment: "production", pushRelay: gA, e2ee: kA }, v2Hdr));
    const storePath = path.join(fx.stateDir, "apns-devices.json");
    expect(fs.statSync(storePath).mode & 0o777).toBe(0o600);
    const laTok = randomBytes(32).toString("hex");
    for (let i = 0; i < 9; i++) await jsonRes(mob(b, "live-activity", "POST", { ticketId: "ticket-" + i, activityId: "act-" + i, pushToken: laTok, environment: "sandbox" }));
    const stB = await jsonRes<MobilePushStatusView>(mob(b, "status", "GET", undefined, v2Hdr));
    expect(stB).toMatchObject({ activeLiveActivityCount: 8, hasPushToStartToken: true, deviceRegistered: true });
    expect(JSON.parse(fs.readFileSync(storePath, "utf8")).devices[b.deviceId].liveActivities).not.toHaveProperty("ticket-0");
    await jsonRes(mob(a, "live-activity/ticket-8", "DELETE"));
    expect(await jsonRes(mob(b, "status"))).toMatchObject({ activeLiveActivityCount: 8 });
    await jsonRes(mob(b, "live-activity/ticket%2D8", "DELETE"));
    await jsonRes(mob(b, "live-activity/%2F", "DELETE"), 400);
    expect(await jsonRes(mob(b, "status"))).toMatchObject({ activeLiveActivityCount: 7 });
    const view = ApnsPushConfigViewSchema.parse(await jsonRes(push("config")));
    expect(view.registeredDevices.find((d) => d.deviceId === b.deviceId)).toMatchObject({
      deviceName: "iPad", tokenPrefix: regFix.apnsToken.slice(0, 8) + "…", activeLiveActivityCount: 7, route: "pushRelay", e2eeStatus: "ready",
    });
    for (const s of [regFix.apnsToken, regFix.pushToStartToken!, laTok, gA.relayToken, gB.relayToken, kA.pushKeyB64Url, kB.pushKeyB64Url]) {
      expect(JSON.stringify([stB, view]).includes(s)).toBe(false);
    }

    let now = Date.now();
    const dSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await jsonRes(push("config", "PUT", { pushRelayEnabled: false }));
      expect(await jsonRes(mob(a, "test", "POST", {}), 409)).toMatchObject({ code: "apns_not_configured" });
      expect(await jsonRes(push("test", "POST", {}), 409)).toMatchObject({ code: "apns_not_configured" });
      await jsonRes(push("config", "PUT", { pushRelayEnabled: true }));
      await jsonRes(mob(a, "test", "POST", {}), 429);
      now += 10_000;
      const selfRes = await jsonRes<ApnsTestPushResponse>(mob(a, "test", "POST", { deviceId: b.deviceId }));
      expect(selfRes.results.map((v) => v.deviceId)).toEqual([a.deviceId]);
      expect(delivered.mock.calls[0]![0].request.relayToken === gA.relayToken).toBe(true);
      expect(await jsonRes(mob(a, "test", "POST", {}), 429)).toMatchObject({ code: "push_test_rate_limited" });
      await jsonRes(mob(b, "test", "POST", {}));
      const allRes = await jsonRes<ApnsTestPushResponse>(push("test", "POST", {}));
      expect(allRes.results.map((v) => v.deviceId).sort()).toEqual([a.deviceId, b.deviceId].sort());
      now += 10_000;
      await jsonRes(mob(a, "test", "POST", {}));
    } finally {
      dSpy.mockRestore();
    }

    await jsonRes(req("/api/devices/" + b.deviceId, "DELETE", { force: true }));
    expect(Object.keys(JSON.parse(fs.readFileSync(storePath, "utf8")).devices)).toEqual([a.deviceId]);
    await jsonRes(mob(b, "status"), 401);
    await jsonRes(mob(a, "register", "DELETE"));
    expect(await jsonRes(mob(a, "status"))).toMatchObject({ deviceRegistered: false, activeLiveActivityCount: 0, hasPushToStartToken: false });

    const watch = await pair("Apple Watch", a);
    const wG = grant("wd", 1, Date.now() + 90 * dayMs);
    const wK = e2eeKey("wd");
    const pReq = { environment: "sandbox", bundleId: "io.kulo.app", apnsToken: randomBytes(32).toString("hex"), pushRelay: gA, e2ee: kA };
    const wReq = { environment: "sandbox", bundleId: watchBundle, token: randomBytes(32).toString("hex"), pushRelay: wG, e2ee: wK };
    await jsonRes(mob(a, "register", "POST", pReq, v2Hdr));
    expect(await jsonRes(mob(watch, "register", "POST", wReq, v2Hdr))).toMatchObject({ deviceId: watch.deviceId, bundleIdMatches: true, apnsReady: true, activeRoute: "pushRelay" });
    expect(JSON.parse(fs.readFileSync(storePath, "utf8")).devices[watch.deviceId]).toMatchObject({ platform: "watchos", companionDeviceId: a.deviceId, bundleId: watchBundle });
    const badIds = [
      [a, wReq], [a, { ...pReq, platform: "watchos" }], [a, { ...pReq, companionDeviceId: watch.deviceId }],
      [watch, { ...wReq, platform: "ios" }], [watch, { ...wReq, companionDeviceId: randomUUID() }], [watch, { ...wReq, bundleId: "io.kulo.app" }],
    ] as const;
    for (const [peer, body] of badIds) expect(await jsonRes(mob(peer, "register", "POST", body, v2Hdr), 403)).toMatchObject({ code: "apns_device_identity_mismatch" });
    await jsonRes(mob(watch, "register", "POST", { ...wReq, apnsToken: wReq.token }, v2Hdr), 400);
    expect(await jsonRes(mob(watch, "register", "POST", { ...wReq, platform: "watchos", companionDeviceId: a.deviceId }, v2Hdr))).toMatchObject({ activeRoute: "pushRelay" });
    delivered.mockClear();
    await jsonRes(mob(watch, "test", "POST", {}));
    expect(delivered.mock.calls.map(([i]) => i.request.relayToken)).toEqual([wG.relayToken]);
    delivered.mockClear();
    const readAt = Date.now() - 10;
    for (const [src, cur] of [[a, readAt], [a, readAt], [watch, readAt + 1]] as const) {
      const r = await req("/api/mobile/presence", "POST", { topicReadAt: { design: cur } }, src.clientToken, connH());
      expect(r.status).toBe(200);
    }
    await vi.waitFor(() => expect(delivered.mock.calls.map(([i]) => i.request.relayToken)).toEqual([wG.relayToken, gA.relayToken]));
    expect(openInner(delivered.mock.calls[0]![0].request, wK)).toEqual({ kind: "sync_hint", clearedTopicId: "design" });
    expect(openInner(delivered.mock.calls[1]![0].request, kA)).toEqual({ kind: "sync_hint", clearedTopicId: "design" });
  });

  it("fast-paths WS presence during snapshot/handover, requires loopback/TLS, and recovers locked vault", async () => {
    const phone = await pair("iPhone");
    await jsonRes(mob(phone, "register", "POST", regFix));
    expect(await jsonRes(req("/api/mobile/info", "GET", undefined, "", connH()))).toMatchObject({ supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES] });
    const views = vi.spyOn(ApnsStore.prototype, "getConfigView");
    const getView = () => jsonRes<ApnsPushConfigView>(push("config"));
    await getView();
    const store = views.mock.instances.at(-1)!;
    views.mockRestore();
    const badge = () => store.getDeviceState(phone.deviceId).pendingBadgeCount;
    const state = async () => (await getView()).registeredDevices.find((d) => d.deviceId === phone.deviceId);
    store.updateDeviceState(phone.deviceId, { pendingBadgeCount: 7 });
    const dial = (q = "") => connectWsClient<HubToClientMessage>(fx.server!.url + "/ws/client" + q, { headers: { ...connH(), authorization: "Bearer " + phone.clientToken } });
    for (const q of ["", "?presence=unknown", "?presence=foreground"]) {
      const c = await dial(q);
      expect(await state()).toMatchObject({ online: true, foreground: q === "?presence=foreground" });
      expect(badge()).toBe(7);
      await c.close();
    }
    const orig = fx.hub.getFullClientSnapshot.bind(fx.hub);
    const gate = Promise.withResolvers<void>();
    vi.spyOn(fx.hub, "getFullClientSnapshot").mockImplementationOnce(async (...a) => {
      await gate.promise;
      return orig(...a);
    });
    const c = await dial("?presence=background");
    const pres = async (requestId: string, fields: Record<string, unknown>, isErr = false) => {
      c.send({ type: "client.presence", requestId, ...fields });
      const msg = await c.waitForJson((m) => "requestId" in m && m.requestId === requestId, 3000);
      expect(msg).toMatchObject({ type: isErr ? "hub.error" : "hub.ack", action: "client.presence", requestId, ...(isErr ? { code: "invalid_presence" } : {}) });
    };
    fx.hub.beginHandoverBarrier(10_000);
    try {
      await pres("invalid", { state: "away" }, true);
      await pres("invalid-seq", { state: "foreground", seq: -1 }, true);
      await pres("invalid-topic", { state: "foreground", activeTopicId: {} }, true);
      expect(badge()).toBe(7);
      await pres("bg", { state: "background", seq: 3 });
      await pres("stale", { state: "foreground", seq: 2 });
      expect(badge()).toBe(7);
      await pres("ok", { state: "foreground", activeTopicId: "root", seq: 4 });
      expect(await state()).toMatchObject({ online: true, foreground: true });
      expect([badge(), c.messages.some((m) => m.type === "hub.snapshot")]).toEqual([0, false]);
    } finally {
      fx.hub.releaseHandoverBarrier();
      gate.resolve();
    }
    expect(await c.waitForJson((m) => m.type === "hub.snapshot")).toMatchObject({ supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES] });

    const tDir = useTempDir("kulo-apns-tls-");
    const devs = {
      enabled: true, localNodeId: "host", authenticateClient: () => undefined, isLocalPrincipal: (id: string) => id === "host",
      isActivePairedPrincipal: () => false, isMobilePrincipal: () => false, isSshPrincipal: () => false,
    };
    const tStore = new ApnsStore({ stateDir: tDir, devices: devs, connectionManager: { localVault: testVault(tDir), rememberSecrets: () => {} } });
    const rt = {
      store: tStore, ready: tStore.ready, reloadFromDisk: () => tStore.reloadFromDisk(),
      isDeviceOnline: () => false, isDeviceActivelyForeground: () => false, sendTestPush: async () => ({ results: [] }),
    };
    async function through(socket: Socket, method: string) {
      Object.defineProperty(socket, "remoteAddress", { value: "192.0.2.2" });
      try {
        const parsedUrl = new URL("https://hub.test/api/mobile/push/config");
        const r = new http.IncomingMessage(socket);
        r.method = method;
        r.headers = { host: parsedUrl.host, authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN };
        const authority = resolveHubRequestAuthority({ req: r, parsedUrl, hubAdminToken: HUB_TEST_ADMIN_TOKEN, devices: devs, requestOrigin: () => parsedUrl.origin });
        expect(authority.hasOwnerHubControl).toBe(true);
        let v: unknown;
        await handleApnsRoutes({
          req: r, res: new http.ServerResponse(r), authority, parsedUrl, pathname: parsedUrl.pathname,
          readJsonObject: async () => ({ pushRelayEnabled: false }),
          sendJson: (_, s, p) => {
            expect(s).toBe(200);
            v = p;
          },
        }, { runtime: rt, requireMobileConnector: () => { throw new Error("Unexpected"); }, mobileTestRequests: new Map() });
        return v;
      } finally {
        socket.destroy();
      }
    }
    expect(await through(new Socket(), "GET")).toMatchObject({ canManageApnsCredentials: false });
    await expect(through(new Socket(), "PUT")).rejects.toMatchObject({ status: 403, code: "apns_secure_transport_required" });
    expect(await through(new TLSSocket(new Socket(), { isServer: true }), "PUT")).toMatchObject({ canManageApnsCredentials: true });

    const lDir = useTempDir("kulo-apns-lock-");
    const sv = testVault(lDir);
    const lStore = new ApnsStore({ stateDir: lDir, env: {}, devices: { isMobilePrincipal: (id) => id === "phone" }, connectionManager: { localVault: sv, rememberSecrets: () => {} } });
    await lStore.ready;
    await lStore.saveConfig({ pushRelayEnabled: true });
    await lStore.registerDevice("phone", { ...regFix, pushRelay: grant("lp"), e2ee: e2eeKey("lp") }, { protocolVersion: 2 });
    let locked = true;
    const vault = testVault(lDir, () => (locked ? "connection_vault_locked" : undefined));
    expect(await vault.storedRefs()).toEqual(["apns:device:phone"]);
    await expect(vault.refs()).rejects.toMatchObject({ code: "connection_vault_locked" });
    const lFx = await createHubFixture({ http: true, hubInit: { connectionVault: vault }, config: { stateDir: lDir } });
    const getCfg = () => jsonRes<ApnsPushConfigView>(
      fetch(lFx.server!.url + "/api/mobile/push/config", { headers: { authorization: "Bearer " + HUB_TEST_ADMIN_TOKEN } }),
    );
    expect(await getCfg()).toMatchObject({ pushRelayEnabled: true, vaultAvailable: false, vaultError: "connection_vault_locked" });
    locked = false;
    expect(await getCfg()).toMatchObject({ pushRelayEnabled: true, vaultAvailable: true });
  });
});
