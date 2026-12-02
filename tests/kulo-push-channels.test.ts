import { createDecipheriv, createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import os from "node:os";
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
import { buildWebhookBody, buildWebhookRequest, signWebhookPayload, verifyWebhookSignature } from "../packages/hub/src/push-channel-adapters/webhook.js";
import * as webhookAdapter from "../packages/hub/src/push-channel-adapters/webhook.js";
import { PushChannelsRuntime, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { PushChannelsStore } from "../packages/hub/src/push-channels-store.js";

const nowMs = 1_700_000_000_000;
const ttl = 5 * 60 * 1000;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const policy = { name: "Fixture", enabled: true, categories: null, triggerMode: "fallback_when_no_apns", contentPreview: null } as const;
const bark = { type: "bark", serverOrigin: "https://bark.example.test", deviceKey: "fixture-bark-device" } as const;
const ntfy = { type: "ntfy", serverOrigin: "https://ntfy.example.test", topic: "fixture-subscriber" } as const;
const webhook = { type: "webhook", url: "https://hooks.example.test/private-path?token=fixture-query" } as const;
const encryptKey = "测".repeat(10) + "XY"; // Exactly 32 UTF-8 bytes.
const signingSecret = "synthetic-webhook-secret";
const authHeader = "Bearer fixture-header";
const bearer = { type: "bearer", token: "fixture-bearer-token" } as const;
const basic = { type: "basic", username: "fixture-user", password: "fixture-password" } as const;
const barkConfig: BarkPushChannelConfig = { ...policy, ...bark };
const ntfyConfig: NtfyPushChannelConfig = { ...policy, ...ntfy };
const hookConfig: WebhookPushChannelConfig = { ...policy, ...webhook, signingSecret };
const genericBody = "You have a new notification.";
const message = { title: "处理完成 ✅", body: "报告已准备好 🧪", subtitle: "测试副标题" };
const destination: ApnsPushDestination = { kind: "topic", hubId: "fixture-hub-id", topicId: "fixture-topic-id" };
const fallback = { triggerModes: ["fallback_when_no_apns"] as const };
const both = { triggerModes: ["fallback_when_no_apns", "always_offline"] as const };
type Alert = Parameters<PushChannelsRuntime["dispatchAlert"]>[0];
type OutboundResult = Awaited<ReturnType<PushChannelOutboundRequester>>;
const accepted = (status = 200, bodyText = '{"code":200}'): OutboundResult => ({ ok: true, status, bodyText });
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); vi.useRealTimers(); }
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-push-channels-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function storeFixture(stateDir = tempDir()) {
  const state = { now: nowMs, locked: false };
  const check = () => { if (state.locked) throw new ConnectionVaultError("connection_vault_locked"); };
  const openVault = () => new LocalConnectionVault({ stateDir, keyStore: {
    async getOrCreateKey(namespace) { check(); return createHash("sha256").update(stateDir).update(namespace).digest(); },
    async checkAvailability() { check(); },
  } });
  const vault = openVault();
  const rememberSecrets = vi.fn<(_: readonly string[]) => void>();
  const onPersist = vi.fn<(_: { vaultChanged: boolean }) => void>();
  const options = { stateDir, now: () => state.now, connectionManager: { localVault: vault, rememberSecrets }, onPersist };
  const store = new PushChannelsStore(options);
  const fields = (id: string) => options.connectionManager.localVault.get("push-channel:" + id);
  const lock = () => { state.locked = true; options.connectionManager.localVault = openVault(); };
  return { stateDir, state, options, store, vault, fields, lock, rememberSecrets, onPersist };
}

function runtimeFixture(store = storeFixture(), requester: PushChannelOutboundRequester = async () => accepted(),
  limits: { timeoutMs?: number; maxResponseBytes?: number; retryDelayMs?: number } = {}) {
  const state = { global: "full" as ApnsContentPreviewMode, hubName: "Fixture Hub", barrier: false };
  const request = vi.fn(requester);
  const runtime = new PushChannelsRuntime({
    store: store.store, requester: request, now: () => store.state.now, retryDelayMs: 1, ...limits,
    privacy: {
      isTopicPrivate: (id) => id === "private-topic",
      isTicketPrivate: (id) => id === "private-ticket",
      mentionsHealth: (...values) => values.some(v => v?.includes("600 大卡")),
    },
    getGlobalContentPreview: () => state.global, getHubName: () => state.hubName,
    redact: (s) => s.replaceAll("fixture-credential", "[redacted]"),
    isHandoverBarrierActive: () => state.barrier,
  });
  cleanups.push(() => runtime.close());
  return { ...store, policyState: state, runtime, request };
}

function alert(eventId: string, patch: Partial<Alert> = {}): Alert {
  return { eventId, createdAt: nowMs, category: "reply_completed", title: message.title, subtitle: message.subtitle,
    summary: message.body, destination, locale: "en", ...patch };
}

function noValues(text: string, values: string[]) {
  for (const value of values) expect(text.includes(value)).toBe(false);
}

function signature(secret: string, id: string, ts: number, rawBody: string) {
  return "sha256=" + createHmac("sha256", secret).update("v1:" + id + "." + ts + ".", "utf8").update(rawBody, "utf8").digest("hex");
}

describe("Bark and ntfy wire formats", () => {
  it.each([[false, "active"], [true, "timeSensitive"]] as const)("puts Bark urgency %s, sound and UTF-8 text in the JSON body", (urgent, level) => {
    const req = buildBarkRequest(barkConfig, { ...message, urgent, contentPreview: "full" });
    expect(req).toMatchObject({ method: "POST", url: bark.serverOrigin + "/push" });
    expect(req.headers["content-type"]).toMatch(/application\/json.*utf-8/i);
    expect(JSON.parse(req.body)).toEqual({ device_key: bark.deviceKey, ...message, group: "Kulo", sound: "default", level });
  });

  it("encrypts only the inner JSON using AES-256-CBC, with a fresh 16-character IV per publication", () => {
    const config = { ...barkConfig, barkEncryptKey: encryptKey };
    const payload = { ...message, urgent: true, contentPreview: "full" as const };
    const fixedIv = "0123456789AbCdEf";
    const fixed = buildBarkRequest(config, payload, { iv: fixedIv });
    expect(buildBarkRequest(config, payload, { iv: fixedIv }).body).toBe(fixed.body);
    for (const key of ["x".repeat(31), "x".repeat(33), "测".repeat(32)]) {
      expect(() => buildBarkRequest({ ...config, barkEncryptKey: key }, payload)).toThrow();
    }
    expect(() => buildBarkRequest(config, payload, { iv: "短".repeat(16) })).toThrow();
    const ivs = new Set<string>();
    for (const req of [fixed, ...Array.from({ length: 12 }, () => buildBarkRequest(config, payload))]) {
      const { device_key, ciphertext, iv } = JSON.parse(req.body);
      expect(JSON.parse(req.body)).toEqual({ device_key: bark.deviceKey, ciphertext, iv });
      expect(iv).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(ivs.has(iv)).toBe(false);
      ivs.add(iv);
      noValues(req.body, [...Object.values(message), encryptKey, '"title"', '"subtitle"', '"group"']);
      const cipher = createDecipheriv("aes-256-cbc", Buffer.from(encryptKey), Buffer.from(iv, "ascii"));
      const inner = JSON.parse(Buffer.concat([cipher.update(Buffer.from(ciphertext, "base64")), cipher.final()]).toString("utf8"));
      expect(inner).toEqual({ ...message, level: "timeSensitive", group: "Kulo", sound: "default" });
      expect(decryptBarkCiphertext(ciphertext, iv, encryptKey)).toEqual(inner);
    }
  });

  it("treats an HTTP 200 with Bark code 400 as a provider error and suppresses the provider's message", () => {
    expect(interpretBarkResponse({ ok: true, status: 200, bodyText: '{"code":400,"message":"private-provider-detail"}' }))
      .toEqual({ ok: false, code: "provider_error", status: 200 });
    expect(interpretBarkResponse({ ok: true, status: 201, bodyText: '{"code":200}' })).toEqual({ ok: true, status: 201 });
  });

  it.each([
    [undefined, undefined, false], [bearer, "Bearer " + bearer.token, true],
    [basic, "Basic " + Buffer.from(basic.username + ":" + basic.password).toString("base64"), false],
  ] as const)("publishes ntfy JSON at the origin with optional authentication", (auth, expectedHeader, urgent) => {
    const req = buildNtfyRequest({ ...ntfyConfig, auth }, { ...message, urgent, contentPreview: "full" });
    expect(req.method).toBe("POST");
    expect(new URL(req.url).href).toBe(ntfy.serverOrigin + "/");
    const headers = req.headers;
    expect(headers.authorization).toBe(expectedHeader);
    expect(headers["content-type"]).toMatch(/application\/json.*utf-8/i);
    for (const [name, value] of Object.entries(headers)) expect(name + value).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(req.body)).toEqual({ topic: ntfy.topic, title: message.title,
      message: message.subtitle + "\n" + message.body, priority: urgent ? 4 : 3, tags: urgent ? ["warning"] : ["bell"] });
  });
});

