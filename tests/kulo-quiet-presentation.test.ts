import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { setSubconsciousRuntimeModeInTx } from "../packages/hub/src/subconscious-tending.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultQuietHours } from "@kulo/protocol";
import { QuietPresentation } from "../packages/hub/src/quiet-presentation.js";
import { registerCleanup } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const path = "/api/quiet-hours/presentation";
const denied = { allowed: false, revision: -1, expiresAt: 0 };
const ok = async () => true;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("APNs foreground presentation", () => {
  it("only confirms a tracked push for its original device and optionally its route, once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ledger = new QuietPresentation(), id = randomUUID(), now = Date.now();
    const revalidate = vi.fn(ok);
    ledger.track(id, "watch", "room", now + 20_000, 7, revalidate);
    expect(await ledger.take(randomUUID(), "room", "watch")).toEqual(denied);
    expect(await ledger.take(id, "elsewhere", "watch")).toEqual(denied);
    expect(await ledger.take(id, "room", "phone")).toEqual(denied);
    expect(revalidate).not.toHaveBeenCalled();
    const results = await Promise.all([
      ledger.take(id.toUpperCase(), "room", "watch"), ledger.take(id, undefined, "watch"),
    ]);
    expect(results).toEqual([{ allowed: true, revision: 7, expiresAt: now + 3000 }, denied]);
    ledger.track(id, "watch", "room", now + 20_000, 7, revalidate);
    expect(await ledger.take(id, "room", "watch")).toEqual(denied);
    expect(revalidate).toHaveBeenCalledTimes(1);
  });
  it("never extends an APNs authorization, replays a rejection or revives an expired push", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ledger = new QuietPresentation(), now = Date.now();
    const short = randomUUID(), stale = randomUUID(), blocked = randomUUID();
    const revalidate = vi.fn(ok);
    ledger.track(short, "phone", "root", now + 1700, 2, ok);
    expect(await ledger.take(short, undefined, "phone")).toEqual({ allowed: true, revision: 2, expiresAt: now + 1700 });
    ledger.track(blocked, "phone", "root", now + 2000, 2, vi.fn(ok).mockResolvedValueOnce(false));
    expect(await ledger.take(blocked, "root", "phone")).toEqual(denied);
    expect(await ledger.take(blocked, "root", "phone")).toEqual(denied);
    ledger.track(stale, "phone", "root", now + 1000, 2, revalidate);
    vi.setSystemTime(now + 1000);
    expect(await ledger.take(stale, undefined, "phone")).toEqual(denied);
    expect(revalidate).not.toHaveBeenCalled();
  });
  it.each(["revoke", "clear", "expiry", "error"])("fails closed on %s while verifying", async action => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = Date.now(), ledger = new QuietPresentation(), id = randomUUID();
    const check = Promise.withResolvers<boolean>();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    ledger.track(id, "phone", "root", now + 1000, 2, () => check.promise);
    const ongoing = ledger.take(id, undefined, "phone");
    expect(await ledger.take(id, "root", "phone")).toEqual(denied);
    if (action === "revoke") ledger.revoke(id);
    if (action === "clear") ledger.clear();
    if (action === "expiry") vi.setSystemTime(now + 1001);
    if (action === "error") check.reject(new Error("private event details"));
    else check.resolve(true);
    expect(await ongoing).toEqual(denied);
    expect(await ledger.take(id, undefined, "phone")).toEqual(denied);
    expect(JSON.stringify(warning.mock.calls)).not.toContain("private event details");
  });
});

describe.skipIf(!hasWatchTestConnector)("paired Apple notification confirmation over HTTPS", () => {
  it("requires a verified Apple peer and refuses unknown, ordinary, revoked or already-presented notifications", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const android = await f.pairAndroid();
    const delivery = f.hub._rt.quietDelivery;
    const claim = vi.spyOn(delivery, "claim");
    const post = async (body: object, token = f.phone.clientToken, status = 200, url = path) => {
      const response = await f.request(url, "POST", body, token);
      expect(response.status).toBe(status);
      return JSON.parse(response.data);
    };
    const minute = Math.floor(Date.now() / 60_000);
    const clock = (delta: number) => new Date((minute + delta) * 60_000).toISOString().slice(11, 16);
    const current = { ...defaultQuietHours("UTC"), start: clock(-15), end: clock(15) };
    const { revision } = await f.hub.assistantWatchRules.setQuietHours(current);
    const id = randomUUID(), body = { notificationId: id, topicId: "root" };
    expect(await post(body)).toEqual(denied);
    delivery.presentation.track(id, f.phone.deviceId, "root", Date.now() + 60_000, revision, ok);
    expect((await f.admin(path, "POST", body)).status).toBe(403);
    await post(body, android.clientToken, 403);
    await post(body, f.phone.clientToken, 403, path + "?other=1");
    for (const invalid of [{}, { notificationId: "wrong" }, { ...body, topicId: null }, { ...body, topicId: " " },
      { ...body, topicId: "x".repeat(257) }, { ...body, principal: "someone" }, { ...body, eventId: "fake" }]) {
      await post(invalid, f.phone.clientToken, 400);
    }
    expect(await post(body, f.watch.clientToken)).toEqual(denied);
    expect(await post({ ...body, topicId: "other" })).toEqual(denied);
    const confirmed = await post({ notificationId: id.toUpperCase() });
    expect(confirmed).toMatchObject({ allowed: true, revision });
    expect(confirmed.expiresAt).toBeGreaterThan(Date.now());
    expect(confirmed.expiresAt).toBeLessThanOrEqual(Date.now() + 3000);
    expect(await post(body)).toEqual(denied);

    const watch = { notificationId: randomUUID(), topicId: "root" };
    delivery.presentation.track(watch.notificationId, f.watch.deviceId, "root", Date.now() + 60_000, revision, ok);
    expect(await post(watch, f.watch.clientToken)).toMatchObject({ allowed: true, revision });
    expect(await post(watch, f.watch.clientToken)).toEqual(denied);
    const unpaired = { notificationId: randomUUID() };
    delivery.presentation.track(unpaired.notificationId, f.watch.deviceId, "root", Date.now() + 60_000, revision, async () =>
      (await f.admin("/api/devices/" + f.watch.deviceId, "DELETE", { force: true })).status === 200);
    await post(unpaired, f.watch.clientToken, 403);
    const cancelled = { notificationId: randomUUID() };
    delivery.presentation.track(cancelled.notificationId, f.phone.deviceId, "root", Date.now() + 60_000, revision, ok);
    await f.hub.assistantWatchRules.setQuietHours({ ...current, mode: "strict", revision });
    expect(await post(cancelled)).toEqual(denied);
    expect(claim).not.toHaveBeenCalled();
  });
});


