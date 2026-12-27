import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import * as P from "@kulo/protocol";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { setSubconsciousRuntimeModeInTx } from "../packages/hub/src/subconscious-tending.js";
import { createHubFixture, textTurn, sendAndWait, seedKuloTicket } from "./helpers/hub-harness.js";
import { HubQuietDelivery } from "../packages/hub/src/quiet-delivery.js";
import { registerCleanup } from "./helpers/temp-env.js";
import type { PushQuietEvent } from "../packages/hub/src/push-quiet.js";

const at = Date.UTC(2026, 2, 10, 23, 30);
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const calls: string[] = [];
  const sent: P.MainSessionNotificationEvent[] = [];
  const choice = { notify: true, after: undefined as (() => Promise<void>) | undefined };
  const { hub, identityDir } = await createHubFixture({
    provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
    respond: async req => {
      const prompt = JSON.stringify(req);
      if (!prompt.includes("Independently assess whether to interrupt")) return textTurn("值班系统的服务已经中断。");
      calls.push(prompt);
      await choice.after?.();
      return textTurn(JSON.stringify(choice.notify ? { notify: true, fact: 0 } : { notify: false }));
    },
  });
  const { harness, ambientModel } = hub;
  // Only the gate below should see the fixture entry, even if the real watcher wakes later.
  vi.spyOn(hub._rt.quietDelivery, "session").mockResolvedValue(undefined);
  await sendAndWait(hub, "查一下值班系统");
  const entry = (await hub.getTopicView("root")).messages.at(-1)!;
  vi.spyOn(Date, "now").mockReturnValue(at);
  vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
  await ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
  const rule = { ...P.defaultQuietHours("UTC"), revision: 2 };
  await harness.commit(async tx => {
    (await tx.doc(AssistantDoc)).quietHours = rule;
    await setSubconsciousRuntimeModeInTx(tx, "active");
  }, BG);
  const gate = new HubQuietDelivery({
    harness, ambientModel, ledger: hub.assistantLedger, redact: s => s, larkBinding: () => undefined,
    getIdentityDir: () => identityDir, isBlocked: () => false, hubId: () => "here", hasListener: () => true,
    emit: () => { throw new Error("unexpected ordinary alert"); }, emitUrgent: ev => sent.push(ev),
    emitLocalUrgent: ev => sent.push(ev),
  });
  registerCleanup(() => gate.close());
  await gate.start(false);
  const strict = async () => {
    const next = { ...rule, mode: "strict" as const, revision: 3 };
    await harness.commit(async tx => { (await tx.doc(AssistantDoc)).quietHours = next; }, BG);
    gate.changed(next);
  };
  const preference = async (content: string) => {
    const expected = (await hub.identityFiles.read("proactive-preferences.md")).version;
    await hub.identityFiles.saveProactivePreferences({ expected, content, summary: "通知偏好" });
  };
  const session = (id: string, kind: P.MainSessionNotificationEvent["kind"] = "reply_completed") =>
    gate.session({ id, topicId: "root", kind, createdAt: at, summary: entry.text }, entry.id, true, false);
  const event: PushQuietEvent = { eventId: "proactive.notice", createdAt: at, category: "proactive_topic",
    destination: { kind: "topic", hubId: "here", topicId: "root" }, summary: "值班服务器连接中断" };
  return { calls, sent, choice, gate, strict, preference, session, event, hub };
}