describe("Webhook v1", () => {
  it.each(["none", "title", "full"] as const)("builds the %s schema with a fresh uncorrelated event ID", contentPreview => {
    const fields = { category: "reply_completed", timestamp: nowMs, ...message, hubName: "Fixture Hub", destination, genericBody, contentPreview } as const;
    const raw = buildWebhookBody(fields);
    const body = WebhookPushPayloadV1Schema.parse(JSON.parse(raw));
    expect(body.eventId).toMatch(uuidV4);
    expect(JSON.parse(buildWebhookBody(fields)).eventId).not.toBe(body.eventId);
    expect(body).toEqual({
      version: 1, event: fields.category, eventId: body.eventId, timestamp: nowMs, contentPreview,
      ...(contentPreview === "none" ? { title: "Kulo", body: genericBody } : {
        title: message.title, hubName: fields.hubName, destination,
        ...(contentPreview === "full" ? { subtitle: message.subtitle, body: message.body } : { body: genericBody }),
      }),
    });
  });

  it("signs exact UTF-8 bytes, delivery ID and integer timestamp and enforces the receiver's replay window", () => {
    const rawBody = '{"text":"测试🧪\\n","v":1}';
    const deliveryId = randomUUID();
    const timestampSeconds = nowMs / 1000;
    const sig = signature(signingSecret, deliveryId, timestampSeconds, rawBody);
    const fields = { category: "attention_required" as const, deliveryId, rawBody, timestampSeconds };
    for (const authorization of [undefined, authHeader]) {
      const req = buildWebhookRequest({ ...hookConfig, authHeader: authorization }, fields);
      const headers = req.headers;
      expect(req).toMatchObject({ url: webhook.url, method: "POST", body: rawBody });
      expect(headers).toMatchObject({ "x-kulo-event": fields.category, "x-kulo-delivery": deliveryId,
        "x-kulo-timestamp": String(timestampSeconds), "x-kulo-signature-256": sig });
      expect(headers.authorization).toBe(authorization);
    }
    expect(signWebhookPayload(signingSecret, deliveryId, timestampSeconds, rawBody)).toBe(sig);
    const envelope = { signingSecret, deliveryId, timestampSeconds, rawBody, signatureHeader: sig, nowSeconds: timestampSeconds, maxSkewSeconds: 300 };
    expect(verifyWebhookSignature(envelope)).toBe(true);
    for (const change of [{ rawBody: rawBody + "\n" }, { deliveryId: randomUUID() }, { timestampSeconds: timestampSeconds + 1 },
      { nowSeconds: timestampSeconds + 301 }, { nowSeconds: timestampSeconds - 301 }, { signatureHeader: "sha256=ff" }]) {
      expect(verifyWebhookSignature({ ...envelope, ...change })).toBe(false);
    }
    expect(verifyWebhookSignature({ ...envelope, nowSeconds: timestampSeconds + 300 })).toBe(true);
  });
});

