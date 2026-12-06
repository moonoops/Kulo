import { createDecipheriv, createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PushChannelViewSchema, WebhookPushPayloadV1Schema,
  type ApnsContentPreviewMode, type ApnsPushDestination, type PushChannelView,
  type BarkPushChannelConfig, type NtfyPushChannelConfig, type WebhookPushChannelConfig,
} from "@kulo/protocol";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { ConnectionVaultError } from "../packages/hub/src/connection-vault-errors.js";
import { DeviceConnectionError } from "../packages/hub/src/device-helpers.js";
import { resolveHubRequestAuthority } from "../packages/hub/src/http/authority.js";
import { handlePushChannelRoutes } from "../packages/hub/src/http/push-channels-routes.js";
import { buildBarkRequest, decryptBarkCiphertext, interpretBarkResponse } from "../packages/hub/src/push-channel-adapters/bark.js";
import { buildNtfyRequest } from "../packages/hub/src/push-channel-adapters/ntfy.js";
import * as wh from "../packages/hub/src/push-channel-adapters/webhook.js";
import { PushChannelsRuntime, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { PushChannelsStore } from "../packages/hub/src/push-channels-store.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const nowMs = 1_700_000_000_000;
const ttl = 300_000;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const pol = { name: "Fixture", enabled: true, categories: null, triggerMode: "fallback_when_no_apns", contentPreview: null } as const;
const bark = { type: "bark", serverOrigin: "https://bark.example.test", deviceKey: "fixture-bark-device" } as const;
const ntfy = { type: "ntfy", serverOrigin: "https://ntfy.example.test", topic: "fixture-subscriber" } as const;
const hook = { type: "webhook", url: "https://hooks.example.test/private-path?token=fixture-query" } as const;
const encKey = "测".repeat(10) + "XY";
const sigSec = "synthetic-webhook-secret";
const authHdr = "Bearer fixture-header";
const bearer = { type: "bearer", token: "fixture-bearer-token" } as const;
const basic = { type: "basic", username: "fixture-user", password: "fixture-password" } as const;
const genBody = "You have a new notification.";
const msg = { title: "处理完成 ✅", body: "报告已准备好 🧪", subtitle: "测试副标题" };
const dst: ApnsPushDestination = { kind: "topic", hubId: "fixture-hub-id", topicId: "fixture-topic-id" };
const fb = { triggerModes: ["fallback_when_no_apns"] as const };
const both = { triggerModes: ["fallback_when_no_apns", "always_offline"] as const };
type Alert = Parameters<PushChannelsRuntime["dispatchAlert"]>[0];
type OutRes = Awaited<ReturnType<PushChannelOutboundRequester>>;
const okOut = (status = 200, bodyText = '{"code":200}'): OutRes => ({ ok: true, status, bodyText });
const mkAlert = (eventId: string, p: Partial<Alert> = {}): Alert => ({
  eventId, createdAt: nowMs, category: "reply_completed", title: msg.title, subtitle: msg.subtitle,
  summary: msg.body, destination: dst, locale: "en", ...p,
});
const noLeak = (text: string, vals: string[]) => {
  for (const v of vals) expect(text.includes(v)).toBe(false);
};
const sign = (sec: string, id: string, ts: number, raw: string) =>
  "sha256=" + createHmac("sha256", sec).update(`v1:${id}.${ts}.`, "utf8").update(raw, "utf8").digest("hex");

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function storeFix(stateDir = useTempDir("kulo-push-channels-")) {
  const st = { now: nowMs, locked: false };
  const chk = () => { if (st.locked) throw new ConnectionVaultError("connection_vault_locked"); };
  const openVault = () => new LocalConnectionVault({
    stateDir,
    keyStore: {
      async getOrCreateKey(ns) {
        chk();
        return createHash("sha256").update(stateDir).update(ns).digest();
      },
      async checkAvailability() { chk(); },
    },
  });
  const vault = openVault();
  const rememberSecrets = vi.fn<(_: readonly string[]) => void>();
  const onPersist = vi.fn<(_: { vaultChanged: boolean }) => void>();
  const opts = { stateDir, now: () => st.now, connectionManager: { localVault: vault, rememberSecrets }, onPersist };
  const store = new PushChannelsStore(opts);
  const fields = (id: string) => opts.connectionManager.localVault.get("push-channel:" + id);
  const lock = () => {
    st.locked = true;
    opts.connectionManager.localVault = openVault();
  };
  return { stateDir, st, opts, store, vault, fields, lock, rememberSecrets, onPersist };
}

function rtFix(
  sf = storeFix(),
  requester: PushChannelOutboundRequester = async () => okOut(),
  limits: { timeoutMs?: number; maxResponseBytes?: number; retryDelayMs?: number } = {},
) {
  const ps = { global: "full" as ApnsContentPreviewMode, hubName: "Fixture Hub", barrier: false };
  const request = vi.fn(requester);
  const runtime = new PushChannelsRuntime({
    store: sf.store, requester: request, now: () => sf.st.now, retryDelayMs: 1, ...limits,
    privacy: {
      isTopicPrivate: (id) => id === "private-topic",
      isTicketPrivate: (id) => id === "private-ticket",
      mentionsHealth: (...vs) => vs.some((v) => v?.includes("600 大卡")),
    },
    getGlobalContentPreview: () => ps.global,
    getHubName: () => ps.hubName,
    redact: (s) => s.replaceAll("fixture-credential", "[redacted]"),
    isHandoverBarrierActive: () => ps.barrier,
  });
  registerCleanup(() => runtime.close());
  return { ...sf, ps, runtime, request };
}

describe("Bark, ntfy, and Webhook v1 wire formats", () => {
  it.each([[false, "active"], [true, "timeSensitive"]] as const)("formats Bark urgency %s and encrypts AES-256-CBC", (urgent, level) => {
    const barkCfg: BarkPushChannelConfig = { ...pol, ...bark };
    const req = buildBarkRequest(barkCfg, { ...msg, urgent, contentPreview: "full" });
    expect(req).toMatchObject({ method: "POST", url: bark.serverOrigin + "/push" });
    expect(req.headers["content-type"]).toMatch(/application\/json.*utf-8/i);
    expect(JSON.parse(req.body)).toEqual({ device_key: bark.deviceKey, ...msg, group: "Kulo", sound: "default", level });
    if (!urgent) return;
    const encCfg = { ...barkCfg, barkEncryptKey: encKey };
    const pay = { ...msg, urgent: true, contentPreview: "full" as const };
    const fixed = buildBarkRequest(encCfg, pay, { iv: "0123456789AbCdEf" });
    expect(buildBarkRequest(encCfg, pay, { iv: "0123456789AbCdEf" }).body).toBe(fixed.body);
    for (const k of ["x".repeat(31), "x".repeat(33), "测".repeat(32)]) {
      expect(() => buildBarkRequest({ ...encCfg, barkEncryptKey: k }, pay)).toThrow();
    }
    expect(() => buildBarkRequest(encCfg, pay, { iv: "短".repeat(16) })).toThrow();
    const ivs = new Set<string>();
    for (const r of [fixed, ...Array.from({ length: 12 }, () => buildBarkRequest(encCfg, pay))]) {
      const { device_key, ciphertext, iv } = JSON.parse(r.body);
      expect([JSON.parse(r.body), ivs.has(iv)]).toEqual([{ device_key: bark.deviceKey, ciphertext, iv }, false]);
      expect(iv).toMatch(/^[A-Za-z0-9]{16}$/);
      ivs.add(iv);
      noLeak(r.body, [...Object.values(msg), encKey, '"title"', '"subtitle"', '"group"']);
      const dec = createDecipheriv("aes-256-cbc", Buffer.from(encKey), Buffer.from(iv, "ascii"));
      const inner = JSON.parse(Buffer.concat([dec.update(Buffer.from(ciphertext, "base64")), dec.final()]).toString("utf8"));
      expect(inner).toEqual({ ...msg, level: "timeSensitive", group: "Kulo", sound: "default" });
      expect(decryptBarkCiphertext(ciphertext, iv, encKey)).toEqual(inner);
    }
    expect(interpretBarkResponse({ ok: true, status: 200, bodyText: '{"code":400,"message":"private-provider-detail"}' }))
      .toEqual({ ok: false, code: "provider_error", status: 200 });
    expect(interpretBarkResponse({ ok: true, status: 201, bodyText: '{"code":200}' })).toEqual({ ok: true, status: 201 });
  });

  it.each([
    [undefined, undefined, false],
    [bearer, "Bearer " + bearer.token, true],
    [basic, "Basic " + Buffer.from(`${basic.username}:${basic.password}`).toString("base64"), false],
  ] as const)("publishes ntfy JSON at origin with ASCII headers", (auth, hdr, urgent) => {
    const ntfyCfg: NtfyPushChannelConfig = { ...pol, ...ntfy };
    const req = buildNtfyRequest({ ...ntfyCfg, auth }, { ...msg, urgent, contentPreview: "full" });
    expect([req.method, new URL(req.url).href, req.headers.authorization]).toEqual(["POST", ntfy.serverOrigin + "/", hdr]);
    expect(req.headers["content-type"]).toMatch(/application\/json.*utf-8/i);
    for (const [k, v] of Object.entries(req.headers)) expect(k + v).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(req.body)).toEqual({
      topic: ntfy.topic, title: msg.title, message: `${msg.subtitle}\n${msg.body}`,
      priority: urgent ? 4 : 3, tags: urgent ? ["warning"] : ["bell"],
    });
  });

  it.each(["none", "title", "full"] as const)("builds Webhook v1 %s payload and verifies HMAC-SHA256 replay window", (cp) => {
    const f = {
      category: "reply_completed", timestamp: nowMs, ...msg,
      hubName: "Fixture Hub", destination: dst, genericBody: genBody, contentPreview: cp,
    } as const;
    const body = WebhookPushPayloadV1Schema.parse(JSON.parse(wh.buildWebhookBody(f)));
    expect(body.eventId).toMatch(uuidV4);
    expect(JSON.parse(wh.buildWebhookBody(f)).eventId).not.toBe(body.eventId);
    expect(body).toEqual({
      version: 1, event: f.category, eventId: body.eventId, timestamp: nowMs, contentPreview: cp,
      ...(cp === "none" ? { title: "Kulo", body: genBody } : {
        title: msg.title, hubName: f.hubName, destination: dst,
        ...(cp === "full" ? { subtitle: msg.subtitle, body: msg.body } : { body: genBody }),
      }),
    });
    if (cp !== "full") return;
    const hookCfg: WebhookPushChannelConfig = { ...pol, ...hook, signingSecret: sigSec };
    const rawBody = '{"text":"测试🧪\\n","v":1}';
    const deliveryId = randomUUID();
    const ts = nowMs / 1000;
    const sig = sign(sigSec, deliveryId, ts, rawBody);
    const reqF = { category: "attention_required" as const, deliveryId, rawBody, timestampSeconds: ts };
    for (const auth of [undefined, authHdr]) {
      const r = wh.buildWebhookRequest({ ...hookCfg, authHeader: auth }, reqF);
      expect(r).toMatchObject({ url: hook.url, method: "POST", body: rawBody });
      expect(r.headers).toMatchObject({
        "x-kulo-event": reqF.category, "x-kulo-delivery": deliveryId,
        "x-kulo-timestamp": String(ts), "x-kulo-signature-256": sig,
      });
      expect(r.headers.authorization).toBe(auth);
    }
    expect(wh.signWebhookPayload(sigSec, deliveryId, ts, rawBody)).toBe(sig);
    const env = { signingSecret: sigSec, deliveryId, timestampSeconds: ts, rawBody, signatureHeader: sig, nowSeconds: ts, maxSkewSeconds: 300 };
    expect([wh.verifyWebhookSignature(env), wh.verifyWebhookSignature({ ...env, nowSeconds: ts + 300 })]).toEqual([true, true]);
    const bads = [
      { rawBody: rawBody + "\n" }, { deliveryId: randomUUID() }, { timestampSeconds: ts + 1 },
      { nowSeconds: ts + 301 }, { nowSeconds: ts - 301 }, { signatureHeader: "sha256=ff" },
    ];
    for (const c of bads) expect(wh.verifyWebhookSignature({ ...env, ...c })).toBe(false);
  });
});