describe("the owner delegates the smart quiet-hours decision to Kulo", () => {
  it.each(["reply_completed", "attention_required", "run_failed", "assistant_alert"] as const)(
    "judges %s on its own merits without a watched source or an explicit deadline", async kind => {
      const f = await fixture();
      await f.preference("只有值班系统出现问题时才值得叫醒我。");
      await Promise.all([f.session("a", kind), f.session("a", kind)]);
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]).toContain("值班系统的服务已经中断");
      expect(f.calls[0]).toContain("只有值班系统出现问题");
      expect(f.sent).toHaveLength(1);
      const id = f.sent[0]!.id;
      expect(id).toMatch(/^quiet-urgent:[a-f0-9]{64}$/);
      const claims = await Promise.all(["android", "web"].map(device => f.gate.claim(id, "root", device)));
      expect(claims.filter(c => c.allowed)).toHaveLength(1);
    });

  it("is silent on a negative judgment and does not even ask in strict mode", async () => {
    const f = await fixture();
    f.choice.notify = false;
    await f.session("ordinary");
    expect(f.calls).toHaveLength(1);
    await f.strict();
    await f.session("another", "attention_required");
    expect((await f.gate.authorizeQuiet(f.event, "telegram:a", true)).allowed).toBe(false);
    expect(f.calls).toHaveLength(1);
    expect(f.sent).toHaveLength(0);
  });

  it("revalidates the preference and the active mode during inference and before presentation", async () => {
    const f = await fixture();
    f.choice.after = () => f.preference("系统故障明早再说");
    await f.session("new");
    expect(f.calls).toHaveLength(1);
    expect(f.sent).toHaveLength(0);
    f.choice.after = undefined;
    await f.session("other", "run_failed");
    expect(f.sent).toHaveLength(1);
    await f.strict();
    expect((await f.gate.claim(f.sent[0]!.id, "root", "android")).allowed).toBe(false);
  });

  it("asks once across remote transports and rechecks the event before one final send", async () => {
    const { gate, event, calls } = await fixture();
    const targets = ["apns:phone", "channel:relay", "telegram:primary"];
    const admitted = await Promise.all(targets.map(t => gate.authorizeQuiet(event, t)));
    expect(admitted.every(x => x.allowed && x.singleUse)).toBe(true);
    expect(calls).toHaveLength(1);
    const attempts = await Promise.all(targets.map(t => gate.authorizeQuiet(event, t, true)));
    expect(attempts.filter(x => x.allowed)).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
  it("binds a device action to the intended Android and never reuses the claim", async () => {
    const { gate, calls, strict } = await fixture();
    const action = { eventId: "a1", target: "phone", kind: "android_notify" as const, createdAt: at, expiresAt: at + 120_000,
      text: "服务异常已持续五分钟。" };
    const permit = await gate.prepareDeviceAlert(action);
    expect(await permit?.recheck()).toBe(true);
    expect((await gate.claim(permit!.eventId!, "root", "other")).allowed).toBe(false);
    expect((await gate.claim(permit!.eventId!, "root", "phone")).allowed).toBe(true);
    expect((await gate.claim(permit!.eventId!, "root", "phone")).allowed).toBe(false);
    expect(await gate.prepareDeviceAlert(action)).toBeUndefined();
    await strict();
    expect(await gate.prepareDeviceAlert({ ...action, eventId: "a2" })).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it.each(["ha_announce", "ha_service"] as const)("rechecks %s through dispatch without allowing a second call", async kind => {
    const { gate, calls, strict } = await fixture();
    const action = { kind, eventId: "ha1", target: "speaker", createdAt: at, expiresAt: at + 120_000, text: "请现在出发。" };
    const permit = await gate.prepareDeviceAlert(action);
    expect(await permit?.recheck()).toBe(true);
    expect(await gate.prepareDeviceAlert(action)).toBeUndefined();
    expect(await permit?.recheck()).toBe(true);
    await strict();
    expect(permit?.isCurrent()).toBe(false);
    expect(await permit?.recheck()).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it.each(["accepted", "failed"] as const)("binds foreground presentation to a single APNs send (%s)", async outcome => {
    const { gate, calls, event } = await fixture();
    const notificationId = "89792ae8-461f-43c8-9e35-8167dfabf224";
    expect((await gate.authorizeQuiet(event, "push")).allowed).toBe(true);
    expect((await gate.authorizeQuiet({ ...event, notificationId }, "apns:iphone", true)).allowed).toBe(true);
    await gate.onQuietOutcome(event, outcome, at + 60_000);
    expect((await gate.presentation.take(notificationId, "root", "other")).allowed).toBe(false);
    expect((await gate.presentation.take(notificationId, "root", "iphone")).allowed).toBe(outcome === "accepted");
    expect((await gate.presentation.take(notificationId, "root", "iphone")).allowed).toBe(false);
    expect(calls).toHaveLength(1);
  });
  it.each(["failed", "blocked"] as const)("retains the exact %s task revision through review and delivery", async status => {
    const { hub, gate, calls, sent } = await fixture();
    const ticketId = "T-SMART";
    await seedKuloTicket(hub, "local", ticketId, { status, updatedAt: at });
    const event: PushQuietEvent = { eventId: status + "." + ticketId + "." + at, createdAt: at,
      category: status === "blocked" ? "ticket_attention" : "ticket_failed",
      destination: { kind: "task", hubId: "here", ticketId }, summary: "值班任务中断", title: "需要确认" };
    expect((await gate.authorizeQuiet(event, "push")).allowed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(calls[0]).toContain("值班任务中断");
    await seedKuloTicket(hub, "local", ticketId, { status, updatedAt: at + 1 });
    expect((await gate.claim(sent[0]!.id, "root", "desktop")).allowed).toBe(false);
    expect((await gate.authorizeQuiet(event, "apns:iphone", true)).allowed).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("reviews distinct events independently, keeping protected details out of the model", async () => {
    const { gate, calls, event } = await fixture();
    for (const key of ["one", "two", "three"]) {
      const item = { ...event, eventId: key, privateContext: true, summary: "内容不得外发" };
      expect((await gate.authorizeQuiet(item, "push")).allowed).toBe(true);
      expect((await gate.authorizeQuiet(item, "channel:webhook", true)).allowed).toBe(false);
      expect((await gate.authorizeQuiet(item, "apns:iphone", true)).allowed).toBe(true);
    }
    expect(calls).toHaveLength(3);
    expect(calls.join("")).not.toContain("内容不得外发");
  });
  it("routes the live topic watcher through the owner model and invalidates an offer on a settings change", async () => {
    const prompts: string[] = [], offers: P.MainSessionNotificationEvent[] = [], ordinary: string[] = [];
    const { hub } = await createHubFixture({
      provider: "openai", modelId: "test-model", config: { model: { apiKey: "" } },
      respond: req => {
        const prompt = JSON.stringify(req);
        if (!prompt.includes("Independently assess whether to interrupt")) return textTurn("连接已断开，请检查值班系统。");
        prompts.push(prompt);
        return textTurn(JSON.stringify({ notify: true, fact: 0 }));
      },
    });
    const current = new Date(), minute = current.getUTCHours() * 60 + current.getUTCMinutes();
    const time = (offset: number) => new Date(((minute + offset + 1440) % 1440) * 60_000).toISOString().slice(11, 16);
    hub.setAndroidHubIdentity("test-hub");
    hub.subscribe({ onNotification: ev => ordinary.push(ev.id), onUrgentPush: ev => offers.push(ev) });
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "test-model" });
    await hub.harness.commit(tx => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    const prefs = "请记住，值班系统一断开就告诉我。";
    const expected = (await hub.identityFiles.read("proactive-preferences.md")).version;
    await hub.identityFiles.saveProactivePreferences({ expected, content: prefs, summary: "值班提醒" });
    const rule = await hub.assistantWatchRules.setQuietHours({ ...P.defaultQuietHours("UTC"), start: time(-30), end: time(30) });
    await sendAndWait(hub, "我想了解一下值班系统现在的情况");
    await vi.waitFor(() => expect(offers).toHaveLength(1), { timeout: 5000 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(prefs);
    expect(prompts[0]).toContain("连接已断开");
    expect(ordinary).toHaveLength(0);
    await hub.assistantWatchRules.setQuietHours({ ...rule, mode: "strict" });
    expect((await hub._rt.quietDelivery.claim(offers[0]!.id, "root", "pc")).allowed).toBe(false);
    await sendAndWait(hub, "请再检查一次");
    expect((await hub.getTopicView("root")).messages.filter(m => m.text === "连接已断开，请检查值班系统。")).toHaveLength(2);
    expect(prompts).toHaveLength(1);
    expect(ordinary).toHaveLength(0);
  });
});