describe("channel metadata, Vault and local delivery state", () => {
  it("keeps public service origins and bare ntfy topics out of the secret redactor", async () => {
    const f = storeFixture();
    await f.store.createChannel({ ...bark, serverOrigin: "https://api.day.app" });
    await f.store.createChannel({ ...ntfy, serverOrigin: "https://ntfy.sh" });
    const hookOrigin = "https://public-hooks.example.test";
    const hook = await f.store.createChannel({ type: "webhook", url: hookOrigin });
    expect(await f.fields(hook.channel.id)).toEqual({ endpointUrlSecret: hookOrigin, signingSecret: hook.signingSecret });
    expect(new Set(f.rememberSecrets.mock.calls.flatMap(([values]) => values))).toEqual(new Set([bark.deviceKey, hook.signingSecret]));
  });

  it("persists only public metadata and registers the exact secret values for redaction", async () => {
    const f = storeFixture();
    await f.store.ready;
    const b = (await f.store.createChannel({ ...bark, barkEncryptKey: encryptKey })).channel;
    const n = (await f.store.createChannel({ ...ntfy, auth: bearer })).channel;
    const basicTopic = ntfy.topic + "-basic";
    const nBasic = (await f.store.createChannel({ ...ntfy, topic: basicTopic, auth: basic })).channel;
    const w = await f.store.createChannel({ ...webhook, authHeader });
    expect(w.signingSecret).toBeTruthy();
    expect(await f.fields(b.id)).toEqual({ endpointUrlSecret: bark.serverOrigin + "/" + bark.deviceKey,
      deviceKeySecret: bark.deviceKey, barkEncryptKeySecret: encryptKey });
    expect(await f.fields(n.id)).toEqual({ endpointUrlSecret: ntfy.serverOrigin + "/" + ntfy.topic, tokenSecret: bearer.token });
    expect(await f.fields(nBasic.id)).toEqual({ endpointUrlSecret: ntfy.serverOrigin + "/" + basicTopic,
      basicUser: basic.username, basicPasswordSecret: basic.password });
    expect(await f.fields(w.channel.id)).toEqual({ endpointUrlSecret: webhook.url, signingSecret: w.signingSecret, authHeaderSecret: authHeader });
    expect((await f.vault.refs()).sort()).toEqual([b.id, n.id, nBasic.id, w.channel.id].map(id => "push-channel:" + id).sort());
    const userPass = basic.username + ":" + basic.password;
    const secrets = [bark.deviceKey, encryptKey, bearer.token, basic.password, userPass,
      "Basic " + Buffer.from(userPass).toString("base64"), w.signingSecret!, authHeader, webhook.url];
    const remembered = new Set(f.rememberSecrets.mock.calls.flatMap(([values]) => values));
    expect(remembered).toEqual(new Set(secrets));
    expect(f.onPersist.mock.calls).toEqual(Array.from({ length: 4 }, () => [{ vaultChanged: true }]));
    await f.store.updateChannel(n.id, { name: "Updated title", enabled: false });
    expect(f.onPersist).toHaveBeenLastCalledWith({ vaultChanged: false });
    f.onPersist.mockClear();
    await f.store.updateChannelState(n.id, { lastErrorCode: "timeout", lastErrorAt: nowMs, lastSuccessAt: nowMs - 1 });
    expect(f.onPersist).not.toHaveBeenCalled();
    const metadata = path.join(f.stateDir, "push-channels.json"), cache = path.join(f.stateDir, "cache", "push-runtime-state.json");
    const views = f.store.listViews().map(channel => PushChannelViewSchema.parse(channel));
    expect(views).toHaveLength(4);
    expect(views.map(channel => channel.endpointSummary).sort()).toEqual(
      [bark.serverOrigin, ntfy.serverOrigin, ntfy.serverOrigin, new URL(webhook.url).origin].sort());
    for (const file of [metadata, cache, f.vault.filePath]) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      noValues(fs.readFileSync(file, "utf8"), [...secrets, "private-path", "fixture-query", basic.username, ntfy.topic]);
    }
    expect(JSON.parse(fs.readFileSync(metadata, "utf8")).version).toBe(1);
    expect(fs.readFileSync(metadata, "utf8")).not.toMatch(/last(Success|Error)/);
    noValues(JSON.stringify(views), [...secrets, "private-path", "fixture-query", ntfy.topic]);
    const cold = new PushChannelsStore(f.options);
    await cold.ready;
    expect(cold.getChannelState(n.id)).toMatchObject({ lastErrorCode: "timeout", lastErrorAt: nowMs, lastSuccessAt: nowMs - 1 });
    await f.store.reloadFromDisk();
    expect(f.store.getView(n.id)).toMatchObject({ name: "Updated title", enabled: false, authType: "bearer", lastErrorCode: "timeout" });
    await f.store.deleteChannel(n.id);
    expect(f.store.getView(n.id)).toBeUndefined();
    expect(await f.fields(n.id)).toBeUndefined();
    expect(fs.readFileSync(cache, "utf8")).not.toContain(n.id);
    expect(f.onPersist).toHaveBeenLastCalledWith({ vaultChanged: true });
    fs.writeFileSync(cache, JSON.stringify({ version: 1, channels: { [n.id]: { lastErrorAt: nowMs } } }));
    await cold.reloadFromDisk();
    expect(JSON.parse(fs.readFileSync(cache, "utf8"))).toEqual({ version: 1, channels: {} });
    expect(cold.getView(n.id)).toBeUndefined();
    expect(cold.getChannelState(n.id)).not.toHaveProperty("lastSuccessAt");
  });

  it("rejects metadata containing a credential field on cold start", async () => {
    const f = storeFixture();
    await f.store.createChannel(bark);
    const file = path.join(f.stateDir, "push-channels.json"), doc = JSON.parse(fs.readFileSync(file, "utf8"));
    doc.channels[0].deviceKeySecret = "unexpected-fixture-field";
    fs.writeFileSync(file, JSON.stringify(doc));
    await expect(new PushChannelsStore(f.options).ready).rejects.toMatchObject({ status: 500, code: "push_channels_state_invalid" });
  });

  it("invalidates Bark keys when the origin/device changes and supports explicit replacements and removal", async () => {
    const f = storeFixture();
    const id = (await f.store.createChannel({ ...bark, barkEncryptKey: encryptKey })).channel.id;
    await f.store.updateChannel(id, { type: "bark", deviceKey: "new-device" });
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: bark.serverOrigin + "/new-device", deviceKeySecret: "new-device" });
    await f.store.updateChannel(id, { type: "bark", barkEncryptKey: encryptKey });
    const secondOrigin = "https://second.example.test";
    await f.store.updateChannel(id, { type: "bark", serverOrigin: secondOrigin });
    expect(f.store.getView(id)).toMatchObject({ endpointSummary: secondOrigin, ready: false, hasDeviceKey: false, hasBarkEncryptKey: false });
    expect(await f.fields(id) ?? {}).toEqual({});
    expect(f.store.getResolvedChannel(id)).toMatchObject({ unavailableCode: "invalid_target" });
    const r = runtimeFixture(f);
    expect(await r.runtime.sendTest(id)).toEqual({ ok: false, code: "invalid_target" });
    expect(r.request).not.toHaveBeenCalled();
    await f.store.updateChannel(id, { type: "bark", serverOrigin: bark.serverOrigin, deviceKey: "new-device", barkEncryptKey: encryptKey });
    expect(f.store.getResolvedChannel(id)?.config).toMatchObject({ deviceKey: "new-device", barkEncryptKey: encryptKey });
    await f.store.updateChannel(id, { type: "bark", serverOrigin: secondOrigin, deviceKey: "replacement-device" });
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: secondOrigin + "/replacement-device", deviceKeySecret: "replacement-device" });
    await f.store.updateChannel(id, { type: "bark", barkEncryptKey: encryptKey });
    await f.store.updateChannel(id, { type: "bark", barkEncryptKey: null });
    expect(await f.fields(id)).not.toHaveProperty("barkEncryptKeySecret");
    expect(f.store.getView(id)).toMatchObject({ hasBarkEncryptKey: false, ready: true });
  });

  it("unbinds ntfy auth from changed origins and topics, while accepting replacement auth at the new target", async () => {
    const f = storeFixture();
    const { channel: { id } } = await f.store.createChannel({ ...ntfy, auth: bearer });
    const secondOrigin = "https://second.example.test";
    await f.store.updateChannel(id, { type: "ntfy", serverOrigin: secondOrigin });
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: secondOrigin + "/" + ntfy.topic });
    await f.store.updateChannel(id, { type: "ntfy", auth: bearer });
    await f.store.updateChannel(id, { type: "ntfy", topic: "changed-topic" });
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: secondOrigin + "/changed-topic" });
    await f.store.updateChannel(id, { type: "ntfy", serverOrigin: ntfy.serverOrigin, topic: ntfy.topic, auth: basic });
    expect(f.store.getResolvedChannel(id)?.config).toMatchObject({ ...ntfy, auth: basic });
    await f.store.updateChannel(id, { type: "ntfy", auth: null });
    expect(f.store.getView(id)).toMatchObject({ authType: "none", ready: true });
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: ntfy.serverOrigin + "/" + ntfy.topic });
  });

  it("clears old Webhook authorization on any URL change and returns rotated signing material only once", async () => {
    const f = storeFixture();
    const { channel: { id }, signingSecret: old } = await f.store.createChannel({ ...webhook, authHeader });
    expect(old).toBeTruthy();
    const newUrl = webhook.url.replace("private-path", "next-path");
    await f.store.updateChannel(id, { type: "webhook", url: newUrl });
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: newUrl, signingSecret: old });
    await f.store.updateChannel(id, { type: "webhook", url: webhook.url, authHeader: "Bearer new-header" });
    expect(f.store.getResolvedChannel(id)?.config).toMatchObject({ url: webhook.url, authHeader: "Bearer new-header", signingSecret: old });
    await f.store.updateChannel(id, { type: "webhook", authHeader: null });
    const rotated = await f.store.rotateWebhookSecret(id);
    expect(rotated.signingSecret).toBeTruthy();
    expect(rotated.signingSecret).not.toBe(old);
    expect(await f.fields(id)).toEqual({ endpointUrlSecret: webhook.url, signingSecret: rotated.signingSecret });
    const envelope = { deliveryId: randomUUID(), timestampSeconds: nowMs / 1000, rawBody: '{"test":"💡"}' };
    expect(verifyWebhookSignature({ ...envelope, signingSecret: rotated.signingSecret,
      signatureHeader: signature(old!, envelope.deliveryId, envelope.timestampSeconds, envelope.rawBody) })).toBe(false);
    noValues(JSON.stringify([rotated.channel, f.store.getView(id), f.store.listViews()]), [old!, rotated.signingSecret, webhook.url]);
  });

  it("repairs a missing Webhook signing key through rotation only when the original target is verifiable", async () => {
    const f = runtimeFixture();
    const { channel } = await f.store.createChannel({ ...webhook, authHeader });
    const ref = "push-channel:" + channel.id;
    await f.vault.set(ref, { endpointUrlSecret: "https://different.example.test/", authHeaderSecret: authHeader });
    await f.store.reloadFromDisk();
    expect(await f.runtime.sendTest(channel.id)).toEqual({ ok: false, code: "invalid_target" });
    await expect(f.store.rotateWebhookSecret(channel.id)).rejects.toMatchObject({ status: 400 });
    expect(f.request).not.toHaveBeenCalled();
    await f.vault.set(ref, { endpointUrlSecret: webhook.url, authHeaderSecret: authHeader });
    await f.store.reloadFromDisk();
    expect(f.store.getView(channel.id)?.ready).toBe(false);
    const repaired = await f.store.rotateWebhookSecret(channel.id);
    expect(repaired.channel).toMatchObject({ id: channel.id, hasSigningSecret: true, ready: true });
    expect(await f.fields(channel.id)).toEqual({ endpointUrlSecret: webhook.url, authHeaderSecret: authHeader, signingSecret: repaired.signingSecret });
  });

  it("loads public metadata through a lock, commits policy-only changes, and restores delivery after unlock", async () => {
    const f = storeFixture();
    const original = await f.store.createChannel({ ...webhook, authHeader });
    const id = original.channel.id;
    f.lock();
    await f.store.reloadFromDisk();
    const cold = new PushChannelsStore(f.options);
    await cold.ready;
    for (const store of [f.store, cold]) {
      expect(store.listViews()).toEqual([expect.objectContaining({ id, ready: false, hasSigningSecret: true, hasAuthHeader: true })]);
      expect(store.getResolvedChannel(id)).toMatchObject({ unavailableCode: "vault_unavailable" });
      expect(store.getResolvedChannel(id)?.config).toBeUndefined();
    }
    const r = runtimeFixture({ ...f, store: cold });
    expect(await r.runtime.sendTest(id)).toEqual({ ok: false, code: "vault_unavailable" });
    expect(r.request).not.toHaveBeenCalled();
    f.onPersist.mockClear();
    await cold.updateChannel(id, { enabled: false, categories: ["run_failed"], triggerMode: "always_offline" });
    expect(f.onPersist.mock.calls).toEqual([[{ vaultChanged: false }]]);
    for (const op of [() => cold.updateChannel(id, { type: "webhook", authHeader: null }),
      () => cold.createChannel(bark), () => cold.rotateWebhookSecret(id), () => cold.deleteChannel(id)]) {
      await expect(op()).rejects.toMatchObject({ status: 503, code: "connection_vault_locked" });
    }
    expect(f.onPersist).toHaveBeenCalledTimes(1);
    f.state.locked = false;
    await cold.reloadFromDisk();
    expect(cold.getView(id)).toMatchObject({ ready: true, enabled: false, categories: ["run_failed"], triggerMode: "always_offline" });
    expect(cold.getResolvedChannel(id)?.config).toMatchObject({ url: webhook.url, authHeader, signingSecret: original.signingSecret });
    expect(await r.runtime.sendTest(id)).toEqual({ ok: true, status: 200 });
    const missingVault = new PushChannelsStore({ ...f.options, connectionManager: { localVault: undefined, rememberSecrets: vi.fn() } });
    await missingVault.ready;
    await expect(missingVault.rotateWebhookSecret(id)).rejects.toMatchObject({ status: 503, code: "connection_vault_unavailable" });
  });

  it("rolls the Vault and public view back together when committing metadata fails on disk", async () => {
    const f = storeFixture();
    const { channel } = await f.store.createChannel({ ...webhook, authHeader });
    const before = await f.fields(channel.id);
    f.store.updateChannelState(channel.id, { lastErrorAt: nowMs, lastErrorCode: "timeout" });
    const previousView = f.store.getView(channel.id);
    const cache = path.join(f.stateDir, "cache", "push-runtime-state.json");
    const previousCache = fs.readFileSync(cache);
    const metadata = path.join(f.stateDir, "push-channels.json"), backup = metadata + ".saved";
    fs.renameSync(metadata, backup);
    fs.mkdirSync(metadata);
    f.onPersist.mockClear();
    for (const operation of [() => f.store.createChannel(ntfy), () => f.store.updateChannel(channel.id, { type: "webhook", url: webhook.url + "-next" }),
      () => f.store.rotateWebhookSecret(channel.id), () => f.store.deleteChannel(channel.id)]) {
      await expect(operation()).rejects.toThrow();
      expect(await f.vault.refs()).toEqual(["push-channel:" + channel.id]);
      expect(await f.fields(channel.id)).toEqual(before);
      expect(f.store.listViews()).toEqual([previousView]);
      expect(fs.readFileSync(cache).equals(previousCache)).toBe(true);
      expect(f.onPersist).not.toHaveBeenCalled();
    }
    fs.rmdirSync(metadata);
    fs.renameSync(backup, metadata);
    await f.store.updateChannel(channel.id, { type: "webhook", authHeader: "Bearer recovered" });
    expect(await f.fields(channel.id)).toMatchObject({ authHeaderSecret: "Bearer recovered" });
  });

  it("serializes concurrent changes at the 32-channel limit and releases the slot on deletion", async () => {
    const f = storeFixture();
    const results = await Promise.allSettled(Array.from({ length: 33 }, (_, i) => f.store.createChannel({ ...ntfy, topic: "t" + i })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(32);
    expect(results.filter(r => r.status === "rejected")).toEqual([{ status: "rejected",
      reason: expect.objectContaining({ status: 400, code: "push_channels_limit_reached" }) }]);
    const [first, second] = f.store.listViews();
    expect(await f.vault.refs()).toHaveLength(32);
    await Promise.all([f.store.updateChannel(first!.id, { name: "Merged edit" }), f.store.updateChannel(first!.id, { enabled: false }),
      f.store.deleteChannel(second!.id), f.store.createChannel(bark)]);
    await f.store.reloadFromDisk();
    expect(f.store.getView(first!.id)).toMatchObject({ name: "Merged edit", enabled: false });
    expect(f.store.getView(second!.id)).toBeUndefined();
    expect(f.store.listViews()).toHaveLength(32);
    expect((await f.vault.refs()).sort()).toEqual(f.store.listViews().map(c => "push-channel:" + c.id).sort());
  });
});