describe("channel metadata, Vault, and local delivery state", () => {
  it("separates public metadata from Vault secrets, redacts strictly, and rejects credential fields", async () => {
    const pub = storeFix();
    await pub.store.createChannel({ ...bark, serverOrigin: "https://api.day.app" });
    await pub.store.createChannel({ ...ntfy, serverOrigin: "https://ntfy.sh" });
    const pubHook = await pub.store.createChannel({ type: "webhook", url: "https://public-hooks.example.test" });
    expect(await pub.fields(pubHook.channel.id))
      .toEqual({ endpointUrlSecret: "https://public-hooks.example.test", signingSecret: pubHook.signingSecret });
    expect(new Set(pub.rememberSecrets.mock.calls.flatMap(([vs]) => vs))).toEqual(new Set([bark.deviceKey, pubHook.signingSecret]));

    const f = storeFix();
    const s = f.store;
    await s.ready;
    const b = (await s.createChannel({ ...bark, barkEncryptKey: encKey })).channel;
    const n = (await s.createChannel({ ...ntfy, auth: bearer })).channel;
    const nb = (await s.createChannel({ ...ntfy, topic: ntfy.topic + "-basic", auth: basic })).channel;
    const w = await s.createChannel({ ...hook, authHeader: authHdr });
    expect(await f.fields(b.id)).toEqual({
      endpointUrlSecret: `${bark.serverOrigin}/${bark.deviceKey}`,
      deviceKeySecret: bark.deviceKey,
      barkEncryptKeySecret: encKey,
    });
    expect(await f.fields(n.id)).toEqual({
      endpointUrlSecret: `${ntfy.serverOrigin}/${ntfy.topic}`,
      tokenSecret: bearer.token,
    });
    expect(await f.fields(nb.id)).toEqual({
      endpointUrlSecret: `${ntfy.serverOrigin}/${ntfy.topic}-basic`,
      basicUser: basic.username,
      basicPasswordSecret: basic.password,
    });
    expect(await f.fields(w.channel.id)).toEqual({
      endpointUrlSecret: hook.url,
      signingSecret: w.signingSecret,
      authHeaderSecret: authHdr,
    });
    expect((await f.vault.refs()).sort()).toEqual([b.id, n.id, nb.id, w.channel.id].map((id) => "push-channel:" + id).sort());
    const up = `${basic.username}:${basic.password}`;
    const b64 = "Basic " + Buffer.from(up).toString("base64");
    const secrets = [bark.deviceKey, encKey, bearer.token, basic.password, up, b64, w.signingSecret!, authHdr, hook.url];
    expect(new Set(f.rememberSecrets.mock.calls.flatMap(([vs]) => vs))).toEqual(new Set(secrets));
    expect(f.onPersist.mock.calls).toEqual(Array.from({ length: 4 }, () => [{ vaultChanged: true }]));
    await s.updateChannel(n.id, { name: "Updated title", enabled: false });
    expect(f.onPersist).toHaveBeenLastCalledWith({ vaultChanged: false });
    f.onPersist.mockClear();
    await s.updateChannelState(n.id, { lastErrorCode: "timeout", lastErrorAt: nowMs, lastSuccessAt: nowMs - 1 });
    expect(f.onPersist).not.toHaveBeenCalled();
    const meta = path.join(f.stateDir, "push-channels.json");
    const cache = path.join(f.stateDir, "cache", "push-runtime-state.json");
    const views = s.listViews().map((c) => PushChannelViewSchema.parse(c));
    expect(views.map((c) => c.endpointSummary).sort())
      .toEqual([bark.serverOrigin, ntfy.serverOrigin, ntfy.serverOrigin, new URL(hook.url).origin].sort());
    const leakList = [...secrets, "private-path", "fixture-query", basic.username, ntfy.topic];
    for (const file of [meta, cache, f.vault.filePath]) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      noLeak(fs.readFileSync(file, "utf8"), leakList);
    }
    expect(JSON.parse(fs.readFileSync(meta, "utf8")).version).toBe(1);
    expect(fs.readFileSync(meta, "utf8")).not.toMatch(/last(Success|Error)/);
    noLeak(JSON.stringify(views), [...secrets, "private-path", "fixture-query", ntfy.topic]);
    const cold = new PushChannelsStore(f.opts);
    await cold.ready;
    expect(cold.getChannelState(n.id)).toMatchObject({ lastErrorCode: "timeout", lastErrorAt: nowMs, lastSuccessAt: nowMs - 1 });
    await s.reloadFromDisk();
    expect(s.getView(n.id)).toMatchObject({ name: "Updated title", enabled: false, authType: "bearer", lastErrorCode: "timeout" });
    await s.deleteChannel(n.id);
    expect([s.getView(n.id), await f.fields(n.id)]).toEqual([undefined, undefined]);
    expect(fs.readFileSync(cache, "utf8")).not.toContain(n.id);
    fs.writeFileSync(cache, JSON.stringify({ version: 1, channels: { [n.id]: { lastErrorAt: nowMs } } }));
    await cold.reloadFromDisk();
    expect(JSON.parse(fs.readFileSync(cache, "utf8"))).toEqual({ version: 1, channels: {} });

    const doc = JSON.parse(fs.readFileSync(meta, "utf8"));
    doc.channels[0].deviceKeySecret = "unexpected-fixture-field";
    fs.writeFileSync(meta, JSON.stringify(doc));
    await expect(new PushChannelsStore(f.opts).ready).rejects.toMatchObject({ status: 500, code: "push_channels_state_invalid" });
  });

  it("unbinds Bark/ntfy/Webhook credentials on endpoint changes, rotates secrets, and repairs verifiable webhooks", async () => {
    const f = storeFix();
    const s = f.store;
    const upd = s.updateChannel.bind(s);
    const step = async (id: string, p: Parameters<typeof upd>[1], exp: Record<string, string>) => {
      await upd(id, p);
      expect(await f.fields(id)).toEqual(exp);
    };
    const o2 = "https://second.example.test";
    const bId = (await s.createChannel({ ...bark, barkEncryptKey: encKey })).channel.id;
    await step(bId, { type: "bark", deviceKey: "new-device" }, {
      endpointUrlSecret: `${bark.serverOrigin}/new-device`,
      deviceKeySecret: "new-device",
    });
    await upd(bId, { type: "bark", barkEncryptKey: encKey });
    await upd(bId, { type: "bark", serverOrigin: o2 });
    expect(s.getView(bId)).toMatchObject({ endpointSummary: o2, ready: false, hasDeviceKey: false, hasBarkEncryptKey: false });
    expect([(await f.fields(bId)) ?? {}, s.getResolvedChannel(bId)]).toMatchObject([{}, { unavailableCode: "invalid_target" }]);
    const r = rtFix(f);
    expect(await r.runtime.sendTest(bId)).toEqual({ ok: false, code: "invalid_target" });
    expect(r.request).not.toHaveBeenCalled();
    await upd(bId, { type: "bark", serverOrigin: bark.serverOrigin, deviceKey: "new-device", barkEncryptKey: encKey });
    expect(s.getResolvedChannel(bId)?.config).toMatchObject({ deviceKey: "new-device", barkEncryptKey: encKey });
    await step(bId, { type: "bark", serverOrigin: o2, deviceKey: "replacement-device" }, {
      endpointUrlSecret: `${o2}/replacement-device`, deviceKeySecret: "replacement-device",
    });
    await upd(bId, { type: "bark", barkEncryptKey: encKey });
    await upd(bId, { type: "bark", barkEncryptKey: null });
    expect(await f.fields(bId)).not.toHaveProperty("barkEncryptKeySecret");
    expect(s.getView(bId)).toMatchObject({ hasBarkEncryptKey: false, ready: true });

    const nId = (await s.createChannel({ ...ntfy, auth: bearer })).channel.id;
    await step(nId, { type: "ntfy", serverOrigin: o2 }, { endpointUrlSecret: `${o2}/${ntfy.topic}` });
    await upd(nId, { type: "ntfy", auth: bearer });
    await step(nId, { type: "ntfy", topic: "changed-topic" }, { endpointUrlSecret: `${o2}/changed-topic` });
    await upd(nId, { type: "ntfy", serverOrigin: ntfy.serverOrigin, topic: ntfy.topic, auth: basic });
    expect(s.getResolvedChannel(nId)?.config).toMatchObject({ ...ntfy, auth: basic });
    await step(nId, { type: "ntfy", auth: null }, { endpointUrlSecret: `${ntfy.serverOrigin}/${ntfy.topic}` });
    expect(s.getView(nId)).toMatchObject({ authType: "none", ready: true });

    const { channel: { id: wId }, signingSecret: old } = await s.createChannel({ ...hook, authHeader: authHdr });
    const newUrl = hook.url.replace("private-path", "next-path");
    await step(wId, { type: "webhook", url: newUrl }, { endpointUrlSecret: newUrl, signingSecret: old! });
    await upd(wId, { type: "webhook", url: hook.url, authHeader: "Bearer new-header" });
    expect(s.getResolvedChannel(wId)?.config).toMatchObject({ url: hook.url, authHeader: "Bearer new-header", signingSecret: old });
    await upd(wId, { type: "webhook", authHeader: null });
    const rot = await s.rotateWebhookSecret(wId);
    expect(Boolean(rot.signingSecret) && rot.signingSecret !== old).toBe(true);
    expect(await f.fields(wId)).toEqual({ endpointUrlSecret: hook.url, signingSecret: rot.signingSecret });
    const env = { deliveryId: randomUUID(), timestampSeconds: nowMs / 1000, rawBody: '{"test":"💡"}' };
    const oldSig = sign(old!, env.deliveryId, env.timestampSeconds, env.rawBody);
    expect(wh.verifyWebhookSignature({ ...env, signingSecret: rot.signingSecret, signatureHeader: oldSig })).toBe(false);
    noLeak(JSON.stringify([rot.channel, s.getView(wId), s.listViews()]), [old!, rot.signingSecret, hook.url]);

    const w2 = (await s.createChannel({ ...hook, authHeader: authHdr })).channel.id;
    const ref = "push-channel:" + w2;
    await f.vault.set(ref, { endpointUrlSecret: "https://different.example.test/", authHeaderSecret: authHdr });
    await s.reloadFromDisk();
    expect(await r.runtime.sendTest(w2)).toEqual({ ok: false, code: "invalid_target" });
    await expect(s.rotateWebhookSecret(w2)).rejects.toMatchObject({ status: 400 });
    expect(r.request).not.toHaveBeenCalled();
    await f.vault.set(ref, { endpointUrlSecret: hook.url, authHeaderSecret: authHdr });
    await s.reloadFromDisk();
    expect(s.getView(w2)?.ready).toBe(false);
    const rep = await s.rotateWebhookSecret(w2);
    expect(rep.channel).toMatchObject({ id: w2, hasSigningSecret: true, ready: true });
    expect(await f.fields(w2)).toEqual({ endpointUrlSecret: hook.url, authHeaderSecret: authHdr, signingSecret: rep.signingSecret });
  });

  it("handles locked Vault, atomic disk-failure rollback, and 32-channel concurrency limits", async () => {
    const f = storeFix();
    const orig = await f.store.createChannel({ ...hook, authHeader: authHdr });
    const id = orig.channel.id;
    f.lock();
    await f.store.reloadFromDisk();
    const cold = new PushChannelsStore(f.opts);
    await cold.ready;
    for (const s of [f.store, cold]) {
      const res = s.getResolvedChannel(id);
      expect(s.listViews()).toEqual([expect.objectContaining({ id, ready: false, hasSigningSecret: true, hasAuthHeader: true })]);
      expect([res?.unavailableCode, res?.config]).toEqual(["vault_unavailable", undefined]);
    }
    const r = rtFix({ ...f, store: cold });
    expect(await r.runtime.sendTest(id)).toEqual({ ok: false, code: "vault_unavailable" });
    f.onPersist.mockClear();
    await cold.updateChannel(id, { enabled: false, categories: ["run_failed"], triggerMode: "always_offline" });
    expect(f.onPersist.mock.calls).toEqual([[{ vaultChanged: false }]]);
    const lockedOps = [
      () => cold.updateChannel(id, { type: "webhook", authHeader: null }),
      () => cold.createChannel(bark), () => cold.rotateWebhookSecret(id), () => cold.deleteChannel(id),
    ];
    for (const op of lockedOps) await expect(op()).rejects.toMatchObject({ status: 503, code: "connection_vault_locked" });
    f.st.locked = false;
    await cold.reloadFromDisk();
    expect(cold.getView(id)).toMatchObject({ ready: true, enabled: false, categories: ["run_failed"], triggerMode: "always_offline" });
    expect(cold.getResolvedChannel(id)?.config).toMatchObject({ url: hook.url, authHeader: authHdr, signingSecret: orig.signingSecret });
    expect(await r.runtime.sendTest(id)).toEqual({ ok: true, status: 200 });
    const noV = new PushChannelsStore({ ...f.opts, connectionManager: { localVault: undefined, rememberSecrets: vi.fn() } });
    await noV.ready;
    await expect(noV.rotateWebhookSecret(id)).rejects.toMatchObject({ status: 503, code: "connection_vault_unavailable" });

    const rb = storeFix();
    const rs = rb.store;
    const { channel } = await rs.createChannel({ ...hook, authHeader: authHdr });
    const before = await rb.fields(channel.id);
    rs.updateChannelState(channel.id, { lastErrorAt: nowMs, lastErrorCode: "timeout" });
    const prevView = rs.getView(channel.id);
    const cache = path.join(rb.stateDir, "cache", "push-runtime-state.json");
    const prevCache = fs.readFileSync(cache);
    const meta = path.join(rb.stateDir, "push-channels.json");
    const bak = meta + ".saved";
    fs.renameSync(meta, bak);
    fs.mkdirSync(meta);
    rb.onPersist.mockClear();
    const ops = [
      () => rs.createChannel(ntfy), () => rs.updateChannel(channel.id, { type: "webhook", url: hook.url + "-next" }),
      () => rs.rotateWebhookSecret(channel.id), () => rs.deleteChannel(channel.id),
    ];
    for (const op of ops) {
      await expect(op()).rejects.toThrow();
      expect([await rb.vault.refs(), await rb.fields(channel.id), rs.listViews(), fs.readFileSync(cache).equals(prevCache)])
        .toEqual([["push-channel:" + channel.id], before, [prevView], true]);
      expect(rb.onPersist).not.toHaveBeenCalled();
    }
    fs.rmdirSync(meta);
    fs.renameSync(bak, meta);
    await rs.updateChannel(channel.id, { type: "webhook", authHeader: "Bearer recovered" });
    expect(await rb.fields(channel.id)).toMatchObject({ authHeaderSecret: "Bearer recovered" });

    const lim = storeFix();
    const ls = lim.store;
    const res = await Promise.allSettled(Array.from({ length: 33 }, (_, i) => ls.createChannel({ ...ntfy, topic: "t" + i })));
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(32);
    expect(res.filter((x) => x.status === "rejected"))
      .toEqual([{ status: "rejected", reason: expect.objectContaining({ status: 400, code: "push_channels_limit_reached" }) }]);
    const [c1, c2] = ls.listViews();
    await Promise.all([
      ls.updateChannel(c1!.id, { name: "Merged edit" }), ls.updateChannel(c1!.id, { enabled: false }),
      ls.deleteChannel(c2!.id), ls.createChannel(bark),
    ]);
    await ls.reloadFromDisk();
    expect([ls.getView(c1!.id), ls.getView(c2!.id)]).toMatchObject([{ name: "Merged edit", enabled: false }, undefined]);
    expect((await lim.vault.refs()).sort()).toEqual(ls.listViews().map((c) => "push-channel:" + c.id).sort());
  });
});