describe.skipIf(!hasWatchTestConnector)("Android notification review on the paired connector", () => {
  it("reviews a live classification once and binds the claim to the original Android", async () => {
    const f = await openWatchTestHub({ replies: [JSON.stringify({ notify: true, fact: 0 })] });
    registerCleanup(f.close);
    const android = await f.pairAndroid();
    const androidRoute = "/api/quiet-hours/android-review";
    const request = { decisionId: "notification-" + "d".repeat(64), stage: "replacement" };
    expect((await f.request(androidRoute, "POST", request, f.phone.clientToken)).status).toBe(403);
    expect((await f.admin(androidRoute, "POST", request)).status).toBe(403);
    expect((await f.request(androidRoute, "POST", { ...request, text: "invented" }, android.clientToken)).status).toBe(400);
    expect((await f.request(androidRoute, "POST", { ...request, stage: "other" }, android.clientToken)).status).toBe(400);
    const unrecognized = await f.request(androidRoute, "POST", request, android.clientToken);
    expect(unrecognized.status).toBe(200);
    expect(JSON.parse(unrecognized.data)).toEqual({});
    const { hub } = f;
    const minute = Math.floor(Date.now() / 60_000);
    const clock = (delta: number) => new Date((minute + delta) * 60_000).toISOString().slice(11, 16);
    vi.spyOn(hub._rt.models, "checkAuth").mockResolvedValue({ type: "oauth" });
    await hub.ambientModel.configure({ mode: "kulo-provider", providerId: "openai", modelId: "watch-test" });
    await hub.harness.commit(tx => setSubconsciousRuntimeModeInTx(tx, "active"), BG);
    await hub.assistantWatchRules.setQuietHours({ ...defaultQuietHours("UTC"), start: clock(-15), end: clock(15) });
    vi.spyOn(hub.ambientModel, "completeDedicatedBackgroundJson").mockResolvedValue(JSON.stringify({ action: "notify" }));
    const judged = vi.spyOn(hub.ambientModel, "completeBoundText");
    const classified = await hub._rt.androidNotifications.classify({
      version: 1, hubId: hub._rt.androidHubId, deviceId: android.deviceId, requestId: "req1", bindingId: "test",
      notificationId: "a".repeat(64), notificationVersion: "b".repeat(64), ruleRevision: 1,
      ruleText: "按事件整理", defaultRule: false,
      notification: { packageName: "ex.ops", appName: "值班提醒", title: "服务异常", text: "检查服务状态",
        subtext: "", postedAtMs: Date.now(), channelId: "ops", category: "msg", ongoing: false, clearable: true, groupSummary: false },
    }, new AbortController().signal);
    expect(classified.decision?.action).toBe("notify");
    const review = async () => {
      const result = await f.request(androidRoute, "POST", { ...request, decisionId: classified.decisionId }, android.clientToken);
      expect(result.status).toBe(200);
      return JSON.parse(result.data);
    };
    const { eventId } = await review();
    expect(eventId).toMatch(/^quiet-urgent:[a-f0-9]{64}$/);
    expect(await review()).toEqual({ eventId });
    const claim = async (token: string) => JSON.parse((await f.request("/api/quiet-hours/claim",
      "POST", { eventId, topicId: "root" }, token)).data);
    expect((await claim(f.phone.clientToken)).allowed).toBe(false);
    expect((await claim(android.clientToken)).allowed).toBe(true);
    expect((await claim(android.clientToken)).allowed).toBe(false);
    expect(await review()).toEqual({});
    expect(judged).toHaveBeenCalledTimes(1);
    vi.spyOn(hub._rt.quietDelivery, "prepareDeviceAlert").mockResolvedValueOnce({
      eventId, isCurrent: () => true,
      recheck: async () => (await f.admin("/api/devices/" + android.deviceId, "DELETE", { force: true })).status === 200,
    });
    const revoked = await f.request(androidRoute, "POST", { ...request, decisionId: classified.decisionId }, android.clientToken);
    expect(revoked.status).toBe(403);
  });
});
