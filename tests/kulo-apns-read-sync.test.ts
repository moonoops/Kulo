import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PushE2eeInnerPayloadSchema, type ApnsPushCategory } from "@kulo/protocol";
import { readBadges, reserveBadge, type ApnsBadgeState } from "../packages/hub/src/apns-badges.js";
import type { ApnsRelaySendResult } from "../packages/hub/src/apns-relay-sender.js";
import { makeTopicSummary } from "./helpers/domain-fixtures.js";
import {
  createNativePushFixture, makeApnsE2eeKey, makeApnsGrant, makeApnsToken,
  makeNativePushReg, openPushPayload, PUSH_EPOCH,
} from "./helpers/push-harness.js";
import { createDeferred } from "./helpers/temp-env.js";

const hubId = "studio", topic = "private-design", other = "private-budget";
const origin = "https://relay.example.test", key = makeApnsE2eeKey("phone");
const registration = (generation = 1) => makeNativePushReg(makeApnsToken(1), {
  pushRelay: makeApnsGrant("phone", generation, origin), e2ee: key,
});

async function setup(positions = true) {
  const f = await createNativePushFixture({ hubId, on: true, relayOrigin: origin, subscribe: true, trackDispatch: true });
  await f.ok("phone", positions ? "register?readPositions=1" : "register", "POST", { ...registration() }, true);
  const badge = () => f.runtime.store.getDeviceState("phone").pendingBadgeCount;
  const send = (topicId = topic, messageAt = f.clock.now, category: ApnsPushCategory = "reply_completed") =>
    f.dispatch({ destination: { kind: "topic", hubId, topicId }, messageAt, category, summary: "private content" });
  const read = async (topicId: string, at: number, from = "watch") => {
    const { advancedTopicIds } = f.presence.report(from, { topicReadAt: { [topicId]: at } });
    await f.runtime.onTopicsRead(from, advancedTopicIds);
  };
  const inner = () => f.wires().map(w => openPushPayload(w, key));
  const badges = () => f.wires().map(w => {
    if (w.pushType === "e2ee_alert") return w.badge;
    const hint = openPushPayload(w, key);
    return hint.kind === "sync_hint" ? hint.badge : undefined;
  });
  return { ...f, badge, send, read, inner, badges };
}