describe("privacy projection and dispatch policy", () => {
  it("sends the minimum localized payload on every channel for every source of private context", async () => {
    const f = runtimeFixture();
    for (const config of [bark, ntfy, webhook]) await f.store.createChannel(config);
    const privateCases: Array<Partial<Alert>> = [
      { destination: { kind: "topic", hubId: "private-hub", topicId: "private-topic" } },
      { destination: { kind: "task", hubId: "private-hub", ticketId: "private-ticket" } },
      { title: "600 大卡" }, { subtitle: "600 大卡" }, { summary: "600 大卡" },
      { privateContext: true, locale: "zh" }, {},
    ];
    const wireIds = new Set<string>();
    for (const [i, patch] of privateCases.entries()) {
      f.policyState.global = i === privateCases.length - 1 ? "none" : "full";
      const event = alert("business-event-" + i, { dedupeKey: "business-key-" + i, ...patch });
      f.request.mockClear();
      const outcomes = await f.runtime.dispatchAlert(event, fallback);
      expect(outcomes.filter(r => r.ok)).toHaveLength(3);
      expect(f.request).toHaveBeenCalledTimes(3);
      const body = event.locale === "en" ? genericBody : "你有一条新通知。";
      for (const [req] of f.request.mock.calls) {
        noValues(JSON.stringify(req), [event.eventId, event.dedupeKey!, message.title, message.subtitle, message.body,
          "600 大卡", "private-topic", "private-ticket", "private-hub", destination.hubId, "fixture-topic-id", f.policyState.hubName]);
        const data = JSON.parse(req.body);
        expect(data).not.toHaveProperty("subtitle");
        expect(data).not.toHaveProperty("destination");
        expect(data).not.toHaveProperty("hubName");
        if (req.url === webhook.url) {
          expect(WebhookPushPayloadV1Schema.parse(data)).toEqual({ version: 1, event: event.category, timestamp: nowMs,
            contentPreview: "none", eventId: expect.stringMatching(uuidV4), title: "Kulo", body });
          expect(wireIds.has(data.eventId)).toBe(false);
          wireIds.add(data.eventId);
        } else if (req.url.startsWith(bark.serverOrigin)) {
          expect(data).toMatchObject({ title: "Kulo", body, group: "Kulo" });
        } else {
          expect(data).toMatchObject({ topic: ntfy.topic, title: "Kulo", message: body, tags: [] });
        }
      }
    }
  });

  it("redacts every public text field, omits a health-related hub name and clamps public ntfy by default", async () => {
    const f = runtimeFixture();
    for (const config of [bark, webhook, { ...ntfy, serverOrigin: "https://ntfy.sh" }]) await f.store.createChannel(config);
    f.policyState.hubName = "Hub 600 大卡";
    await f.runtime.dispatchAlert(alert("normal", {
      title: "title fixture-credential", subtitle: "subtitle fixture-credential", summary: "body fixture-credential",
    }), fallback);
    expect(f.request).toHaveBeenCalledTimes(3);
    for (const [req] of f.request.mock.calls) {
      noValues(req.body, ["fixture-credential", "600 大卡"]);
      const data = JSON.parse(req.body);
      expect(data.title).toBe("title [redacted]");
      if (new URL(req.url).hostname === "ntfy.sh") {
        expect(data.message).toBe(genericBody);
        noValues(req.body, ["subtitle", "body [redacted]"]);
      } else {
        expect(data).toMatchObject({ subtitle: "subtitle [redacted]", body: "body [redacted]" });
        if (req.url === webhook.url) {
          expect(data).toMatchObject({ contentPreview: "full", destination });
          expect(data).not.toHaveProperty("hubName");
        }
      }
    }
    const hookId = f.store.listViews().find(c => c.type === "webhook")!.id;
    await f.store.updateChannel(hookId, { contentPreview: "full" });
    f.policyState.global = "title";
    f.policyState.hubName = "Hub fixture-credential";
    f.request.mockClear();
    await f.runtime.dispatchAlert(alert("capped"), fallback);
    const hook = f.request.mock.calls.find(([req]) => req.url === webhook.url)![0];
    expect(JSON.parse(hook.body)).toMatchObject({ contentPreview: "title", body: genericBody, title: message.title, hubName: "Hub [redacted]" });
    noValues(hook.body, [message.subtitle, message.body]);
    const ntfyId = f.store.listViews().find(c => c.type === "ntfy")!.id;
    f.policyState.global = "full";
    await f.store.updateChannel(ntfyId, { contentPreview: "full" });
    f.request.mockClear();
    await f.runtime.dispatchAlert(alert("explicit-public-preview"), fallback);
    const publication = f.request.mock.calls.find(([req]) => new URL(req.url).hostname === "ntfy.sh")![0];
    expect(JSON.parse(publication.body).message).toBe(message.subtitle + "\n" + message.body);
  });

  it("applies category, mode and enablement before per-channel deduplication and skips stale or barred events", async () => {
    const f = runtimeFixture();
    const b = (await f.store.createChannel({ ...bark, categories: ["run_failed"] })).channel.id;
    const n = (await f.store.createChannel({ ...ntfy, triggerMode: "always_offline" })).channel.id;
    await f.store.createChannel({ ...webhook, enabled: false });
    const event = alert("event-id", { category: "run_failed", dedupeKey: "delivery-key" });
    expect(await f.runtime.dispatchAlert(event, { triggerModes: [] })).toEqual([]);
    f.policyState.barrier = true;
    expect(await f.runtime.dispatchAlert(event, both)).toEqual([]);
    f.policyState.barrier = false;
    expect(await f.runtime.dispatchAlert({ ...event, createdAt: nowMs - ttl - 1 }, both)).toEqual([]);
    for (const category of ["sync_hint", "live_activity"]) {
      expect(await f.runtime.dispatchAlert({ ...event, category } as Alert, both)).toEqual([]);
    }
    expect(await f.runtime.dispatchAlert({ ...event, category: "reply_completed" }, fallback)).toEqual([]);
    expect(f.request).not.toHaveBeenCalled();
    expect(await f.runtime.dispatchAlert(event, fallback)).toEqual([{ channelId: b, ok: true, status: 200 }]);
    expect(await f.runtime.dispatchAlert(event, both)).toEqual([{ channelId: n, ok: true, status: 200 }]);
    expect(await f.runtime.dispatchAlert({ ...event, dedupeKey: "different-key" }, both)).toEqual([]);
    expect(await f.runtime.dispatchAlert({ ...event, eventId: "different-id" }, both)).toEqual([]);
    f.state.now += ttl - 1;
    expect(await f.runtime.dispatchAlert({ ...event, createdAt: f.state.now }, both)).toEqual([]);
    f.state.now += 2;
    expect(await f.runtime.dispatchAlert({ ...event, createdAt: f.state.now }, both)).toHaveLength(2);
    expect(f.request).toHaveBeenCalledTimes(4);
  });

  it("bounds duplicate tracking at 2,000 keys and retains a recently used key across eviction", async () => {
    const f = runtimeFixture();
    await f.store.createChannel(bark);
    const dispatch = (i: number) => f.runtime.dispatchAlert(alert("lru-" + i), fallback);
    for (let i = 0; i < 2_000; i++) await dispatch(i);
    expect(await dispatch(0)).toEqual([]);
    await dispatch(2_000);
    expect(await dispatch(0)).toEqual([]);
    expect(await dispatch(1)).toHaveLength(1);
    expect(f.request).toHaveBeenCalledTimes(2_002);
  });
});

