import type { AuthorizePushQuiet } from "../packages/hub/src/push-quiet.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { handlePushChannelRoutes, assertDesktopOrHostOwner } from "../packages/hub/src/http/push-routes.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { PushChannelsRuntime, PushChannelsStore, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { bindTelegramStatus, getTelegramStatus } from "../packages/hub/src/push-telegram-status.js";
import { createPushOutboundRequester } from "../packages/hub/src/push-outbound-guard.js";
import { PushCoordinator, type PushCoordinatorOptions } from "../packages/hub/src/push-wiring.js";
import { createTestVault, makeTicketCard } from "./helpers/domain-fixtures.js";
import { createDeferred, registerCleanup, useTempDir } from "./helpers/temp-env.js";
import { createPushCoordinatorFixture } from "./helpers/push-harness.js";

const privateChat = "7654321234";
const target = { botToken: "998811:" + randomUUID().replaceAll("-", ""), chatId: privateChat };
const bot = { username: "kulo_fixture_bot", is_bot: true, id: 998811 };
const chat = (id: string) => ({ id: Number(id), type: "private" });
const ok = (result: unknown) => ({ ok: true as const, status: 200, bodyText: JSON.stringify({ ok: true, result }) });
const provider: PushChannelOutboundRequester = async (r, _s, authorize) => {
  if (authorize && !await authorize()) return { ok: false, code: "outbound_blocked" };
  const url = new URL(r.url);
  if (url.origin !== "https://api.telegram.org" || !url.pathname.startsWith("/bot" + target.botToken + "/")) throw new Error("Wrong endpoint");
  const body = JSON.parse(r.body);
  if (url.pathname.endsWith("/getMe")) return ok(bot);
  if (url.pathname.endsWith("/getChat")) return ok(chat(body.chat_id));
  if (!url.pathname.endsWith("/sendMessage")) throw new Error("Unexpected request");
  return ok({ message_id: 7, chat: chat(body.chat_id), from: bot });
};
const modes = { triggerModes: ["fallback_when_no_apns", "always_offline"] as const };
const ref = ({ id, updatedAt }: P.TelegramChannelView) => ({ id, updatedAt });
const otp = (raw: string) => JSON.parse(raw).text.match(/\d{6}/)[0] as string;
async function fixture(allowTelegramPreview?: () => Promise<boolean>) {
  const stateDir = useTempDir("kulo-tg-");
  const vault = createTestVault({ stateDir, seed: stateDir });
  const request = vi.fn(provider);
  const st = { now: 1_796_055_000_000, device: "mac", barrier: false, preview: "full" as P.ApnsContentPreviewMode };
  const now = () => st.now;
  const opts = { stateDir, now, connectionManager: { localVault: vault.vault, rememberSecrets: vi.fn() }, getDeviceId: () => st.device };
  const start = async () => {
    const runtime = new PushChannelsRuntime({ allowTelegramPreview, store: new PushChannelsStore(opts), requester: request, now,
      privacy: { isTicketPrivate: () => false, isTopicPrivate: () => false, mentionsHealth: (...v) => v.some(x => x?.includes("健康")) },
      getGlobalContentPreview: () => st.preview, getHubName: () => "host", redact: x => x, isHandoverBarrierActive: () => st.barrier });
    registerCleanup(() => runtime.close());
    await runtime.ready;
    return runtime;
  };
  const rt = await start();
  const last = () => request.mock.calls.at(-1)![0];
  const begin = async (chatId = privateChat, replace?: P.TelegramChannelView) => {
    const r = await rt.beginTelegram("owner", { ...target, chatId, replace: replace && ref(replace) });
    return { code: otp(last().body), challengeId: r.challengeId, remark: "个人", allAgentsAvailable: false };
  };
  const bind = async (chatId = privateChat, replace?: P.TelegramChannelView) =>
    P.TelegramChannelViewSchema.parse(await rt.confirmTelegram("owner", await begin(chatId, replace)));
  const alert = (eventId: string) => ({ eventId, createdAt: now(), category: "reply_completed" as const, title: "Build", summary: "Release ready" });
  return { stateDir, vault, st, request, rt, store: rt.store, last, start, begin, bind, alert };
}

describe("verified Telegram notifications", () => {
  it("requires one-time proof of the private recipient, scopes status, seals credentials and survives restart", async () => {
    const f = await fixture(), { store, rt } = f;
    const pending = await f.begin();
    expect(store.listViews()).toEqual([]);
    expect(await f.vault.vault.refs()).toEqual([]);
    await expect(rt.confirmTelegram("someone-else", pending)).rejects.toMatchObject({ code: "telegram_challenge_expired" });
    await expect(rt.confirmTelegram("owner", { ...pending, code: "000000" })).rejects.toMatchObject({ code: "telegram_code_invalid" });
    const ch = P.TelegramChannelViewSchema.parse(await rt.confirmTelegram("owner", pending));
    await expect(rt.confirmTelegram("owner", pending)).rejects.toMatchObject({ code: "telegram_challenge_expired" });
    expect(ch).toMatchObject({ ready: true, deviceId: "mac", remark: "个人", allAgentsAvailable: false, contentPreview: "none" });
    const h = {};
    const unbind = bindTelegramStatus(h, () => store.listViews().filter(c => c.type === "telegram"));
    expect(getTelegramStatus(h, false)).toEqual([]);
    expect(getTelegramStatus(h, true)[0]?.status).toBe("connected");
    const updated = P.TelegramChannelViewSchema.parse(await store.updateTelegram({ ...ref(ch), allAgentsAvailable: true, remark: "" }));
    expect(getTelegramStatus(h, false)).toMatchObject([{ id: ch.id, remark: "", status: "connected" }]);
    unbind();
    expect(getTelegramStatus(h, true)).toEqual([]);
    await expect(store.updateTelegram({ ...ref(ch), enabled: false })).rejects.toMatchObject({ code: "telegram_changed" });
    expect((await f.vault.vault.get("push-channel:" + ch.id))?.tokenSecret === target.botToken).toBe(true);
    const raw = [f.vault.vault.filePath, path.join(f.stateDir, "push-channels.json")].map(file => fs.readFileSync(file, "utf8")).join("");
    for (const x of [privateChat, target.botToken, "/bot" + target.botToken]) expect((raw + JSON.stringify(ch)).includes(x)).toBe(false);
    const restarted = await f.start();
    expect(restarted.store.getView(ch.id)).toEqual(updated);
    f.st.device = "standby";
    expect(restarted.store.getView(ch.id)?.ready).toBe(false);
    expect((await restarted.dispatchAlert(f.alert("moved"), modes))[0]).toMatchObject({ ok: false });
    expect(f.request).toHaveBeenCalledTimes(3);
  });

  it("rejects group, wrong sender, wrong recipient, malformed API replies and never reflects provider credentials", async () => {
    const f = await fixture();
    expect(P.TelegramBeginSchema.safeParse({ ...target, chatId: "-123456" }).success).toBe(false);
    expect(P.TelegramBeginSchema.safeParse({ ...target, botToken: target.botToken + "/hooks" }).success).toBe(false);
    expect(P.PushChannelCreateRequestSchema.safeParse({ type: "telegram", ...target }).success).toBe(false);
    expect(P.TelegramPolicySchema.safeParse({ id: randomUUID(), updatedAt: 1, remark: target.botToken }).success).toBe(false);
    f.request.mockResolvedValueOnce(ok(bot)).mockResolvedValueOnce(ok({ ...chat(privateChat), type: "group" }));
    await expect(f.begin()).rejects.toMatchObject({ code: "telegram_target_invalid" });
    expect(f.request).toHaveBeenCalledTimes(2);
    f.st.now += 31_000;
    f.request.mockRejectedValueOnce(new Error(target.botToken));
    await expect(f.begin()).rejects.toMatchObject({ code: "telegram_transport_error" });
    f.st.now += 31_000;
    const ch = await f.bind();
    for (const res of [ok({ message_id: 1, from: bot, chat: chat("888") }), ok({ message_id: 4, from: { ...bot, id: 999 }, chat: chat(privateChat) }),
      { ok: true as const, status: 200, bodyText: target.botToken }]) {
      f.request.mockResolvedValueOnce(res);
      expect(await f.rt.sendTest(ch.id, ch.updatedAt)).toEqual({ ok: false, code: "provider_error", status: 200 });
    }
    expect((await f.rt.sendTest(ch.id, ch.updatedAt)).ok).toBe(true);
    expect(JSON.parse(f.last().body)).toMatchObject({ chat_id: privateChat, text: expect.stringContaining("测试通知"), protect_content: true });
  });

  it("uses the stricter preview, blocks private previews and deduplicates accepted and unknown sends across restarts", async () => {
    const f = await fixture(), ch = await f.bind();
    f.request.mockClear();
    await f.rt.dispatchAlert(f.alert("first"), modes);
    expect(JSON.parse(f.last().body).text).not.toContain("Build");
    await f.store.updateTelegram({ ...ref(ch), contentPreview: "full" });
    await f.rt.dispatchAlert({ ...f.alert("private"), privateContext: true }, modes);
    expect(JSON.parse(f.last().body).text).not.toContain("Build");
    await f.rt.dispatchAlert({ ...f.alert("health"), summary: "健康" }, modes);
    expect(JSON.parse(f.last().body).text).not.toContain("健康");
    f.st.preview = "title";
    await f.rt.dispatchAlert(f.alert("title"), modes);
    expect(JSON.parse(f.last().body).text).toContain("Build");
    expect(JSON.parse(f.last().body).text).not.toContain("Release ready");
    f.st.preview = "full";
    await f.rt.dispatchAlert({ ...f.alert("full"), summary: "Release ready " + target.botToken }, modes);
    expect(f.last().body.includes(target.botToken)).toBe(false);
    f.request.mockResolvedValueOnce({ ok: false, code: "timeout", detail: target.botToken });
    const r = await f.rt.dispatchAlert({ ...f.alert("unknown"), dedupeKey: "alias" }, modes);
    expect(r).toEqual([{ channelId: ch.id, ok: false, code: "timeout" }]);
    expect(f.request).toHaveBeenCalledTimes(6);
    const restarted = await f.start();
    for (const event of ["first", "full", "unknown", "alias"]) expect(await restarted.dispatchAlert(f.alert(event), modes)).toEqual([]);
    expect(f.request).toHaveBeenCalledTimes(6);
  });

  it("denies untrusted previews, rechecks before writing, and fails closed when dedupe cannot persist", async () => {
    const allowed = vi.fn(async () => false);
    const f = await fixture(allowed), ch = await f.bind();
    await f.store.updateTelegram({ ...ref(ch), contentPreview: "full" });
    await f.rt.dispatchAlert(f.alert("member"), modes);
    expect(JSON.parse(f.last().body).text).not.toContain("Release ready");
    allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await f.rt.dispatchAlert(f.alert("revoked"), modes))[0]).toMatchObject({ ok: false, code: "outbound_blocked" });
    fs.writeFileSync(path.join(f.stateDir, "telegram-receipts.json"), "invalid");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    f.request.mockClear();
    try {
      expect((await f.rt.dispatchAlert(f.alert("failed"), modes))[0]?.ok).toBe(false);
      expect(f.request).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledOnce();
    } finally { warn.mockRestore(); }
  });

  it("keeps token paths away from proxy lookup and errors", async () => {
    let destination = "";
    const guarded = createPushOutboundRequester({ getForbiddenSelfPorts: () => new Set(), getSelfIps: () => new Set(),
      lookup: async () => [{ address: "203.0.113.12", family: 4 }], resolveProxy(url) {
        destination = url.href;
        throw new Error(target.botToken);
      } });
    const response = await guarded({ url: "https://api.telegram.org/bot" + target.botToken + "/getMe", headers: {}, method: "POST", body: "{}" });
    expect(destination === "https://api.telegram.org/").toBe(true);
    expect(response).toEqual({ ok: false, code: "transport_error" });
  });

  it("expires abandoned verifications, rate limits and refuses to save after a stale rebind", async () => {
    const f = await fixture();
    const original = await f.begin();
    await expect(f.begin()).rejects.toMatchObject({ code: "telegram_rate_limited" });
    f.st.now += 301_000;
    await expect(f.rt.confirmTelegram("owner", original)).rejects.toMatchObject({ code: "telegram_challenge_expired" });
    const ch = await f.bind();
    const stale = await f.begin("7654355", ch);
    await f.store.deleteChannel(ch.id, ch.updatedAt);
    await expect(f.rt.confirmTelegram("owner", stale)).rejects.toMatchObject({ code: "push_channel_not_found" });
    expect(f.store.listViews()).toEqual([]);
    expect(await f.vault.vault.refs()).toEqual([]);
  });

  it("pins revision before authorization and invalidates stale jobs on rebind, pause and deletion", async () => {
    const f = await fixture(), ch = await f.bind(), wait = createDeferred<boolean>();
    const old = f.alert("pending");
    const started = createDeferred();
    const delivery = f.rt.dispatchAlert({ ...old, authorize: async () => { started.resolve(); return wait.promise; } }, modes);
    await started.promise;
    f.st.now += 100;
    const next = await f.bind("87654321", ch);
    wait.resolve(true);
    expect((await delivery)[0]?.ok).toBe(false);
    expect(f.request).toHaveBeenCalledTimes(6);
    expect(await f.rt.dispatchAlert({ ...old, eventId: "stale" }, modes)).toEqual([]);
    await expect(f.rt.sendTest(ch.id, ch.updatedAt)).rejects.toMatchObject({ code: "telegram_changed" });
    await f.rt.dispatchAlert(f.alert("fresh"), modes);
    expect(JSON.parse(f.last().body).chat_id).toBe("87654321");
    const paused = P.TelegramChannelViewSchema.parse(await f.store.updateTelegram({ ...ref(next), enabled: false }));
    expect(await f.rt.dispatchAlert(f.alert("paused"), modes)).toEqual([]);
    await f.store.deleteChannel(ch.id, paused.updatedAt);
    expect(await f.vault.vault.refs()).toEqual([]);
    expect(await f.rt.dispatchAlert(f.alert("deleted"), modes)).toEqual([]);
  });

  it("blocks verification sends, tests and direct task completions during quiet hours", async () => {
    let quiet = true;
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async () => ({ allowed: !quiet, version: quiet ? 4 : 3 }));
    const f = await createPushCoordinatorFixture({ authorizeQuiet, bindTicketPush: () => async () => true });
    f.request.mockImplementation(provider);
    await expect(f.chRt.beginTelegram("owner", target)).rejects.toMatchObject({ code: "quiet_hours" });
    expect(f.request).not.toHaveBeenCalled();
    quiet = false;
    const challenge = await f.chRt.beginTelegram("owner", target);
    const ch = P.TelegramChannelViewSchema.parse(await f.chRt.confirmTelegram("owner", {
      challengeId: challenge.challengeId, code: otp(f.request.mock.calls.at(-1)![0].body), remark: "", allAgentsAvailable: false,
    }));
    quiet = true;
    f.request.mockClear();
    expect((await f.chRt.sendTest(ch.id, ch.updatedAt)).ok).toBe(false);
    expect(authorizeQuiet.mock.calls.every(([e]) => e.test === true && !e.title && !e.summary && !e.destination)).toBe(true);
    expect(JSON.stringify(authorizeQuiet.mock.calls)).not.toContain(target.botToken);
    authorizeQuiet.mockClear();
    const t = makeTicketCard("release", "ready", { createdAt: f.clock.now, completedAt: f.clock.now, resultDelivery: "submitted" });
    f.events.onTicketDelta({ upsert: [t], removed: [] });
    await vi.waitFor(() => expect(authorizeQuiet).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: "completed.release." + f.clock.now }), "push", false));
    expect(f.request).not.toHaveBeenCalled();
  });

  it("uses the smart grant only on the originally authorized Telegram chat for a committed result", async () => {
    const authorizeQuiet = vi.fn<AuthorizePushQuiet>(async e => ({ allowed: true, singleUse: !e.test, version: 4 }));
    const onQuietOutcome = vi.fn();
    const f = await createPushCoordinatorFixture({
      authorizeQuiet, onQuietOutcome, bindTicketPush: card => async () => card.id === "release",
    });
    f.request.mockImplementation(provider);
    const pending = await f.chRt.beginTelegram("owner", target);
    const ch = P.TelegramChannelViewSchema.parse(await f.chRt.confirmTelegram("owner", { challengeId: pending.challengeId,
      code: otp(f.request.mock.calls.at(-1)![0].body), remark: "", allAgentsAvailable: false }));
    authorizeQuiet.mockClear();
    f.request.mockClear();
    const t = makeTicketCard("release", "ready", { createdAt: f.clock.now, completedAt: f.clock.now, resultDelivery: "submitted" });
    f.events.onTicketDelta({ upsert: [t, { ...t, id: "revoked" }, t], removed: [] });
    await vi.waitFor(() => expect(onQuietOutcome).toHaveBeenCalledTimes(1));
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.request.mock.calls[0]![0].body).chat_id).toBe(privateChat);
    const id = "completed.release." + f.clock.now;
    expect(authorizeQuiet.mock.calls.every(([e]) => e.eventId === id && !e.notificationId)).toBe(true);
    expect(authorizeQuiet.mock.calls.filter(([, dest]) => dest === "push")).toHaveLength(1);
    expect(authorizeQuiet.mock.calls.filter(([, , final]) => final).map(([, dest]) => dest)).toEqual(["telegram:" + ch.id]);
    expect(onQuietOutcome).toHaveBeenCalledWith(expect.objectContaining({ eventId: id }), "accepted", expect.any(Number));
  });

  it("only publishes authorized submitted task completion once, leaving other channels untouched", async () => {
    const f = await createPushCoordinatorFixture();
    f.request.mockImplementation(provider);
    const pending = await f.chRt.beginTelegram("owner", target);
    const ch = P.TelegramChannelViewSchema.parse(await f.chRt.confirmTelegram("owner", { challengeId: pending.challengeId,
      code: otp(f.request.mock.calls.at(-1)![0].body), remark: "", allAgentsAvailable: false }));
    await f.chStore.updateTelegram({ ...ref(ch), contentPreview: "full" });
    let events!: Parameters<PushCoordinatorOptions["subscribe"]>[0];
    const coordinator = new PushCoordinator({
      apnsRuntime: f.runtime, channelsRuntime: f.chRt, privacyTracker: f.privacy, now: () => f.clock.now,
      bindTicketPush: card => async () => card.id !== "revoked", subscribe: fn => { events = fn; return () => undefined; },
      isHandoverBarrierActive: () => false, broadcastPushConfigUpdated: vi.fn(),
    });
    registerCleanup(() => coordinator.close());
    const t = makeTicketCard("release", "ready", { createdAt: f.clock.now, completedAt: f.clock.now, resultDelivery: "submitted" });
    f.request.mockClear();
    const dispatch = vi.spyOn(f.chRt, "dispatchAlert");
    events.onTicketDelta({ upsert: [t, { ...t, id: "revoked" }, { ...t, id: "waiting", resultDelivery: "pending" }, t], removed: [] });
    await Promise.all(dispatch.mock.results.map(r => r.value));
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.request.mock.calls[0]![0].body).chat_id).toBe(privateChat);
  });

  it("exposes only protected owner endpoints and blocks generic patch, deletion and forged callback", async () => {
    const f = await fixture();
    const route = async (path: string, method: string, body: Record<string, unknown> = {}, secure = true) => {
      const socket = new Socket(), req = new IncomingMessage(socket), res = new ServerResponse(req);
      req.method = method; req.headers.authorization = "Bearer fixture-owner";
      const parsedUrl = new URL("https://fixture.invalid/api/push/channels" + path);
      const authority = resolveHubRequestAuthority({ req, parsedUrl, hubAdminToken: "fixture-owner", requestOrigin: () => parsedUrl.origin,
        devices: { enabled: true, localNodeId: "owner", authenticateClient: () => undefined, isLocalPrincipal: () => true,
          isActivePairedPrincipal: () => false, isMobilePrincipal: () => false, isSshPrincipal: () => false } });
      let status = 0, payload: any;
      try {
        await handlePushChannelRoutes({ req, res, parsedUrl, pathname: parsedUrl.pathname, authority, readJsonObject: async () => body,
          sendJson: (_res, s, p) => { status = s; payload = p; } }, { runtime: f.rt, assertOwnerAccess: assertDesktopOrHostOwner, canManagePushCredentials: () => secure });
      } catch (e) { status = (e as { status: number }).status; }
      finally { socket.destroy(); }
      return { status, payload };
    };
    expect((await route("/telegram/begin", "POST", target, false)).status).toBe(403);
    expect((await route("/telegram/callback", "POST", { text: "launch" })).status).toBe(0);
    expect(f.request).not.toHaveBeenCalled();
    const start = await route("/telegram/begin", "POST", target);
    expect(start.status).toBe(200);
    const { payload } = await route("/telegram/confirm", "POST", { challengeId: start.payload.challengeId, code: otp(f.last().body) });
    const ch = P.TelegramChannelViewSchema.parse(payload.channel);
    expect((await route("", "GET")).payload.channels).toEqual([]);
    expect((await route("/telegram", "GET")).payload.channels).toEqual([ch]);
    expect((await route("/" + ch.id, "PATCH", { enabled: false })).status).toBe(400);
    expect((await route("/" + ch.id, "DELETE")).status).toBe(400);
    expect((await route("/telegram/test", "POST", ref(ch))).payload.ok).toBe(true);
    expect((await route("/telegram", "DELETE", ref(ch))).status).toBe(200);
    expect(f.store.listViews()).toEqual([]);
  });
});
