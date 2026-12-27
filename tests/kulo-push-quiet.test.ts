import { makeTicketCard } from "./helpers/domain-fixtures.js";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { AuthorizePushQuiet } from "../packages/hub/src/push-quiet.js";
import {
  createPushCoordinatorFixture, makeApnsE2eeKey, makeApnsGrant, makeApnsToken, makeNativePushReg, PUSH_EPOCH,
} from "./helpers/push-harness.js";
import { createGate } from "./helpers/temp-env.js";

const relayOrigin = "https://relay.example.test";
const phone = {
  epoch: PUSH_EPOCH, relayOrigin, on: true, devs: ["phone"] as const,
  makeReg: (id: string) => makeNativePushReg(makeApnsToken(id === "phone" ? 1 : 2), {
    pushRelay: makeApnsGrant(id, 1, relayOrigin), e2ee: makeApnsE2eeKey(id),
  }),
};
const acceptance = { allowed: true, version: 7 };
const denial = { allowed: false, version: 8 };

describe("remote notification quiet hours", () => {
  it("does not offer urgent or breakthrough alerts to transports or fallbacks, including test sends", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async () => denial);
    const onQuietOutcome = vi.fn();
    const f = await createPushCoordinatorFixture({ ...phone, authorizeQuiet, onQuietOutcome });
    expect(await f.fire("noise", { urgent: true, breakthrough: true })).toMatchObject({ status: "suppressed", reason: "quiet" });
    expect(await f.dispatch({ urgent: true, breakthrough: true })).toMatchObject({ status: "suppressed", reason: "quiet" });
    const test = await f.runtime.sendTestPush({ deviceId: "phone", title: "Test title", body: "Test body" });
    expect(test.results[0]).toMatchObject({ ok: false, reason: "QuietHours" });
    expect((await f.chRt.sendTest(f.chStore.listViews()[0]!.id)).ok).toBe(false);
    expect((await f.chRt.sendTestPreview({ type: "webhook", url: "https://receiver.test/preview" })).ok).toBe(false);
    expect(f.relay.send).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(onQuietOutcome).not.toHaveBeenCalled();
    expect(authorizeQuiet.mock.calls.some(([e]) => e.test)).toBe(true);
    expect(authorizeQuiet.mock.calls.filter(([e]) => e.test).every(([e]) => !("summary" in e) && !("title" in e))).toBe(true);
    expect(authorizeQuiet).toHaveBeenCalledWith(expect.objectContaining({
      eventId: "noise", title: "Build", summary: "Build is ready", urgent: true, breakthrough: true,
    }), "push", false);
  });

  it("reviews authentication notices without their sender or message body", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async () => denial);
    const f = await createPushCoordinatorFixture({ ...phone, authorizeQuiet });
    await f.fire("auth", { title: "Login", summary: "Your verification code is " + "1".repeat(6) });
    const event = authorizeQuiet.mock.calls[0]?.[0];
    expect(event).toMatchObject({ eventId: "auth", privateContext: true });
    expect(event).not.toHaveProperty("title");
    expect(event).not.toHaveProperty("summary");
  });

  it("checks the queued episode before writing and does not turn a final veto into a fallback", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async (_e, target, consume) =>
      target.startsWith("apns:") && consume ? denial : acceptance);
    const f = await createPushCoordinatorFixture({
      ...phone, authorizeQuiet, channels: [{ type: "webhook", url: "https://receiver.test/spare", triggerMode: "fallback_when_no_apns" }],
    });
    f.relay.send.mockImplementation(async input => await input.authorize!()
      ? { ok: true, status: 200 } : { ok: false, reason: "DispatchSuppressed" });
    const summary = await f.fire("changed");
    expect(summary).toMatchObject({ status: "suppressed", reason: "quiet", attemptedCount: 0 });
    expect(f.request).not.toHaveBeenCalled();
    expect(authorizeQuiet.mock.calls.filter(([, t]) => t === "apns:phone").length).toBeGreaterThanOrEqual(3);
    expect(f.runtime.store.getDeviceState("phone").lastErrorAt).toBeUndefined();
    expect(f.runtime.store.getDeviceState("phone").pendingBadgeCount).toBe(0);
  });

  it("bounds expiration by event TTL, upcoming quiet boundary and authorization, preserving a zero test expiration", async () => {
    let expiresAt = PUSH_EPOCH + 60_456;
    const onQuietOutcome = vi.fn();
    const f = await createPushCoordinatorFixture({ ...phone, channels: [], onQuietOutcome,
      authorizeQuiet: async () => ({ ...acceptance, expiresAt }),
    });
    await f.fire("by-boundary");
    expect(f.wires()[0]!.expiration).toBe(Math.floor(expiresAt / 1000));
    expect(onQuietOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: "by-boundary" }), "accepted", expiresAt);
    expiresAt = PUSH_EPOCH + 600_000;
    await f.fire("by-window");
    expect(f.wires()[1]!.expiration).toBe((PUSH_EPOCH + 300_000) / 1000);
    await f.fire("by-event", { expiresAt: PUSH_EPOCH + 20_000 });
    expect(f.wires()[2]!.expiration).toBe((PUSH_EPOCH + 20_000) / 1000);
    await f.runtime.sendTestPush({ deviceId: "phone" });
    expect(f.wires()[3]!.expiration).toBe(0);
  });

  it("does not activate a delayed backup on either side of a settings change", async () => {
    let strict = false;
    const started = createGate(), release = createGate();
    const f = await createPushCoordinatorFixture({
      ...phone, softTimeoutMs: 40, authorizeQuiet: async () => strict ? denial : acceptance,
      channels: [{ type: "webhook", url: "https://receiver.test/spare", triggerMode: "fallback_when_no_apns" }],
    });
    f.relay.send.mockImplementation(async () => {
      started.resolve(); await release.promise;
      return { ok: false, reason: "NetworkFailure" };
    });
    const sending = f.fire("late");
    await started.promise;
    strict = true;
    await sleep(90);
    release.resolve();
    await sending;
    expect(f.request).not.toHaveBeenCalled();
  });

  it("binds each APNs device to its own opaque UUID only at the final write", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async () => acceptance);
    const onQuietOutcome = vi.fn();
    const f = await createPushCoordinatorFixture({ ...phone, devs: ["phone", "tablet"], channels: [], authorizeQuiet, onQuietOutcome });
    f.relay.send.mockImplementation(async input => await input.authorize!()
      ? { ok: true, status: 200 } : { ok: false, reason: "DispatchSuppressed" });
    await f.fire("two-phones");
    const checks = authorizeQuiet.mock.calls;
    const claims = checks.filter(([, , consume]) => consume);
    expect(claims.map(([, device]) => device).sort()).toEqual(["apns:phone", "apns:tablet"]);
    expect(claims.map(([event]) => event.notificationId).sort()).toEqual(f.wires().map(w => w.notificationId).sort());
    expect(claims.every(([event]) => event.destination?.kind === "topic" && event.destination.topicId === "build")).toBe(true);
    expect(checks.every(([event, , consume]) => Boolean(consume) === Boolean(event.notificationId))).toBe(true);
    expect(onQuietOutcome.mock.calls[0]?.[0]).not.toHaveProperty("notificationId");
  });

  it("rechecks the absolute boundary after the APNs queue fills", async () => {
    const release = createGate();
    const f = await createPushCoordinatorFixture({ ...phone, channels: [],
      authorizeQuiet: async () => ({ ...acceptance, expiresAt: PUSH_EPOCH + 1000 }),
    });
    f.relay.send.mockImplementation(async () => { await release.promise; return { ok: true }; });
    const first = f.fire("first"), second = f.fire("second");
    await vi.waitFor(() => expect(f.relay.send).toHaveBeenCalledTimes(2));
    const third = f.fire("third");
    await sleep(10);
    f.clock.now += 1000;
    release.resolve();
    await Promise.all([first, second]);
    expect(await third).toMatchObject({ status: "suppressed" });
    expect(f.relay.send).toHaveBeenCalledTimes(2);
  });

  it("checks the real channel transport callback, without storing quiet rejection as delivery error", async () => {
    const f = await createPushCoordinatorFixture({
      epoch: PUSH_EPOCH, authorizeQuiet: async (_e, target, consume) => consume && target.startsWith("channel:") ? denial : acceptance,
    });
    const deliveries: string[] = [];
    f.request.mockImplementation(async (req, _signal, authorize) => {
      if (!await authorize!()) return { ok: false, code: "outbound_blocked" };
      deliveries.push(req.url);
      return { ok: true, status: 200, bodyText: "" };
    });
    await f.fire("no-phone");
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(deliveries).toEqual([]);
    expect(f.chStore.listViews().every(v => !v.lastErrorCode && !v.lastErrorAt && !v.lastSuccessAt)).toBe(true);
  });

  it("reviews every normally published category including tickets, with bounded public text only", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async () => denial);
    const f = await createPushCoordinatorFixture({ ...phone, authorizeQuiet });
    const createdAt = f.clock.now;
    const dispatch = vi.spyOn(f.coord, "dispatchAlert");
    for (const kind of ["reply_completed", "attention_required", "run_failed", "assistant_alert"] as const) {
      f.events.onNotification({ id: "msg." + kind, kind, topicId: "build", createdAt,
        messageAt: createdAt - 1, summary: "x".repeat(1024), privateContext: kind === "assistant_alert" });
    }
    f.events.onTopics([{ id: "news", title: "Forecast", origin: "proactive", conversationId: 9,
      createdAt, updatedAt: createdAt, situationId: "check" }]);
    f.events.onTicketDelta({ upsert: ["blocked", "failed"].map((s, i) =>
      makeTicketCard(s, i ? "failed" : "blocked", { createdAt, updatedAt: createdAt })), removed: [] });
    await Promise.all(dispatch.mock.results.map(r => r.value));
    const events = authorizeQuiet.mock.calls.map(([e, target]) => { expect(target).toBe("push"); return e; });
    expect(events.map(e => e.category).sort()).toEqual([
      "assistant_alert", "attention_required", "proactive_topic", "reply_completed", "run_failed", "ticket_attention", "ticket_failed",
    ]);
    expect(events.find(e => e.category === "reply_completed")).toMatchObject({
      eventId: "msg.reply_completed", messageAt: createdAt - 1, summary: "x".repeat(500), destination: { topicId: "build" },
    });
    expect(events.find(e => e.category === "proactive_topic")).toMatchObject({
      eventId: "proactive.news", dedupeKey: "situation:check", subtitle: "Forecast",
    });
    expect(events.find(e => e.category === "ticket_attention")).toMatchObject({
      eventId: "blocked.blocked." + createdAt, destination: { ticketId: "blocked" },
    });
    const sensitive = events.find(e => e.category === "assistant_alert");
    expect(sensitive?.privateContext).toBe(true);
    expect(sensitive).not.toHaveProperty("summary");
    expect(f.relay.send).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("keeps the original category and offline channel preference on a smart grant without a phone", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async () => ({ ...acceptance, singleUse: true }));
    const onQuietOutcome = vi.fn();
    const f = await createPushCoordinatorFixture({
      epoch: PUSH_EPOCH, authorizeQuiet, onQuietOutcome,
      channels: [{ type: "webhook", url: "https://receiver.test/spare", triggerMode: "fallback_when_no_apns" }],
    });
    const delivered: string[] = [];
    f.request.mockImplementation(async (req, _s, authorize) => {
      if (!await authorize!()) return { ok: false, code: "outbound_blocked" };
      delivered.push(req.url);
      return { ok: false, code: "transport_error" };
    });
    const id = "quiet-urgent:" + "a".repeat(64);
    f.events.onUrgentPush!({ id, kind: "run_failed", createdAt: f.clock.now, topicId: "build",
      topicTitle: "Internal title", summary: "The task failed" });
    await vi.waitFor(() => expect(onQuietOutcome).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(delivered).toEqual(["https://receiver.test/spare"]);
    expect(onQuietOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: id }), "unknown", expect.any(Number));
    const final = authorizeQuiet.mock.calls.filter(([, , consume]) => consume);
    expect(final).toHaveLength(1);
    expect(final[0]?.[0]).toMatchObject({ eventId: id, category: "run_failed", summary: "The task failed", destination: { topicId: "build" } });
    expect(final[0]?.[0].subtitle).toBeUndefined();
    expect(final[0]?.[1]).toBe("channel:" + f.chStore.listViews()[0]!.id);
  });

  it("never redirects a smart grant to a replacement channel configured during review", async () => {
    const started = createGate(), release = createGate();
    const f = await createPushCoordinatorFixture({
      epoch: PUSH_EPOCH, channels: [{ type: "webhook", url: "https://receiver.test/original", triggerMode: "always_offline" }],
      authorizeQuiet: async () => {
        started.resolve(); await release.promise;
        return { ...acceptance, singleUse: true };
      },
    });
    const task = f.fire("redirect");
    await started.promise;
    const id = f.chStore.listViews()[0]!.id;
    await f.chStore.updateChannel(id, { type: "webhook", url: "https://receiver.test/replaced" });
    release.resolve();
    await task;
    expect(f.request).not.toHaveBeenCalled();
  });

  it("retracts a smart grant when a paired device reads the reply during review", async () => {
    const started = createGate(), release = createGate();
    const f = await createPushCoordinatorFixture({ ...phone, authorizeQuiet: async () => {
      started.resolve(); await release.promise;
      return { ...acceptance, singleUse: true };
    } });
    const task = f.fire("recent", { messageAt: f.clock.now - 5, breakthrough: true });
    await started.promise;
    f.presence.report("phone", { topicReadAt: { build: f.clock.now - 1 } });
    release.resolve();
    expect(await task).toMatchObject({ status: "suppressed", reason: "read" });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.relay.send).not.toHaveBeenCalled();
  });

  it("does not write a stale read notice or store a transport error when read state changes on the socket", async () => {
    const started = createGate(), release = createGate();
    const f = await createPushCoordinatorFixture({
      epoch: PUSH_EPOCH, channels: [{ type: "webhook", url: "https://receiver.test/allowed", triggerMode: "always_offline" }],
      authorizeQuiet: async (_event, _target, consume) => {
        if (consume) { started.resolve(); await release.promise; }
        return { ...acceptance, singleUse: true };
      },
    });
    let writes = 0;
    f.request.mockImplementation(async (_req, _s, authorize) => {
      if (!await authorize!()) return { ok: false, code: "outbound_blocked" };
      writes++;
      return { ok: true, status: 200, bodyText: "" };
    });
    const task = f.fire("read-again");
    await started.promise;
    f.presence.report("phone", { topicReadAt: { build: f.clock.now } });
    release.resolve();
    await task;
    expect(writes).toBe(0);
    expect(f.chStore.listViews()[0]?.lastErrorCode).toBeUndefined();
  });

  it("allows one actual write across parallel channels and devices, even when the policy accepts concurrent claims", async () => {
    const sent: string[] = [];
    const onQuietOutcome = vi.fn();
    const f = await createPushCoordinatorFixture({ ...phone, devs: ["phone", "tablet"], onQuietOutcome,
      authorizeQuiet: async () => ({ ...acceptance, singleUse: true }),
    });
    f.request.mockImplementation(async (req, _s, authorize) => {
      if (!await authorize!()) return { ok: false, code: "outbound_blocked" };
      sent.push("webhook");
      return { ok: true, status: 200, bodyText: "" };
    });
    f.relay.send.mockImplementation(async input => {
      if (!await input.authorize!()) return { ok: false, reason: "DispatchSuppressed" };
      sent.push("apns");
      return { ok: true, status: 200 };
    });
    await f.fire("concurrent");
    expect(sent).toHaveLength(1);
    expect(onQuietOutcome).toHaveBeenCalledTimes(1);
    expect(onQuietOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: "concurrent" }), "accepted", expect.any(Number));
  });

  it("consumes a smart exception for at most one device and records one aggregate outcome", async () => {
    const onQuietOutcome = vi.fn();
    const sent: string[] = [];
    const f = await createPushCoordinatorFixture({ ...phone, devs: ["phone", "tablet"], onQuietOutcome,
      authorizeQuiet: async (_e, target, consume) => {
        if (consume) {
          if (sent.length) return denial;
          sent.push(target);
        }
        return { ...acceptance, singleUse: true };
      },
    });
    f.relay.send.mockImplementation(async input => await input.authorize!()
      ? { ok: true, status: 200 } : { ok: false, reason: "DispatchSuppressed" });
    f.events.onUrgentPush!({ id: "urgent-1", kind: "assistant_alert", topicId: "root", createdAt: f.clock.now, privateContext: true, summary: "time sensitive" });
    await vi.waitFor(() => expect(onQuietOutcome).toHaveBeenCalledTimes(1));
    expect(onQuietOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: "urgent-1" }), "accepted", expect.any(Number));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^apns:(phone|tablet)$/);
    expect(f.request).not.toHaveBeenCalled();
  });
});