describe("sender failures, retries and cancellation", () => {
  it("retries only the specified transport and HTTP failures, once, reusing signed delivery bytes", async () => {
    const f = runtimeFixture();
    const { channel, signingSecret: secret } = await f.store.createChannel(webhook);
    const cases: Array<[OutboundResult, boolean]> = [
      [{ ok: false, code: "transport_error", detail: "sensitive transport detail" }, true], [{ ok: false, code: "timeout" }, true],
      ...[429, 502, 503, 504].map(status => [{ ok: false, code: "http_error", status }, true] as [OutboundResult, boolean]),
      ...[301, 400, 401, 403, 404, 408, 500, 501].map(status => [{ ok: false, code: "http_error", status }, false] as [OutboundResult, boolean]),
      [{ ok: false, code: "invalid_target" }, false], [{ ok: false, code: "outbound_blocked" }, false],
    ];
    for (const [i, [first, retry]] of cases.entries()) {
      f.request.mockClear();
      f.request.mockResolvedValueOnce(first);
      const [outcome] = await f.runtime.dispatchAlert(alert("retry-" + i), fallback);
      expect(f.request).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(outcome?.ok).toBe(retry);
      if (retry) {
        const a = f.request.mock.calls[0]![0], b = f.request.mock.calls[1]![0];
        expect(a.body).toBe(b.body);
        const ha = a.headers, hb = b.headers;
        expect(ha["x-kulo-delivery"]).toMatch(uuidV4);
        expect(hb["x-kulo-delivery"]).toBe(ha["x-kulo-delivery"]);
        expect(ha["x-kulo-signature-256"]).toBe(signature(secret!, ha["x-kulo-delivery"]!, Number(ha["x-kulo-timestamp"]), a.body));
        expect(hb["x-kulo-signature-256"]).toBe(signature(secret!, hb["x-kulo-delivery"]!, Number(hb["x-kulo-timestamp"]), b.body));
      }
      expect(outcome).not.toHaveProperty("detail");
    }
    f.request.mockClear();
    f.request.mockResolvedValue({ ok: false, code: "http_error", status: 503, detail: "sensitive transport detail" });
    expect(await f.runtime.dispatchAlert(alert("exhausted"), fallback)).toEqual([{ channelId: channel.id, ok: false, code: "http_error", status: 503 }]);
    expect(await f.runtime.dispatchAlert(alert("exhausted"), fallback)).toEqual([]);
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.store.getView(channel.id)).toMatchObject({ lastErrorCode: "http_error", lastErrorAt: nowMs });
    noValues(JSON.stringify(f.store.getChannelState(channel.id)), ["sensitive transport detail"]);
  });

  it.each(["handover", "expiry", "privacy", "target", "credential"] as const)("declines a retry after %s changes during the first attempt", async change => {
    const f = runtimeFixture();
    const { channel } = await f.store.createChannel(webhook);
    const attempted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    f.request.mockImplementationOnce(async () => { attempted.resolve(); await release.promise; return { ok: false, code: "timeout" }; });
    const delivery = f.runtime.dispatchAlert(alert("retry-change"), fallback);
    try {
      await attempted.promise;
      if (change === "handover") f.policyState.barrier = true;
      if (change === "expiry") f.state.now += ttl + 1;
      if (change === "privacy") f.policyState.global = "none";
      if (change === "target") await f.store.updateChannel(channel.id, { type: "webhook", url: "https://replacement.example.test/" });
      if (change === "credential") await f.store.rotateWebhookSecret(channel.id);
    } finally { release.resolve(); }
    expect(await delivery).toEqual([{ channelId: channel.id, ok: false, code: "timeout" }]);
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("allows two active requests per channel, evicts the oldest of 33 waiters, and drains the survivors", async () => {
    const release = Promise.withResolvers<void>();
    const firstTwo = Promise.withResolvers<void>();
    const seen: string[] = [];
    let active = 0, peak = 0;
    const f = runtimeFixture(undefined, async req => {
      seen.push(JSON.parse(req.body).title);
      ++active;
      peak = Math.max(active, peak);
      try {
        if (seen.length === 2) firstTwo.resolve();
        if (seen.length <= 2) await release.promise;
        return accepted();
      } finally { --active; }
    });
    const { channel } = await f.store.createChannel(bark);
    const deliveries = Array.from({ length: 35 }, (_, i) => f.runtime.dispatchAlert(alert("event-" + i, { title: "title-" + i }), fallback));
    try {
      await firstTwo.promise;
      expect(await f.runtime.dispatchAlert(alert("event-0"), fallback)).toEqual([]);
      expect(await deliveries[2]).toEqual([{ channelId: channel.id, ok: false, code: "transport_error" }]);
      expect(await f.runtime.sendTest(channel.id)).toEqual({ ok: false, code: "transport_error" });
      expect(seen).toEqual(["title-0", "title-1"]);
    } finally { release.resolve(); }
    const outcomes = (await Promise.all(deliveries)).flat();
    expect(outcomes.filter(result => result.ok)).toHaveLength(34);
    expect(seen).toEqual(Array.from({ length: 35 }, (_, i) => "title-" + i).filter(title => title !== "title-2"));
    expect(peak).toBe(2);
  });

  it("lets a fast channel finish while another is blocked, and deletion aborts active and queued work", async () => {
    const gate = Promise.withResolvers<OutboundResult>();
    const f = runtimeFixture(undefined, async req => req.url === webhook.url ? gate.promise : accepted());
    const slow = (await f.store.createChannel(webhook)).channel;
    const fast = (await f.store.createChannel(ntfy)).channel;
    const deliveries = Array.from({ length: 3 }, (_, i) => f.runtime.dispatchAlert(alert("parallel-" + i), fallback));
    try {
      await vi.waitFor(() => expect(f.request.mock.calls.filter(([req]) => req.url === ntfy.serverOrigin)).toHaveLength(3), { interval: 3, timeout: 3000 });
      expect(f.store.getChannelState(fast.id).lastSuccessAt).toBe(nowMs);
      const slowCalls = f.request.mock.calls.filter(([req]) => req.url === webhook.url);
      expect(slowCalls).toHaveLength(2);
      await f.store.deleteChannel(slow.id);
      f.runtime.onChannelDeleted(slow.id);
      expect(slowCalls.every(([, signal]) => signal?.aborted)).toBe(true);
      const outcomes = (await Promise.all(deliveries)).flat();
      expect(outcomes.filter(r => r.channelId === fast.id && r.ok)).toHaveLength(3);
      expect(outcomes.filter(r => r.channelId === slow.id && !r.ok)).toHaveLength(3);
      expect(f.request.mock.calls.filter(([req]) => req.url === webhook.url)).toHaveLength(2);
    } finally { gate.resolve(accepted()); }
  });

  it.each(["expired", "handover", "disabled"])("rechecks queued work before sending when it becomes %s", async change => {
    const active = Promise.withResolvers<void>(), release = Promise.withResolvers<OutboundResult>();
    let requests = 0;
    const f = runtimeFixture(undefined, async () => {
      if (++requests === 2) active.resolve();
      return release.promise;
    });
    const { channel } = await f.store.createChannel(ntfy);
    const deliveries = ["first", "second", "queued"].map(id => f.runtime.dispatchAlert(alert(id), fallback));
    try {
      await active.promise;
      if (change === "expired") f.state.now += ttl + 1;
      if (change === "handover") f.policyState.barrier = true;
      if (change === "disabled") await f.store.updateChannel(channel.id, { enabled: false });
    } finally { release.resolve(accepted()); }
    const outcomes = (await Promise.all(deliveries)).flat();
    expect(outcomes.map(result => result.ok)).toEqual([true, true, false]);
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it("aborts in-flight production, saved test and preview requests when closed", async () => {
    const f = runtimeFixture(undefined, async () => new Promise<OutboundResult>(() => {}));
    const { channel } = await f.store.createChannel(bark);
    const pending = [f.runtime.dispatchAlert(alert("closing"), fallback), f.runtime.sendTest(channel.id), f.runtime.sendTestPreview(webhook)];
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(3), { interval: 3 });
    f.runtime.close();
    const [production, saved, preview] = await Promise.all(pending);
    expect(production).toEqual([{ channelId: channel.id, ok: false, code: "transport_error" }]);
    expect(saved).toEqual({ ok: false, code: "transport_error" });
    expect(preview).toEqual(saved);
    expect(f.request.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true);
    expect(await f.runtime.dispatchAlert(alert("after-close"), fallback)).toEqual([]);
    expect(f.request).toHaveBeenCalledTimes(3);
  });

  it("times out a non-cooperating requester, ignores disabled/category filters for saved tests and never retries them", async () => {
    const f = runtimeFixture(undefined, async () => new Promise<OutboundResult>(() => {}), { timeoutMs: 15, maxResponseBytes: 2048 });
    const { channel } = await f.store.createChannel({ ...ntfy, enabled: false, categories: [] });
    expect(await f.runtime.sendTest(channel.id)).toEqual({ ok: false, code: "timeout" });
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0]![0]).toMatchObject({ timeoutMs: 15, maxResponseBytes: 2048 });
    expect(f.request.mock.calls[0]![1]?.aborted).toBe(true);
    expect(f.store.getView(channel.id)).toMatchObject({ lastErrorAt: nowMs, lastErrorCode: "timeout" });
  });

  it("creates a new preview signing key each time and preserves the saved Vault, state, metadata and production dedupe", async () => {
    const f = runtimeFixture();
    const { channel, signingSecret: savedSecret } = await f.store.createChannel(webhook);
    await f.runtime.dispatchAlert(alert("saved-event"), fallback);
    const view = f.store.getView(channel.id);
    const files = [f.vault.filePath, path.join(f.stateDir, "push-channels.json"), path.join(f.stateDir, "cache", "push-runtime-state.json")];
    const before = files.map(file => fs.readFileSync(file));
    f.state.now++;
    f.onPersist.mockClear();
    f.request.mockClear();
    const build = vi.spyOn(webhookAdapter, "buildWebhookRequest");
    const first = await f.runtime.sendTestPreview(webhook), second = await f.runtime.sendTestPreview(webhook);
    expect([first, second]).toEqual([{ ok: true, status: 200 }, { ok: true, status: 200 }]);
    expect(build).toHaveBeenCalledTimes(2);
    const keys = build.mock.calls.map(([config]) => config.signingSecret);
    expect(keys.every(key => key.length > 0 && key !== savedSecret)).toBe(true);
    expect(keys[0] === keys[1]).toBe(false);
    for (const [i, [req]] of f.request.mock.calls.entries()) {
      const h = req.headers;
      expect(h["x-kulo-signature-256"]).toBe(signature(keys[i]!, h["x-kulo-delivery"]!, Number(h["x-kulo-timestamp"]), req.body));
      noValues(JSON.stringify([first, second, req]), keys);
    }
    f.request.mockResolvedValueOnce({ ok: false, code: "timeout", detail: "fixture-detail" });
    expect(await f.runtime.sendTestPreview(webhook)).toEqual({ ok: false, code: "timeout" });
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.store.listViews()).toEqual([view]);
    expect(await f.vault.refs()).toEqual(["push-channel:" + channel.id]);
    expect(files.every((file, i) => fs.readFileSync(file).equals(before[i]!))).toBe(true);
    expect(f.onPersist).not.toHaveBeenCalled();
    expect(await f.runtime.dispatchAlert(alert("saved-event"), fallback)).toEqual([]);
    expect(await f.runtime.dispatchAlert(alert("new-production-event"), fallback)).toHaveLength(1);
  });
});