describe("privacy projection, dispatch policy, retries, and cancellation", () => {
  it("projects minimal localized payloads on private context, redacts secrets, and clamps public ntfy", async () => {
    const f = rtFix();
    for (const c of [bark, ntfy, hook]) await f.store.createChannel(c);
    const privCases: Array<Partial<Alert>> = [
      { destination: { kind: "topic", hubId: "private-hub", topicId: "private-topic" } },
      { destination: { kind: "task", hubId: "private-hub", ticketId: "private-ticket" } },
      { title: "600 大卡" }, { subtitle: "600 大卡" }, { summary: "600 大卡" },
      { privateContext: true, locale: "zh" }, {},
    ];
    const wireIds = new Set<string>();
    for (const [i, patch] of privCases.entries()) {
      f.ps.global = i === privCases.length - 1 ? "none" : "full";
      const ev = mkAlert("business-event-" + i, { dedupeKey: "business-key-" + i, ...patch });
      f.request.mockClear();
      expect((await f.runtime.dispatchAlert(ev, fb)).filter((x) => x.ok)).toHaveLength(3);
      const body = ev.locale === "en" ? genBody : "你有一条新通知。";
      for (const [req] of f.request.mock.calls) {
        noLeak(JSON.stringify(req), [
          ev.eventId, ev.dedupeKey!, msg.title, msg.subtitle, msg.body, "600 大卡",
          "private-topic", "private-ticket", "private-hub", dst.hubId, "fixture-topic-id", f.ps.hubName,
        ]);
        const d = JSON.parse(req.body);
        expect([d.subtitle, d.destination, d.hubName]).toEqual([undefined, undefined, undefined]);
        if (req.url === hook.url) {
          expect(WebhookPushPayloadV1Schema.parse(d)).toEqual({
            version: 1, event: ev.category, timestamp: nowMs, contentPreview: "none",
            eventId: expect.stringMatching(uuidV4), title: "Kulo", body,
          });
          expect(wireIds.has(d.eventId)).toBe(false);
          wireIds.add(d.eventId);
        } else if (req.url.startsWith(bark.serverOrigin)) {
          expect(d).toMatchObject({ title: "Kulo", body, group: "Kulo" });
        } else {
          expect(d).toMatchObject({ topic: ntfy.topic, title: "Kulo", message: body, tags: [] });
        }
      }
    }

    const r = rtFix();
    for (const c of [bark, hook, { ...ntfy, serverOrigin: "https://ntfy.sh" }]) await r.store.createChannel(c);
    r.ps.hubName = "Hub 600 大卡";
    await r.runtime.dispatchAlert(mkAlert("normal", {
      title: "title fixture-credential", subtitle: "subtitle fixture-credential", summary: "body fixture-credential",
    }), fb);
    for (const [req] of r.request.mock.calls) {
      noLeak(req.body, ["fixture-credential", "600 大卡"]);
      const d = JSON.parse(req.body);
      expect(d.title).toBe("title [redacted]");
      if (new URL(req.url).hostname === "ntfy.sh") {
        expect(d.message).toBe(genBody);
        noLeak(req.body, ["subtitle", "body [redacted]"]);
      } else {
        expect(d).toMatchObject({ subtitle: "subtitle [redacted]", body: "body [redacted]" });
        if (req.url === hook.url) expect([d.contentPreview, d.destination, d.hubName]).toEqual(["full", dst, undefined]);
      }
    }
    const findId = (t: string) => r.store.listViews().find((c) => c.type === t)!.id;
    await r.store.updateChannel(findId("webhook"), { contentPreview: "full" });
    r.ps.global = "title";
    r.ps.hubName = "Hub fixture-credential";
    r.request.mockClear();
    await r.runtime.dispatchAlert(mkAlert("capped"), fb);
    const hReq = r.request.mock.calls.find(([req]) => req.url === hook.url)![0];
    expect(JSON.parse(hReq.body)).toMatchObject({ contentPreview: "title", body: genBody, title: msg.title, hubName: "Hub [redacted]" });
    noLeak(hReq.body, [msg.subtitle, msg.body]);
    r.ps.global = "full";
    await r.store.updateChannel(findId("ntfy"), { contentPreview: "full" });
    r.request.mockClear();
    await r.runtime.dispatchAlert(mkAlert("explicit-public"), fb);
    const nReq = r.request.mock.calls.find(([req]) => new URL(req.url).hostname === "ntfy.sh")![0];
    expect(JSON.parse(nReq.body).message).toBe(`${msg.subtitle}\n${msg.body}`);
  });

  it("filters categories/modes/TTL/dedupe, bounds 2000-key LRU, and retries once reusing signed bytes", async () => {
    const f = rtFix();
    const bId = (await f.store.createChannel({ ...bark, categories: ["run_failed"] })).channel.id;
    const nId = (await f.store.createChannel({ ...ntfy, triggerMode: "always_offline" })).channel.id;
    await f.store.createChannel({ ...hook, enabled: false });
    const ev = mkAlert("event-id", { category: "run_failed", dedupeKey: "delivery-key" });
    const disp = (e: Alert, m = both) => f.runtime.dispatchAlert(e, m);
    expect(await disp(ev, { triggerModes: [] })).toEqual([]);
    f.ps.barrier = true;
    expect(await disp(ev)).toEqual([]);
    f.ps.barrier = false;
    expect(await disp({ ...ev, createdAt: nowMs - ttl - 1 })).toEqual([]);
    for (const cat of ["sync_hint", "live_activity"]) expect(await disp({ ...ev, category: cat } as Alert)).toEqual([]);
    expect(await disp({ ...ev, category: "reply_completed" }, fb)).toEqual([]);
    expect(await disp(ev, fb)).toEqual([{ channelId: bId, ok: true, status: 200 }]);
    expect(await disp(ev)).toEqual([{ channelId: nId, ok: true, status: 200 }]);
    expect(await disp({ ...ev, dedupeKey: "different-key" })).toEqual([]);
    expect(await disp({ ...ev, eventId: "different-id" })).toEqual([]);
    f.st.now += ttl - 1;
    expect(await disp({ ...ev, createdAt: f.st.now })).toEqual([]);
    f.st.now += 2;
    expect(await disp({ ...ev, createdAt: f.st.now })).toHaveLength(2);

    const lru = rtFix();
    await lru.store.createChannel(bark);
    const go = (i: number) => lru.runtime.dispatchAlert(mkAlert("lru-" + i), fb);
    for (let i = 0; i < 2_000; i++) await go(i);
    expect(await go(0)).toEqual([]);
    await go(2_000);
    expect([await go(0), (await go(1)).length, lru.request.mock.calls.length]).toEqual([[], 1, 2_002]);

    const r = rtFix();
    const { channel, signingSecret: sec } = await r.store.createChannel(hook);
    const httpErr = (status: number, retry: boolean): [OutRes, boolean] => [{ ok: false, code: "http_error", status }, retry];
    const cases: Array<[OutRes, boolean]> = [
      [{ ok: false, code: "transport_error", detail: "sensitive transport detail" }, true],
      [{ ok: false, code: "timeout" }, true],
      ...[429, 502, 503, 504].map((s) => httpErr(s, true)),
      ...[301, 400, 401, 403, 404, 408, 500, 501].map((s) => httpErr(s, false)),
      [{ ok: false, code: "invalid_target" }, false],
      [{ ok: false, code: "outbound_blocked" }, false],
    ];
    for (const [i, [first, retry]] of cases.entries()) {
      r.request.mockClear();
      r.request.mockResolvedValueOnce(first);
      const [out] = await r.runtime.dispatchAlert(mkAlert("retry-" + i), fb);
      expect([r.request.mock.calls.length, out?.ok, "detail" in (out ?? {})]).toEqual([retry ? 2 : 1, retry, false]);
      if (!retry) continue;
      const [a, b] = [r.request.mock.calls[0]![0], r.request.mock.calls[1]![0]];
      const sigOf = (q: typeof a) => sign(sec!, q.headers["x-kulo-delivery"]!, Number(q.headers["x-kulo-timestamp"]), q.body);
      expect([a.body, b.headers["x-kulo-delivery"]]).toEqual([b.body, a.headers["x-kulo-delivery"]]);
      expect(a.headers["x-kulo-delivery"]).toMatch(uuidV4);
      expect([a.headers["x-kulo-signature-256"], b.headers["x-kulo-signature-256"]]).toEqual([sigOf(a), sigOf(b)]);
    }
    r.request.mockClear();
    r.request.mockResolvedValue({ ok: false, code: "http_error", status: 503, detail: "sensitive transport detail" });
    expect(await r.runtime.dispatchAlert(mkAlert("exhausted"), fb)).toEqual([
      { channelId: channel.id, ok: false, code: "http_error", status: 503 },
    ]);
    expect(await r.runtime.dispatchAlert(mkAlert("exhausted"), fb)).toEqual([]);
    expect(r.store.getView(channel.id)).toMatchObject({ lastErrorCode: "http_error", lastErrorAt: nowMs });
    noLeak(JSON.stringify(r.store.getChannelState(channel.id)), ["sensitive transport detail"]);
  });

  it.each(["handover", "expiry", "privacy", "target", "credential"] as const)("declines retry after %s changes", async (change) => {
    const f = rtFix();
    const { channel } = await f.store.createChannel(hook);
    const hit = Promise.withResolvers<void>();
    const rel = Promise.withResolvers<void>();
    f.request.mockImplementationOnce(async () => {
      hit.resolve();
      await rel.promise;
      return { ok: false, code: "timeout" };
    });
    const del = f.runtime.dispatchAlert(mkAlert("retry-change"), fb);
    try {
      await hit.promise;
      if (change === "handover") f.ps.barrier = true;
      if (change === "expiry") f.st.now += ttl + 1;
      if (change === "privacy") f.ps.global = "none";
      if (change === "target") await f.store.updateChannel(channel.id, { type: "webhook", url: "https://replacement.example.test/" });
      if (change === "credential") await f.store.rotateWebhookSecret(channel.id);
    } finally {
      rel.resolve();
    }
    expect(await del).toEqual([{ channelId: channel.id, ok: false, code: "timeout" }]);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it.each(["expired", "handover", "disabled"] as const)("rechecks queued work when %s", async (change) => {
    const active = Promise.withResolvers<void>();
    const rel = Promise.withResolvers<OutRes>();
    let n = 0;
    const f = rtFix(undefined, async () => {
      if (++n === 2) active.resolve();
      return rel.promise;
    });
    const { channel } = await f.store.createChannel(ntfy);
    const dels = ["first", "second", "queued"].map((id) => f.runtime.dispatchAlert(mkAlert(id), fb));
    try {
      await active.promise;
      if (change === "expired") f.st.now += ttl + 1;
      if (change === "handover") f.ps.barrier = true;
      if (change === "disabled") await f.store.updateChannel(channel.id, { enabled: false });
    } finally {
      rel.resolve(okOut());
    }
    expect((await Promise.all(dels)).flat().map((x) => x.ok)).toEqual([true, true, false]);
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("bounds concurrency/queue, isolates channels, aborts delete/close/timeout, and isolates preview keys", async () => {
    const rel = Promise.withResolvers<void>();
    const two = Promise.withResolvers<void>();
    const seen: string[] = [];
    let act = 0;
    let peak = 0;
    const q = rtFix(undefined, async (req) => {
      seen.push(JSON.parse(req.body).title);
      peak = Math.max(++act, peak);
      try {
        if (seen.length === 2) two.resolve();
        if (seen.length <= 2) await rel.promise;
        return okOut();
      } finally {
        --act;
      }
    });
    const { channel: qCh } = await q.store.createChannel(bark);
    const qDels = Array.from({ length: 35 }, (_, i) => q.runtime.dispatchAlert(mkAlert("event-" + i, { title: "title-" + i }), fb));
    const tErr = { ok: false, code: "transport_error" };
    try {
      await two.promise;
      expect([await q.runtime.dispatchAlert(mkAlert("event-0"), fb), await qDels[2], await q.runtime.sendTest(qCh.id)])
        .toEqual([[], [{ channelId: qCh.id, ...tErr }], tErr]);
    } finally {
      rel.resolve();
    }
    expect([(await Promise.all(qDels)).flat().filter((x) => x.ok).length, peak]).toEqual([34, 2]);
    expect(seen).toEqual(Array.from({ length: 35 }, (_, i) => "title-" + i).filter((t) => t !== "title-2"));

    const gate = Promise.withResolvers<OutRes>();
    const iso = rtFix(undefined, async (req) => (req.url === hook.url ? gate.promise : okOut()));
    const slow = (await iso.store.createChannel(hook)).channel;
    const fast = (await iso.store.createChannel(ntfy)).channel;
    const pDels = Array.from({ length: 3 }, (_, i) => iso.runtime.dispatchAlert(mkAlert("p-" + i), fb));
    try {
      await vi.waitFor(
        () => expect(iso.request.mock.calls.filter(([r]) => r.url === ntfy.serverOrigin)).toHaveLength(3),
        { interval: 3, timeout: 3000 },
      );
      const sCalls = iso.request.mock.calls.filter(([r]) => r.url === hook.url);
      await iso.store.deleteChannel(slow.id);
      iso.runtime.onChannelDeleted(slow.id);
      expect(sCalls.every(([, s]) => s?.aborted)).toBe(true);
      const outs = (await Promise.all(pDels)).flat();
      expect(outs.filter((x) => x.channelId === fast.id && x.ok)).toHaveLength(3);
      expect(outs.filter((x) => x.channelId === slow.id && !x.ok)).toHaveLength(3);
    } finally {
      gate.resolve(okOut());
    }

    const cl = rtFix(undefined, async () => new Promise<OutRes>(() => {}));
    const { channel: clCh } = await cl.store.createChannel(bark);
    const pend = [cl.runtime.dispatchAlert(mkAlert("closing"), fb), cl.runtime.sendTest(clCh.id), cl.runtime.sendTestPreview(hook)];
    await vi.waitFor(() => expect(cl.request).toHaveBeenCalledTimes(3), { interval: 3 });
    cl.runtime.close();
    expect(await Promise.all(pend)).toEqual([[{ channelId: clCh.id, ...tErr }], tErr, tErr]);
    expect([cl.request.mock.calls.every(([, s]) => s?.aborted), await cl.runtime.dispatchAlert(mkAlert("after"), fb)]).toEqual([true, []]);

    const to = rtFix(undefined, async () => new Promise<OutRes>(() => {}), { timeoutMs: 15, maxResponseBytes: 2048 });
    const { channel: toCh } = await to.store.createChannel({ ...ntfy, enabled: false, categories: [] });
    expect(await to.runtime.sendTest(toCh.id)).toEqual({ ok: false, code: "timeout" });
    expect(to.request.mock.calls[0]![0]).toMatchObject({ timeoutMs: 15, maxResponseBytes: 2048 });
    expect([to.request.mock.calls[0]![1]?.aborted, to.store.getView(toCh.id)?.lastErrorCode]).toEqual([true, "timeout"]);

    const pv = rtFix();
    const { channel: pvCh, signingSecret: savedSec } = await pv.store.createChannel(hook);
    await pv.runtime.dispatchAlert(mkAlert("saved-event"), fb);
    const view = pv.store.getView(pvCh.id);
    const files = [pv.vault.filePath, path.join(pv.stateDir, "push-channels.json"), path.join(pv.stateDir, "cache", "push-runtime-state.json")];
    const snap = files.map((file) => fs.readFileSync(file));
    pv.st.now++;
    pv.onPersist.mockClear();
    pv.request.mockClear();
    const build = vi.spyOn(wh, "buildWebhookRequest");
    const r1 = await pv.runtime.sendTestPreview(hook);
    const r2 = await pv.runtime.sendTestPreview(hook);
    const keys = build.mock.calls.map(([c]) => c.signingSecret);
    expect([r1, r2]).toEqual([{ ok: true, status: 200 }, { ok: true, status: 200 }]);
    expect(keys.every((k) => k.length > 0 && k !== savedSec)).toBe(true);
    expect(keys[0]).not.toBe(keys[1]);
    for (const [i, [req]] of pv.request.mock.calls.entries()) {
      const expSig = sign(keys[i]!, req.headers["x-kulo-delivery"]!, Number(req.headers["x-kulo-timestamp"]), req.body);
      expect(req.headers["x-kulo-signature-256"]).toBe(expSig);
      noLeak(JSON.stringify([r1, r2, req]), keys);
    }
    pv.request.mockResolvedValueOnce({ ok: false, code: "timeout", detail: "fixture-detail" });
    expect(await pv.runtime.sendTestPreview(hook)).toEqual({ ok: false, code: "timeout" });
    expect(pv.store.listViews()).toEqual([view]);
    expect(await pv.vault.refs()).toEqual(["push-channel:" + pvCh.id]);
    expect(files.every((file, i) => fs.readFileSync(file).equals(snap[i]!))).toBe(true);
    expect(pv.onPersist).not.toHaveBeenCalled();
    expect(await pv.runtime.dispatchAlert(mkAlert("saved-event"), fb)).toEqual([]);
    expect(await pv.runtime.dispatchAlert(mkAlert("new-prod"), fb)).toHaveLength(1);
  });
});

type RouteBody = { channel?: PushChannelView; channels?: PushChannelView[]; signingSecret?: string; ok?: boolean; code?: string };
type Access = "owner" | "anonymous" | "mobile" | "insecure";

function httpFix() {
  const f = rtFix();
  const owner = vi.fn<Parameters<typeof handlePushChannelRoutes>[1]["assertOwnerAccess"]>(({ authority }) => {
    if (!authority.hasOwnerHubControl) throw new DeviceConnectionError("Owner required", 403, "device_owner_control_required");
  });
  const secure = vi.fn<Parameters<typeof handlePushChannelRoutes>[1]["canManagePushCredentials"]>(({ authority }) => authority.isDirectLoopback);
  const devId = "fixture-mobile-id";
  const devices = {
    enabled: true, localNodeId: "owner", authenticateClient: (t: string | undefined) => (t === "fixture-mobile" ? devId : undefined),
    isLocalPrincipal: (id: string) => id === "owner", isActivePairedPrincipal: (id: string) => id === devId,
    isMobilePrincipal: (id: string) => id === devId, isSshPrincipal: () => false,
  };
  async function call(suffix: string, method = "GET", body?: unknown, access: Access = "owner", o: { raw?: string; declared?: number } = {}) {
    const parsedUrl = new URL("/api/push/channels" + suffix, "http://fixture.invalid");
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: access === "insecure" ? "192.0.2.10" : "127.0.0.1" });
    const req = new IncomingMessage(socket);
    const res = new ServerResponse(req);
    req.method = method;
    if (access !== "anonymous") req.headers.authorization = "Bearer " + (access === "mobile" ? "fixture-mobile" : "fixture-owner");
    const authority = resolveHubRequestAuthority({
      req, parsedUrl, hubAdminToken: "fixture-owner", requestOrigin: () => parsedUrl.origin, devices,
    });
    const raw = Buffer.from(o.raw ?? (body === undefined ? "" : JSON.stringify(body)));
    if (o.declared !== undefined) req.headers["content-length"] = String(o.declared);
    const mid = Math.max(1, Math.floor(raw.length / 2));
    if (raw.length) req.push(raw.subarray(0, mid));
    if (raw.length > mid) req.push(raw.subarray(mid));
    req.push(null);
    let payload: RouteBody | undefined;
    let status = 0;
    let read = false;
    let source = "handler";
    try {
      const ok = await handlePushChannelRoutes({
        req, res, parsedUrl, pathname: parsedUrl.pathname, authority,
        async readJsonObject(input, limit) {
          read = true;
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const c of input) {
            size += c.length;
            if (size > (limit ?? Infinity)) throw Object.assign(new Error("Size"), { status: 413 });
            chunks.push(c);
          }
          if (!size) return {};
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!j || Array.isArray(j) || typeof j !== "object") throw Object.assign(new Error("Bad"), { status: 400 });
          return j;
        },
        sendJson: (_, code, val) => {
          status = code;
          payload = val as RouteBody;
        },
      }, { runtime: f.runtime, assertOwnerAccess: owner, canManagePushCredentials: secure });
      if (!ok) {
        status = 404;
        source = "unmatched";
      }
    } catch (err) {
      if (!(err instanceof DeviceConnectionError)) throw err;
      status = err.status;
      source = "authority-or-request-error";
      payload = { code: err.code };
    } finally {
      socket.destroy();
    }
    if (source !== "unmatched") expect(res.getHeader("cache-control")).toBe("no-store");
    return { payload, status, source, read, allow: res.getHeader("allow") };
  }
  return { ...f, call, owner, secure };
}