describe("APNs per-device read reconciliation", () => {
  it("removes acknowledged A before reserving B and orders encrypted hints across a restart", async () => {
    const f = await setup();
    await f.send(topic, PUSH_EPOCH - 100);
    await f.runtime.reloadFromDisk();
    await f.read(topic, PUSH_EPOCH - 100);
    expect(f.badge()).toBe(0);
    await f.send(other);
    expect(f.badges()).toEqual([1, 0, 1]);
    expect(f.inner()[0]).toMatchObject({ messageAt: PUSH_EPOCH - 100 });
    expect(f.inner()[1]).toMatchObject({ kind: "sync_hint", readAt: PUSH_EPOCH - 100, clearedTopicId: topic });
    const revisions = f.inner().map(p => p.badgeRevision!);
    expect(revisions.every((n, i) => Number.isSafeInteger(n) && n > (revisions[i - 1] ?? 0))).toBe(true);
    expect(JSON.stringify(f.wires())).not.toMatch(/private-|private content|messageAt|readAt|badgeRevision/);
    expect(fs.readFileSync(path.join(f.stateDir, "cache/apns-runtime-state.json"), "utf8")).not.toMatch(/private-|private content/);
  });

  it("keeps newer replies, other topics, approvals and failures through partial and repeated reads", async () => {
    const f = await setup();
    await f.send(topic, PUSH_EPOCH - 2);
    await f.send(topic, PUSH_EPOCH - 1);
    await f.send(other);
    await f.read(topic, PUSH_EPOCH - 2, "tablet");
    expect(f.badge()).toBe(3);
    await f.read(topic, PUSH_EPOCH - 2);
    await f.read(topic, PUSH_EPOCH - 2);
    expect(f.badges()).toEqual([1, 2, 3, 2]);
    for (const category of ["attention_required", "run_failed"] as const) {
      expect((await f.send(topic, PUSH_EPOCH - 2, category)).status).toBe("delivered");
      expect(f.inner().at(-1)).not.toHaveProperty("messageAt");
    }
    await f.read(topic, PUSH_EPOCH - 1);
    await f.read(other, PUSH_EPOCH);
    expect(f.badges()).toEqual([1, 2, 3, 2, 3, 4, 3, 2]);
    expect(f.badge()).toBe(2);
  });

  it("reconciles the reading device too, even if its route is temporarily unavailable", async () => {
    const f = await setup();
    await f.send();
    await f.cfg({ pushRelayEnabled: false });
    await f.read(topic, PUSH_EPOCH, "phone");
    expect(f.badge()).toBe(0);
    await f.cfg({ pushRelayEnabled: true });
    await f.send(other);
    expect(f.badges()).toEqual([1, 1]);
  });

  it("recovers a committed cursor after a crash before the read callback", async () => {
    const f = await setup();
    await f.send();
    await f.send(other);
    f.presence.report("watch", { topicReadAt: { [topic]: PUSH_EPOCH, unrelated: PUSH_EPOCH } });
    await f.runtime.reloadFromDisk();
    expect(f.badge()).toBe(1);
    await vi.waitFor(() => expect(f.badges()).toEqual([1, 2, 1]));
    expect(f.inner().at(-1)).toMatchObject({ clearedTopicId: topic, readAt: PUSH_EPOCH });
  });

  it("orders local foreground resets without marking another device's push inbox read", async () => {
    const f = await setup();
    await f.send();
    f.runtime.onDeviceForeground("watch");
    expect(f.badge()).toBe(1);
    f.runtime.onDeviceForeground("phone");
    await vi.waitFor(() => expect(f.badges()).toEqual([1, 0]));
    expect(f.inner()[1]!.badgeRevision).toBeGreaterThan(f.inner()[0]!.badgeRevision!);
    expect(f.inner()[1]).not.toHaveProperty("clearedTopicId");
    expect(f.presence.topicReadAt("phone", topic)).toBeUndefined();
  });

  it("uses proactive replies' own positions and preserves independent assistant notices", async () => {
    const f = await setup();
    f.events.onTopics([makeTopicSummary(topic, {
      origin: "proactive", createdAt: PUSH_EPOCH - 30, lastAssistantMessageAt: PUSH_EPOCH - 20, lastMessageAt: PUSH_EPOCH,
    })]);
    await f.flush();
    f.events.onNotification({
      kind: "reply_completed", dedupeKey: "situation:fresh", topicId: topic, id: "wake", createdAt: PUSH_EPOCH, messageAt: PUSH_EPOCH - 10,
    });
    await f.flush();
    f.events.onNotification({ kind: "assistant_alert", topicId: topic, id: "independent", createdAt: PUSH_EPOCH });
    await f.flush();
    expect(f.inner()).toMatchObject([
      { kind: "proactive_topic", messageAt: PUSH_EPOCH - 20 },
      { kind: "assistant_alert", messageAt: PUSH_EPOCH - 10 },
      { kind: "assistant_alert" },
    ]);
    await f.read(topic, PUSH_EPOCH - 20);
    await f.read(topic, PUSH_EPOCH);
    expect(f.badges()).toEqual([1, 2, 3, 2, 1]);
  });

  it("corrects a successor's advertised badge when an earlier in-flight send is rejected", async () => {
    const f = await setup();
    const started = createDeferred(), done = createDeferred<ApnsRelaySendResult>();
    f.relay.send.mockImplementationOnce(() => { started.resolve(); return done.promise; });
    const failed = f.send();
    await started.promise;
    await f.send(other);
    done.resolve({ ok: false, status: 403, reason: "RelayRejected" });
    await failed;
    await vi.waitFor(() => expect(f.badges()).toEqual([1, 2, 1]));
    expect(f.inner()[2]!.badgeRevision).toBeGreaterThan(f.inner()[1]!.badgeRevision!);
    expect(f.inner()[2]).not.toHaveProperty("clearedTopicId");
    await f.read(other, PUSH_EPOCH);
    expect(f.badge()).toBe(0);
  });

  it("does not let the tail of an older batch replace a newer read at the relay", async () => {
    const f = await setup();
    await f.send(topic, PUSH_EPOCH - 1);
    await f.send(other, PUSH_EPOCH - 1);
    await f.send(other, PUSH_EPOCH);
    const started = createDeferred(), done = createDeferred<ApnsRelaySendResult>();
    f.relay.send.mockImplementationOnce(() => { started.resolve(); return done.promise; });
    const batch = f.presence.report("watch", { topicReadAt: { [topic]: PUSH_EPOCH - 1, [other]: PUSH_EPOCH - 1 } });
    const first = f.runtime.onTopicsRead("watch", batch.advancedTopicIds);
    await started.promise;
    expect(f.badge()).toBe(1);
    await f.read(other, PUSH_EPOCH);
    done.resolve({ ok: true, status: 200 });
    await first;
    expect(f.inner().at(-1)).toMatchObject({ kind: "sync_hint", clearedTopicId: other, readAt: PUSH_EPOCH, badge: 0 });
  });

  it.each([false, true])("keeps a peer's in-flight clear when the destination advances again (positions %s)", async positions => {
    const f = await setup(positions);
    await f.send(topic, PUSH_EPOCH - 1);
    const peer = f.read(topic, PUSH_EPOCH - 1, "watch");
    await f.read(topic, PUSH_EPOCH, "phone");
    await peer;
    expect(f.badge()).toBe(0);
    expect(f.inner().at(-1)).toMatchObject({ kind: "sync_hint", clearedTopicId: topic, badge: 0 });
  });

  it("keeps a batched peer clear when the destination advances before its turn", async () => {
    const f = await setup();
    await f.send(other, PUSH_EPOCH - 1);
    const started = createDeferred(), done = createDeferred<ApnsRelaySendResult>();
    f.relay.send.mockImplementationOnce(() => { started.resolve(); return done.promise; });
    const batch = f.presence.report("watch", { topicReadAt: { [topic]: PUSH_EPOCH - 1, [other]: PUSH_EPOCH - 1 } });
    const first = f.runtime.onTopicsRead("watch", batch.advancedTopicIds);
    await started.promise;
    await f.read(other, PUSH_EPOCH, "phone");
    done.resolve({ ok: true, status: 200 });
    await first;
    expect(f.inner().at(-1)).toMatchObject({ kind: "sync_hint", clearedTopicId: other, readAt: PUSH_EPOCH, badge: 0 });
  });

  it("does not reserve a proactive badge for a topic shell with no visible reply", async () => {
    const f = await setup();
    f.events.onTopics([makeTopicSummary(topic, { origin: "proactive", createdAt: PUSH_EPOCH, lastAssistantMessageAt: 0 })]);
    await f.flush();
    expect(f.wires()).toEqual([]);
    expect(f.badge()).toBe(0);
  });

  it("keeps the original position across route renewal and a delayed veto cannot subtract B twice", async () => {
    const f = await setup();
    await f.send(topic, PUSH_EPOCH - 2);
    await f.ok("phone", "register?readPositions=1", "POST", { ...registration(2) }, true);
    const started = createDeferred(), done = createDeferred<ApnsRelaySendResult>();
    f.relay.send.mockImplementationOnce(() => { started.resolve(); return done.promise; });
    const sending = f.send(topic, PUSH_EPOCH - 1);
    await started.promise;
    await f.read(topic, PUSH_EPOCH - 1);
    await f.send(other);
    done.resolve({ ok: false, reason: "DispatchSuppressed" });
    await sending;
    expect(f.badges()).toEqual([1, 2, 0, 1]);
    expect(f.badge()).toBe(1);
  });

  it("rolls back definite rejection, keeps ambiguous delivery and does not double count the same message", async () => {
    const f = await setup();
    f.relay.send.mockResolvedValueOnce({ ok: false, reason: "RelayRejected", status: 403 });
    await f.send();
    expect(f.badge()).toBe(0);
    f.relay.send.mockResolvedValueOnce({ ok: false, reason: "RelayRequestTimeout", uncertain: true });
    await f.send();
    await f.send();
    expect(f.badge()).toBe(1);
    await f.read(topic, PUSH_EPOCH);
    expect(f.badge()).toBe(0);
  });

  it("retains other topics and pre-upgrade counts when several topics saturate the visible badge", () => {
    let state: ApnsBadgeState = { pendingBadgeCount: 1 };
    const reads = new Map<string, number>();
    for (let i = 0; i < 5; i++) {
      const topicId = "topic-" + i;
      for (let at = 1; at <= 110; at++) state = reserveBadge("phone", state, PUSH_EPOCH, { topicId, at, messageAt: at })!;
      reads.set(topicId, 110);
    }
    expect(state.pendingBadgeCount).toBe(99);
    reads.set("topic-0", 107);
    expect(readBadges("phone", state, PUSH_EPOCH, reads)?.patch.pendingBadgeCount).toBe(4);
  });

  it("negotiates new encrypted fields independently of strict legacy clients", async () => {
    const f = await setup(false);
    await f.send();
    await f.read(topic, PUSH_EPOCH);
    for (const p of f.inner()) expect(JSON.stringify(p)).not.toMatch(/messageAt|readAt|badgeRevision/);
    expect(f.badge()).toBe(0);
    await f.ok("phone", "status?readPositions=1", "GET", {}, true);
    await f.send(other);
    expect(f.inner().at(-1)).toMatchObject({ messageAt: PUSH_EPOCH, badgeRevision: expect.any(Number) });
    await f.st();
    await f.read(other, PUSH_EPOCH);
    expect(JSON.stringify(f.inner().at(-1))).not.toMatch(/readAt|badgeRevision/);
  });

  it("rejects invalid positions and unrelated read markers inside encrypted payloads", () => {
    const dst = { kind: "topic", hubId, topicId: topic };
    const alert = { kind: "reply_completed", hubId, t: "Kulo", b: "ok", dst, messageAt: 1, badgeRevision: 2 };
    const hint = { kind: "sync_hint", badge: 0, clearedTopicId: topic, readAt: 1, badgeRevision: 3 };
    for (const value of [alert, hint]) expect(PushE2eeInnerPayloadSchema.parse(value)).toEqual(value);
    for (const value of [
      { ...alert, kind: "attention_required" }, { ...alert, kind: "run_failed" }, { ...alert, dst: undefined },
      { ...alert, messageAt: 0 }, { ...alert, badgeRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...hint, readAt: -1 }, { ...hint, clearedTopicId: undefined }, { ...hint, badge: undefined },
    ]) expect(PushE2eeInnerPayloadSchema.safeParse(value).success).toBe(false);
  });
});