type RouteBody = { channel?: PushChannelView; channels?: PushChannelView[]; signingSecret?: string; ok?: boolean; code?: string };
type Access = "owner" | "anonymous" | "mobile" | "insecure";
function httpFixture() {
  const f = runtimeFixture();
  const owner = vi.fn<Parameters<typeof handlePushChannelRoutes>[1]["assertOwnerAccess"]>(({ authority }) => {
    if (!authority.hasOwnerHubControl) throw new DeviceConnectionError("Owner required", 403, "device_owner_control_required");
  });
  const secure = vi.fn<Parameters<typeof handlePushChannelRoutes>[1]["canManagePushCredentials"]>(({ authority }) => authority.isDirectLoopback);
  async function call(suffix: string, method = "GET", body?: unknown, access: Access = "owner",
    options: { raw?: string; declared?: number } = {}) {
    const parsedUrl = new URL("/api/push/channels" + suffix, "http://fixture.invalid");
    const socket = new Socket();
    Object.defineProperty(socket, "remoteAddress", { value: access === "insecure" ? "192.0.2.10" : "127.0.0.1" });
    const req = new IncomingMessage(socket), res = new ServerResponse(req);
    req.method = method;
    if (access !== "anonymous") req.headers.authorization = "Bearer " + (access === "mobile" ? "fixture-mobile" : "fixture-owner");
    const deviceId = "fixture-mobile-id";
    const authority = resolveHubRequestAuthority({ req, parsedUrl, hubAdminToken: "fixture-owner", requestOrigin: () => parsedUrl.origin,
      devices: { enabled: true, localNodeId: "owner", authenticateClient: token => token === "fixture-mobile" ? deviceId : undefined,
        isLocalPrincipal: id => id === "owner", isActivePairedPrincipal: id => id === deviceId,
        isMobilePrincipal: id => id === deviceId, isSshPrincipal: () => false } });
    const raw = Buffer.from(options.raw ?? (body === undefined ? "" : JSON.stringify(body)));
    if (options.declared !== undefined) req.headers["content-length"] = String(options.declared);
    const middle = Math.max(1, Math.floor(raw.length / 2));
    if (raw.length) req.push(raw.subarray(0, middle));
    if (raw.length > middle) req.push(raw.subarray(middle));
    req.push(null);
    let payload: RouteBody | undefined, status = 0, read = false, source = "handler";
    try {
      const handled = await handlePushChannelRoutes({ req, res, parsedUrl, pathname: parsedUrl.pathname, authority,
        async readJsonObject(input, limit) {
          read = true;
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of input) {
            size += chunk.length;
            if (size > (limit ?? Infinity)) throw Object.assign(new Error("Size exceeded"), { status: 413 });
            chunks.push(chunk);
          }
          if (!size) return {};
          const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!json || Array.isArray(json) || typeof json !== "object") throw Object.assign(new Error("Invalid JSON object"), { status: 400 });
          return json;
        }, sendJson: (_, code, value) => { status = code; payload = value as RouteBody; },
      }, { runtime: f.runtime, assertOwnerAccess: owner, canManagePushCredentials: secure });
      if (!handled) { status = 404; source = "unmatched"; }
    } catch (err) {
      if (!(err instanceof DeviceConnectionError)) throw err;
      status = err.status; source = "authority-or-request-error"; payload = { code: err.code };
    } finally { socket.destroy(); }
    if (source !== "unmatched") expect(res.getHeader("cache-control")).toBe("no-store");
    return { payload, status, source, read, allow: res.getHeader("allow") };
  }
  return { ...f, call, owner, secure };
}