describe("push channel HTTP handler", () => {
  it("serves owner routes, enforces auth/transport/limits/methods, and recovers locked Vault", async () => {
    const f = httpFix();
    expect((await f.call("")).payload).toEqual({ channels: [], canManagePushCredentials: true, vaultAvailable: true });
    expect((await f.call("/test-preview", "POST", { ...hook, authHeader: authHdr })).payload).toEqual({ ok: true, status: 200 });
    const cr = await f.call("", "POST", { ...hook, authHeader: authHdr });
    expect(cr.status).toBe(201);
    const { channel, signingSecret: first } = cr.payload!;
    const id = PushChannelViewSchema.parse(channel).id;
    const saved = await f.call(`/${id}`, "PATCH", { name: "renamed", enabled: false });
    expect(saved.payload?.channel).toMatchObject({ id, name: "renamed", enabled: false, hasSigningSecret: true });
    expect((await f.call(`/${id}/test`, "POST")).payload).toEqual({ ok: true, status: 200 });
    const rot = await f.call(`/${id}/rotate-secret`, "POST");
    expect(Boolean(rot.payload?.signingSecret) && rot.payload?.signingSecret !== first).toBe(true);
    const list = await f.call("");
    expect(list.payload?.channels?.map((v) => PushChannelViewSchema.parse(v))).toHaveLength(1);
    noLeak(JSON.stringify([list.payload, saved.payload, rot.payload?.channel, channel]), [
      hook.url, "private-path", "fixture-query", authHdr, first!, rot.payload!.signingSecret!,
    ]);

    const err = (status: number, code: string, read?: boolean) => ({ status, ...(read !== undefined && { read }), payload: { code } });
    expect(await f.call("", "GET", undefined, "anonymous")).toMatchObject(err(401, "unauthorized", false));
    expect(await f.call("", "GET", undefined, "mobile")).toMatchObject(err(403, "device_owner_control_required", false));
    expect(await f.call("", "GET", undefined, "insecure")).toMatchObject({
      status: 200, payload: { canManagePushCredentials: false, channels: [expect.objectContaining({ id })] },
    });
    const writes = [
      ["", "POST", bark], ["/test-preview", "POST", ntfy], [`/${id}`, "PATCH", { type: "webhook", authHeader: authHdr }],
      [`/${id}`, "DELETE"], [`/${id}/test`, "POST"], [`/${id}/rotate-secret`, "POST"],
    ] as const;
    for (const [s, m, b] of writes) {
      expect(await f.call(s, m, b, "insecure")).toMatchObject(err(403, "apns_secure_transport_required", false));
      expect(await f.call(s, m, b, "mobile")).toMatchObject(err(403, "device_owner_control_required", false));
    }
    const delSpy = vi.spyOn(f.runtime, "onChannelDeleted");
    expect((await f.call(`/${id}`, "DELETE")).payload).toEqual({ ok: true });
    expect([delSpy.mock.calls, f.store.listViews(), await f.fields(id)]).toEqual([[[id]], [], undefined]);
    const miss = [
      [`/${id}/test`, "POST"], [`/${id}/rotate-secret`, "POST"], [`/${id}`, "PATCH", { enabled: true }], [`/${id}`, "DELETE"],
    ] as const;
    for (const [s, m, b] of miss) expect(await f.call(s, m, b)).toMatchObject({ source: "handler", ...err(404, "push_channel_not_found") });

    const badM = [
      ["", "PATCH", "GET, POST"], ["/id", "PUT", "PATCH, DELETE"], ["/id/test", "GET", "POST"],
      ["/id/rotate-secret", "DELETE", "POST"], ["/test-preview", "PATCH", "POST"],
    ] as const;
    for (const [s, m, allow] of badM) {
      expect(await f.call(s, m)).toMatchObject({ allow, ...err(405, "method_not_allowed") });
    }
    for (const s of ["-lookalike", "/id/unknown", "/id/test/another"]) {
      expect(await f.call(s)).toMatchObject({ status: 404, source: "unmatched" });
    }
    for (const badId of ["", "%2F", "%00", "%", "a".repeat(129)]) {
      expect(await f.call("/" + badId, "PATCH", { enabled: false })).toMatchObject(err(400, "invalid_push_channel_id"));
    }
    const badB = [
      ["", "POST", { ...hook, signingSecret: sigSec }], ["/test-preview", "POST", { ...ntfy, topic: "../bad" }],
      ["/id", "PATCH", {}], ["/id/test", "POST", { authHeader: authHdr }],
      ["/id/rotate-secret", "POST", { signingSecret: sigSec }],
    ] as const;
    for (const [s, m, b] of badB) {
      expect(await f.call(s, m, b)).toMatchObject(err(400, "invalid_push_channel"));
    }
    for (const raw of ["{", "[]", "42"]) {
      expect(await f.call("", "POST", undefined, "owner", { raw })).toMatchObject(err(400, "invalid_push_channel"));
    }
    expect(await f.call("", "POST", bark, "owner", { declared: 16_385 }))
      .toMatchObject(err(413, "push_channel_request_too_large", false));
    expect(await f.call("/test-preview", "POST", { ...bark, name: "测".repeat(5500) }))
      .toMatchObject(err(413, "push_channel_request_too_large", true));

    const lk = httpFix();
    expect(await lk.call("", "GET", undefined, "anonymous")).toMatchObject({ status: 401, read: false });
    expect(lk.owner).not.toHaveBeenCalled();
    const c2 = await lk.store.createChannel({ ...hook, authHeader: authHdr });
    const id2 = c2.channel.id;
    lk.lock();
    await lk.store.reloadFromDisk();
    const rLk = await lk.call("");
    expect(rLk).toMatchObject({
      status: 200,
      payload: { vaultAvailable: false, channels: [expect.objectContaining({ id: id2, ready: false })] },
    });
    const rotLk = await lk.call(`/${id2}/rotate-secret`, "POST");
    expect(rotLk).toMatchObject({ source: "handler", status: 503, payload: { code: "connection_vault_locked" } });
    const tLk = await lk.call(`/${id2}/test`, "POST");
    expect(tLk.payload).toEqual({ ok: false, code: "vault_unavailable" });
    lk.st.locked = false;
    const unLk = await lk.call("");
    expect(unLk).toMatchObject({
      status: 200,
      payload: { vaultAvailable: true, channels: [expect.objectContaining({ id: id2, ready: true })] },
    });
    expect((await lk.call(`/${id2}/test`, "POST")).payload).toEqual({ ok: true, status: 200 });
    noLeak(JSON.stringify([rLk, rotLk, tLk, unLk]), [c2.signingSecret!, hook.url, "private-path", "fixture-query", authHdr]);
  });
});