describe("push channel HTTP handler", () => {
  it("serves all seven owner routes and exposes the signing secret only on Webhook create and rotate", async () => {
    const f = httpFixture();
    expect((await f.call("")).payload).toEqual({ channels: [], canManagePushCredentials: true, vaultAvailable: true });
    expect((await f.call("/test-preview", "POST", { ...webhook, authHeader })).payload).toEqual({ ok: true, status: 200 });
    expect(f.store.listViews()).toEqual([]);
    const create = await f.call("", "POST", { ...webhook, authHeader });
    expect(create.status).toBe(201);
    const { channel, signingSecret: first } = create.payload!;
    const id = PushChannelViewSchema.parse(channel).id;
    expect(first).toBeTruthy();
    const saved = await f.call("/" + id, "PATCH", { name: "renamed", enabled: false });
    expect(saved.payload?.channel).toMatchObject({ id, name: "renamed", enabled: false, hasSigningSecret: true });
    const test = await f.call("/" + id + "/test", "POST");
    expect(test.payload).toEqual({ ok: true, status: 200 });
    expect(f.request).toHaveBeenCalledTimes(2);
    const rotated = await f.call("/" + id + "/rotate-secret", "POST");
    expect(rotated.payload?.signingSecret).toBeTruthy();
    expect(rotated.payload!.signingSecret === first).toBe(false);
    const list = await f.call("");
    expect(list.payload?.channels?.map(v => PushChannelViewSchema.parse(v))).toHaveLength(1);
    noValues(JSON.stringify([list.payload, saved.payload, test.payload, rotated.payload?.channel, channel]),
      [webhook.url, "private-path", "fixture-query", authHeader, first!, rotated.payload!.signingSecret!]);
    const deleted = vi.spyOn(f.runtime, "onChannelDeleted");
    expect((await f.call("/" + id, "DELETE")).payload).toEqual({ ok: true });
    expect(deleted).toHaveBeenCalledWith(id);
    expect(f.store.listViews()).toEqual([]);
    expect(await f.fields(id)).toBeUndefined();
    for (const [suffix, method, body] of [["/" + id + "/test", "POST"], ["/" + id + "/rotate-secret", "POST"],
      ["/" + id, "PATCH", { enabled: true }], ["/" + id, "DELETE"]] as const) {
      expect(await f.call(suffix, method, body)).toMatchObject({ status: 404, source: "handler", payload: { code: "push_channel_not_found" } });
    }
  });

  it("requires an owner even for reads, and checks transport before reading every write or test body", async () => {
    const f = httpFixture();
    const id = (await f.store.createChannel(webhook)).channel.id;
    expect(await f.call("", "GET", undefined, "anonymous")).toMatchObject({ status: 401, read: false, payload: { code: "unauthorized" } });
    expect(f.owner).not.toHaveBeenCalled();
    expect(await f.call("", "GET", undefined, "mobile")).toMatchObject({ status: 403, read: false, payload: { code: "device_owner_control_required" } });
    const readOnly = await f.call("", "GET", undefined, "insecure");
    expect(readOnly).toMatchObject({ status: 200, payload: { canManagePushCredentials: false, channels: [expect.objectContaining({ id })] } });
    for (const [suffix, method, body] of [["", "POST", bark], ["/test-preview", "POST", ntfy], ["/" + id, "PATCH", { type: "webhook", authHeader }],
      ["/" + id, "DELETE"], ["/" + id + "/test", "POST"], ["/" + id + "/rotate-secret", "POST"]] as const) {
      expect(await f.call(suffix, method, body, "insecure")).toMatchObject({ status: 403, read: false, payload: { code: "apns_secure_transport_required" } });
      expect(await f.call(suffix, method, body, "mobile")).toMatchObject({ status: 403, read: false, payload: { code: "device_owner_control_required" } });
    }
    expect(f.request).not.toHaveBeenCalled();
    expect(f.store.listViews()).toHaveLength(1);
  });

  it("reserves test-preview, returns Allow for unsupported methods, and rejects invalid IDs, shapes and oversized bodies", async () => {
    const f = httpFixture();
    for (const [suffix, method, allow] of [["", "PATCH", "GET, POST"], ["/some-id", "PUT", "PATCH, DELETE"], ["/some-id/test", "GET", "POST"],
      ["/some-id/rotate-secret", "DELETE", "POST"], ["/test-preview", "PATCH", "POST"]] as const) {
      expect(await f.call(suffix, method)).toMatchObject({ status: 405, allow, payload: { code: "method_not_allowed" } });
    }
    for (const suffix of ["-lookalike", "/id/unknown", "/id/test/another"]) {
      expect(await f.call(suffix)).toMatchObject({ status: 404, source: "unmatched" });
    }
    for (const id of ["", "%2F", "%00", "%", "a".repeat(129)]) {
      expect(await f.call("/" + id, "PATCH", { enabled: false })).toMatchObject({ status: 400, payload: { code: "invalid_push_channel_id" } });
    }
    for (const [suffix, method, body] of [["", "POST", { ...webhook, signingSecret }], ["/test-preview", "POST", { ...ntfy, topic: "../bad" }],
      ["/id", "PATCH", {}], ["/id/test", "POST", { authHeader }], ["/id/rotate-secret", "POST", { signingSecret }]] as const) {
      expect(await f.call(suffix, method, body)).toMatchObject({ status: 400, payload: { code: "invalid_push_channel" } });
    }
    for (const raw of ["{", "[]", "42"]) {
      expect(await f.call("", "POST", undefined, "owner", { raw })).toMatchObject({ status: 400, payload: { code: "invalid_push_channel" } });
    }
    expect(await f.call("", "POST", bark, "owner", { declared: 16_385 })).toMatchObject({
      status: 413, read: false, payload: { code: "push_channel_request_too_large" },
    });
    expect(await f.call("/test-preview", "POST", { ...bark, name: "测".repeat(5500) })).toMatchObject({
      status: 413, read: true, payload: { code: "push_channel_request_too_large" },
    });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.store.listViews()).toEqual([]);
  });

  it("maps locked Vault errors to local 503 responses and recovers on the first GET after unlock", async () => {
    const f = httpFixture();
    const created = await f.store.createChannel({ ...webhook, authHeader });
    const id = created.channel.id;
    f.lock();
    await f.store.reloadFromDisk();
    const read = await f.call("");
    expect(read).toMatchObject({ status: 200, payload: { vaultAvailable: false, channels: [expect.objectContaining({ id, ready: false })] } });
    const locked = await f.call("/" + id + "/rotate-secret", "POST");
    expect(locked).toMatchObject({ source: "handler", status: 503, payload: { code: "connection_vault_locked" } });
    const test = await f.call("/" + id + "/test", "POST");
    expect(test.payload).toEqual({ ok: false, code: "vault_unavailable" });
    expect(f.request).not.toHaveBeenCalled();
    f.state.locked = false;
    const unlocked = await f.call("");
    expect(unlocked).toMatchObject({ status: 200, payload: { vaultAvailable: true, channels: [expect.objectContaining({ id, ready: true })] } });
    expect((await f.call("/" + id + "/test", "POST")).payload).toEqual({ ok: true, status: 200 });
    noValues(JSON.stringify([read, locked, test, unlocked]), [created.signingSecret!, webhook.url, "private-path", "fixture-query", authHeader]);
  });
});
