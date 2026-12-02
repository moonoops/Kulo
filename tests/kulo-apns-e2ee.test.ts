import { execFileSync } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import tls from "node:tls";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PushE2eeEnvelopeSchema, PushE2eeInnerPayloadSchema, PushE2eeVectorsSchema, PushRelayCollapseIdSchema,
  fitsApnsPayloadBudget,
  type PushE2eeInnerPayload, type PushE2eeVectors, type PushRelaySendRequest,
} from "@kulo/protocol";
import { ApnsDispatchQueue } from "../packages/hub/src/apns-dispatch-queue.js";
import {
  blindCollapseId, buildPushE2eeAad, buildRelayOuterApnsPayload, decodePushE2eeKey, decryptPushInnerJson,
  decryptPushInnerPayload, encryptPushInnerPayload, estimateRelayApnsBytes, fitEncryptedInnerPayload, randomBlindCollapseId,
} from "../packages/hub/src/apns-e2ee.js";
import { ApnsRelaySender, type ApnsRelaySendInput } from "../packages/hub/src/apns-relay-sender.js";
import { createApnsRuntime, type PushAlertInput } from "../packages/hub/src/apns-runtime.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { PushChannelsRuntime, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { PushChannelsStore } from "../packages/hub/src/push-channels-store.js";
import { PushCoordinator } from "../packages/hub/src/push-coordinator.js";
import { PushPrivacyTracker } from "../packages/hub/src/push-privacy.js";

const vectors: PushE2eeVectors = JSON.parse(readFileSync(new URL(
  "../packages/protocol/fixtures/push-e2ee-vectors.json", import.meta.url,
), "utf8"));
// Validate the fixture without rebuilding its objects in schema order: the original wire bytes are the oracle.
PushE2eeVectorsSchema.parse(vectors);
const pushKey = Buffer.from(vectors.pushKeyB64Url, "base64url");
type Vector = PushE2eeVectors["cases"][number];
type InnerAlert = Exclude<PushE2eeInnerPayload, { kind: "sync_hint" }>;

function outerFor({ aad, apns: { aps } }: Vector) {
  if (!("alert" in aps)) return { ...aad, pushType: "e2ee_background" as const };
  const locale: "zh" | "en" = aps.alert.body === "你有一条新通知。" ? "zh" : "en";
  return { ...aad, pushType: "e2ee_alert" as const, locale,
    category: aps.category, urgent: aps["interruption-level"] === "time-sensitive", badge: aps.badge };
}

function flipFirstBit(encoded: string): string {
  const bytes = Buffer.from(encoded, "base64url");
  bytes[0] = bytes[0]! ^ 1;
  return bytes.toString("base64url");
}

describe("blind APNs envelopes", () => {
  it("derives every shared collapse vector and independently blinds locked-device events", async () => {
    expect(vectors.collapseCases).toHaveLength(5);
    for (const item of vectors.collapseCases) {
      expect(await blindCollapseId(item.kind, item.rawId, pushKey)).toBe(item.expected);
    }
    for (const kind of ["hub", "blocked"] as const) {
      const ids = Array.from({ length: 10 }, () => randomBlindCollapseId(kind));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every(id => id.startsWith(kind + ".h.") && PushRelayCollapseIdSchema.safeParse(id).success)).toBe(true);
    }
  });

  it("covers every published size boundary and AAD change", () => {
    expect(vectors.cases.map(item => item.name)).toEqual([
      "alert-english", "alert-chinese-emoji-escapes", "background-sync-hint", "inner-2683", "inner-2685",
      "apns-4095", "apns-4096", "apns-4097",
    ]);
    expect(vectors.aadTamperCases).toHaveLength(4);
  });

  it.each(vectors.cases)("matches the AES-GCM bytes, APNs projection and budgets of $name", vector => {
    const { aad, innerJson, apns } = vector;
    const { enc } = apns.kulo;
    const inner = JSON.parse(innerJson);
    const aadBytes = buildPushE2eeAad(aad);
    expect(Buffer.from(aadBytes).toString("hex")).toBe(vector.aadHex);
    // The reference cipher also covers the over-budget fixture that production must reject.
    const cipher = createCipheriv("aes-256-gcm", pushKey, Buffer.from(enc.iv, "base64url"));
    cipher.setAAD(aadBytes);
    const ciphertext = Buffer.concat([cipher.update(innerJson, "utf8"), cipher.final(), cipher.getAuthTag()]);
    expect(cipher.getAuthTag().toString("hex")).toBe(vector.tagHex);
    expect(ciphertext.toString("base64url")).toBe(enc.ct);
    const outer = outerFor(vector);
    const apnsPayload = buildRelayOuterApnsPayload(outer, enc);
    expect(Buffer.from(JSON.stringify(apnsPayload))).toEqual(Buffer.from(JSON.stringify(apns)));
    expect({
      innerBytes: Buffer.byteLength(innerJson), ctBytes: ciphertext.byteLength, ctChars: enc.ct.length,
      apnsBytes: Buffer.byteLength(JSON.stringify(apnsPayload)), fitsApns: fitsApnsPayloadBudget(apnsPayload),
      fitsInner: PushE2eeInnerPayloadSchema.safeParse(inner).success, fitsEnvelope: PushE2eeEnvelopeSchema.safeParse(enc).success,
    }).toEqual({
      innerBytes: vector.innerBytes, ctBytes: vector.ctBytes, ctChars: vector.ctChars, apnsBytes: vector.apnsBytes,
      fitsApns: vector.fitsApns, fitsInner: vector.fitsInner, fitsEnvelope: vector.fitsEnvelope,
    });
    expect(estimateRelayApnsBytes(outer, enc)).toBe(vector.apnsBytes);
    if (vector.fitsInner && vector.fitsEnvelope) {
      expect(encryptPushInnerPayload(innerJson, pushKey, aad, enc.iv)).toEqual(enc);
      expect(decryptPushInnerJson(enc, pushKey, aad)).toBe(innerJson);
      expect(decryptPushInnerPayload(enc, pushKey, aad)).toEqual(inner);
      if (vector.fitsApns) expect(JSON.stringify(fitEncryptedInnerPayload(inner, outer))).toBe(innerJson);
    } else {
      expect(() => encryptPushInnerPayload(innerJson, pushKey, aad, enc.iv)).toThrow(expect.objectContaining({ code: "PayloadTooLarge" }));
      expect(() => decryptPushInnerJson(enc, pushKey, aad)).toThrow();
    }
  });

  it("accepts only a 32-byte push key or its canonical unpadded Base64URL encoding", () => {
    expect(decodePushE2eeKey(vectors.pushKeyB64Url)).toEqual(pushKey);
    expect(decodePushE2eeKey(Uint8Array.from(pushKey))).toEqual(pushKey);
    const noncanonical = vectors.pushKeyB64Url.slice(0, -1) + "9";
    expect(Buffer.from(noncanonical, "base64url")).toEqual(pushKey);
    for (const invalid of [noncanonical, vectors.pushKeyB64Url + "=", Buffer.alloc(31), Buffer.alloc(33)]) {
      expect(() => decodePushE2eeKey(invalid)).toThrow(expect.objectContaining({ code: "InvalidPushKey" }));
    }
  });

  it("distinguishes authenticated UTF-8 text from a validated notification payload", () => {
    const { apns: { kulo: { enc } }, aad } = vectors.cases[0]!;
    const seal = (bytes: Buffer) => {
      const cipher = createCipheriv("aes-256-gcm", pushKey, Buffer.from(enc.iv, "base64url"));
      cipher.setAAD(buildPushE2eeAad(aad));
      const ct = Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString("base64url");
      return { ...enc, ct };
    };
    const invalidPayload = '{"kind":"sync_hint","badge":-1}';
    const envelope = seal(Buffer.from(invalidPayload));
    expect(decryptPushInnerJson(envelope, pushKey, aad)).toBe(invalidPayload);
    expect(() => decryptPushInnerPayload(envelope, pushKey, aad)).toThrow(expect.objectContaining({ code: "InvalidPushInnerPayload" }));
    expect(() => decryptPushInnerJson(seal(Buffer.from([0xc3, 0x28])), pushKey, aad)).toThrow();
  });

  it("projects locked-key alerts and background syncs without including envelope or routing plaintext", () => {
    for (const item of vectors.cases.slice(0, 3)) {
      const { aps, kulo: { v, id, cid } } = item.apns;
      const expectedAps = "alert" in aps ? { ...aps, "mutable-content": 0 } : aps;
      expect(buildRelayOuterApnsPayload(outerFor(item))).toEqual({ aps: expectedAps, kulo: { v, id, cid } });
    }
  });

  it("rejects malformed wire envelopes and authenticates the final tag with the device key", () => {
    const { aad, apns: { kulo: { enc } } } = vectors.cases[0]!;
    for (const malformed of [
      { ...enc, alg: "A128GCM" }, { ...enc, iv: Buffer.alloc(13).toString("base64url") },
      { ...enc, ct: Buffer.alloc(15).toString("base64url") },
    ]) {
      expect(() => decryptPushInnerJson(malformed as typeof enc, pushKey, aad))
        .toThrow(expect.objectContaining({ code: "InvalidPushEnvelope" }));
    }
    const sealed = Buffer.from(enc.ct, "base64url");
    sealed[sealed.length - 1] = sealed[sealed.length - 1]! ^ 1;
    expect(() => decryptPushInnerPayload({ ...enc, ct: sealed.toString("base64url") }, pushKey, aad))
      .toThrow(expect.objectContaining({ code: "PushAuthenticationFailed" }));
    expect(() => decryptPushInnerPayload(enc, Buffer.alloc(32), aad))
      .toThrow(expect.objectContaining({ code: "PushAuthenticationFailed" }));
  });

  it("authenticates each AAD field and rejects independent changes to envelope kid, kv, IV and ciphertext", () => {
    for (const tamper of vectors.aadTamperCases) {
      const vector = vectors.cases.find(item => item.name === tamper.caseName)!;
      expect(() => decryptPushInnerPayload(vector.apns.kulo.enc, pushKey, tamper.aad)).toThrow();
      const matchingHeader = { ...vector.apns.kulo.enc, kid: tamper.aad.kid, kv: tamper.aad.kv };
      expect(() => decryptPushInnerJson(matchingHeader, pushKey, tamper.aad)).toThrow(expect.objectContaining({ code: "PushAuthenticationFailed" }));
    }
    const { apns, aad, innerJson } = vectors.cases[0]!;
    const { enc } = apns.kulo;
    for (const mutation of [{ kid: enc.kid + "x" }, { kv: enc.kv + 1 }, { iv: flipFirstBit(enc.iv) }, { ct: flipFirstBit(enc.ct) }]) {
      expect(() => decryptPushInnerJson({ ...enc, ...mutation }, pushKey, aad)).toThrow();
    }
    const spaced = " " + innerJson + "\n";
    const first = encryptPushInnerPayload(spaced, vectors.pushKeyB64Url, aad);
    const second = encryptPushInnerPayload(spaced, vectors.pushKeyB64Url, aad);
    expect(first.iv).not.toBe(second.iv);
    expect(decryptPushInnerJson(first, pushKey, aad)).toBe(spaced);
    expect(() => encryptPushInnerPayload(innerJson, pushKey.subarray(1), aad)).toThrow();
    expect(() => encryptPushInnerPayload(innerJson, pushKey, aad, Buffer.alloc(11))).toThrow();
  });

  it.each(["b", "st", "t"] as const)("safely trims up to %s and preserves routing identifiers and caller input", field => {
    const record = vectors.cases.find(item => item.name === "alert-chinese-emoji-escapes")!;
    const inner: InnerAlert = JSON.parse(record.innerJson);
    const text = 'Read 报告🧭"\\\n'.repeat(500);
    inner[field] = text;
    const original = structuredClone(inner);
    const outer = outerFor(record);
    const fitted = fitEncryptedInnerPayload(inner, outer) as InnerAlert;
    expect(inner).toEqual(original);
    expect({ hubId: fitted.hubId, dst: fitted.dst, th: fitted.th }).toEqual({ hubId: inner.hubId, dst: inner.dst, th: inner.th });
    const order = ["b", "st", "t"] as const;
    for (const name of order.slice(0, order.indexOf(field))) expect(Array.from(fitted[name] ?? "").length).toBeLessThanOrEqual(1);
    for (const name of order.slice(order.indexOf(field) + 1)) expect(fitted[name]).toBe(inner[name]);
    expect(fitted[field]!.endsWith("…")).toBe(true);
    const prefix = fitted[field]!.slice(0, -1);
    expect(prefix.length).toBeGreaterThan(0);
    expect(prefix.length).toBeLessThan(text.length);
    expect(text.startsWith(prefix)).toBe(true);
    expect(prefix).not.toMatch(/\p{Surrogate}/u);
    expect(PushE2eeInnerPayloadSchema.safeParse(fitted).success).toBe(true);
    const enc = encryptPushInnerPayload(fitted, pushKey, record.aad);
    expect(fitsApnsPayloadBudget(buildRelayOuterApnsPayload(outer, enc))).toBe(true);
  });

  it("fits the complete 4097-byte wire payload and rejects irreducible routing metadata", () => {
    const record = vectors.cases.find(item => item.name === "apns-4097")!;
    const input: InnerAlert = JSON.parse(record.innerJson);
    const outer = outerFor(record);
    const fitted = fitEncryptedInnerPayload(input, outer) as InnerAlert;
    expect(fitted).toEqual({ ...input, b: fitted.b });
    expect(fitted.b).not.toBe(input.b);
    const envelope = encryptPushInnerPayload(fitted, pushKey, record.aad, record.apns.kulo.enc.iv);
    expect(estimateRelayApnsBytes(outer, envelope)).toBeLessThanOrEqual(4096);
    expect(fitsApnsPayloadBudget(buildRelayOuterApnsPayload(outer, envelope))).toBe(true);
    const huge = { ...input, t: "", b: "", st: "", th: "路线".repeat(1400) };
    expect(() => fitEncryptedInnerPayload(huge, outer)).toThrow(expect.objectContaining({ code: "PayloadTooLarge" }));
    const hint = { kind: "sync_hint", clearedTopicId: "话题".repeat(700), renewRelayToken: true } as const;
    expect(() => fitEncryptedInnerPayload(hint)).toThrow(expect.objectContaining({ code: "PayloadTooLarge" }));
  });

  it("accounts for the relay's explicit envelope version when the request omits it", () => {
    for (const record of vectors.cases.filter(item => item.name === "apns-4096" || item.name === "apns-4097")) {
      const { v: _version, ...unversioned } = record.apns.kulo.enc;
      for (const envelope of [unversioned, { ...unversioned, v: undefined }]) {
        const outer = outerFor(record);
        expect(JSON.stringify(buildRelayOuterApnsPayload(outer, envelope))).toBe(JSON.stringify(record.apns));
        expect(estimateRelayApnsBytes(outer, envelope)).toBe(record.apnsBytes);
      }
    }
  });

  it("reserves space for unassigned public IDs while preserving every private routing field", () => {
    const record = vectors.cases.find(item => item.name === "apns-4097")!;
    const inner: InnerAlert = JSON.parse(record.innerJson);
    const { id, cid, ...unassigned } = outerFor(record);
    const fitted = fitEncryptedInnerPayload(inner, unassigned) as InnerAlert;
    expect(fitted).toEqual({ ...inner, b: fitted.b });
    expect(() => buildRelayOuterApnsPayload(unassigned)).toThrow();
    expect(() => estimateRelayApnsBytes(unassigned, record.apns.kulo.enc)).toThrow();
    const aad = { ...record.aad, id, cid: cid.replace(/^hub\./, "blocked.") };
    const envelope = encryptPushInnerPayload(fitted, pushKey, aad);
    expect(estimateRelayApnsBytes({ ...unassigned, ...aad }, envelope)).toBeLessThanOrEqual(4096);
  });
});

type Sent = { ok: true; label: string };
const sent = (label: string): Sent => ({ ok: true, label });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe("per-device APNs dispatch queue", () => {
  it("runs two distinct collapse IDs per device and replaces only the pending copy of a busy ID", async () => {
    const queue = new ApnsDispatchQueue<Sent>();
    const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const started: string[] = [];
    const add = (device: string, cid: string, label: string, gate?: Promise<void>) =>
      queue.enqueue(device, cid, async () => { started.push(label); await gate; return sent(label); });
    const first = add("phone", "same", "first", gates[0]!.promise);
    const old = add("phone", "same", "old");
    const newest = add("phone", "same", "newest");
    const second = add("phone", "other", "second", gates[1]!.promise);
    const third = add("phone", "third", "third", gates[2]!.promise);
    expect(await add("watch", "same", "watch")).toEqual(sent("watch"));
    expect(await old).toEqual({ ok: false, reason: "Superseded" });
    expect(started).toEqual(["first", "second", "watch"]);
    expect(queue.activeCount("phone")).toBe(2);
    expect(queue.pendingCount("phone")).toBe(2);
    gates[1]!.resolve();
    await second;
    await tick();
    expect(started).toEqual(["first", "second", "watch", "third"]);
    gates[0]!.resolve();
    expect(await newest).toEqual(sent("newest"));
    gates[2]!.resolve();
    expect(await Promise.all([first, third])).toEqual([sent("first"), sent("third")]);
    await tick();
    expect(queue.deviceCount).toBe(0);
  });

  it("evicts the oldest of 64 waiting jobs and preserves FIFO for all surviving IDs", async () => {
    const queue = new ApnsDispatchQueue<Sent>();
    const gate = Promise.withResolvers<void>();
    const running = ["busy-a", "busy-b"].map(cid => queue.enqueue("phone", cid, async () => { await gate.promise; return sent(cid); }));
    const started: number[] = [];
    const waiting = Array.from({ length: 65 }, (_, i) =>
      queue.enqueue("phone", "cid-" + i, async () => { started.push(i); return sent(String(i)); }));
    expect(await waiting[0]).toEqual({ ok: false, reason: "QueueFull" });
    expect(queue.pendingCount("phone")).toBe(64);
    expect(started).toEqual([]);
    gate.resolve();
    const results = await Promise.all(waiting.slice(1));
    expect(results).toEqual(Array.from({ length: 64 }, (_, i) => sent(String(i + 1))));
    expect(started).toEqual(Array.from({ length: 64 }, (_, i) => i + 1));
    await Promise.all(running);
    await tick();
    expect(queue.deviceCount).toBe(0);
  });

  it("accepts immediately runnable work at zero pending capacity and rejects invalid limits", async () => {
    for (const limits of [{ maxConcurrentPerDevice: 0 }, { maxPendingPerDevice: -1 }, { maxPendingPerDevice: 0.5 }]) {
      expect(() => new ApnsDispatchQueue(limits)).toThrow(RangeError);
    }
    const queue = new ApnsDispatchQueue<Sent>({ maxConcurrentPerDevice: 1, maxPendingPerDevice: 0 });
    const gate = Promise.withResolvers<Sent>();
    const active = queue.enqueue("phone", "one", () => gate.promise);
    const unused = vi.fn(() => sent("queued"));
    for (const cid of ["one", "two"]) expect(await queue.enqueue("phone", cid, unused)).toEqual({ ok: false, reason: "QueueFull" });
    expect(unused).not.toHaveBeenCalled();
    expect(queue.pendingCount("phone")).toBe(0);
    gate.resolve(sent("first"));
    expect(await active).toEqual(sent("first"));
    expect(await queue.enqueue("phone", "two", () => sent("next"))).toEqual(sent("next"));
    expect(queue.deviceCount).toBe(0);
  });

  it("suppresses pending jobs on discard and shutdown while allowing active deliveries to settle", async () => {
    const queue = new ApnsDispatchQueue<Sent>({ maxConcurrentPerDevice: 1 });
    const gate = Promise.withResolvers<void>();
    const active = ["phone", "watch"].map(id => queue.enqueue(id, "a", async () => { await gate.promise; return sent(id); }));
    const unused = vi.fn(async () => sent("pending"));
    const phone = queue.enqueue("phone", "b", unused);
    const watch = queue.enqueue("watch", "b", unused);
    queue.discardDevice("phone");
    expect(await phone).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(queue.pendingCount("watch")).toBe(1);
    queue.discardAll();
    expect(await watch).toEqual({ ok: false, reason: "DispatchSuppressed" });
    const beforeClose = queue.enqueue("watch", "c", unused);
    queue.close();
    expect(await beforeClose).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(await queue.enqueue("new-device", "new", unused)).toEqual({ ok: false, reason: "DispatchSuppressed" });
    gate.resolve();
    expect(await Promise.all(active)).toEqual([sent("phone"), sent("watch")]);
    expect(unused).not.toHaveBeenCalled();
    await tick();
    expect(queue.deviceCount).toBe(0);
    expect(queue.activeCount("absent")).toBe(0);
    expect(queue.pendingCount("absent")).toBe(0);
  });

  it("serializes re-registration against an active delivery and keeps a replacement in its original FIFO position", async () => {
    const queue = new ApnsDispatchQueue<Sent>({ maxConcurrentPerDevice: 1, maxPendingPerDevice: 2 });
    const gate = Promise.withResolvers<void>();
    const started: string[] = [];
    const add = (cid: string, label: string, wait?: Promise<void>) =>
      queue.enqueue("phone", cid, async () => { started.push(label); await wait; return sent(label); });
    const running = add("same", "running", gate.promise);
    const discarded = add("same", "discarded");
    queue.discardDevice("phone");
    expect(await discarded).toEqual({ ok: false, reason: "DispatchSuppressed" });
    const superseded = add("same", "superseded");
    const later = add("other", "later");
    const replacement = add("same", "replacement");
    expect(await superseded).toEqual({ ok: false, reason: "Superseded" });
    expect(queue.activeCount("phone")).toBe(1);
    expect(queue.pendingCount("phone")).toBe(2);
    expect(started).toEqual(["running"]);
    gate.resolve();
    expect(await Promise.all([running, replacement, later])).toEqual([sent("running"), sent("replacement"), sent("later")]);
    expect(started).toEqual(["running", "replacement", "later"]);
    await tick();
    expect(queue.deviceCount).toBe(0);
  });

  it("continues after thrown or rejected work and logs no device, content, or exception values", async () => {
    const queue = new ApnsDispatchQueue<Sent>();
    const logs = (["warn", "error", "log", "info", "debug"] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
    const error = new Error("private fixture content");
    const device = "fixture-private-device";
    const cid = "fixture-private-collapse";
    const first = queue.enqueue(device, cid, () => { throw error; });
    const second = queue.enqueue(device, cid, async () => { throw error; });
    expect(await Promise.all([first, second])).toEqual(Array(2).fill({ ok: false, reason: "ApnsDispatchFailed" }));
    expect(await queue.enqueue(device, cid, async () => sent("next"))).toEqual(sent("next"));
    const calls = logs.flatMap(log => log.mock.calls);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(args.every(value => typeof value === "string")).toBe(true);
      for (const privateValue of [error.message, device, cid]) expect(args.join(" ")).not.toContain(privateValue);
    }
    await tick();
    expect(queue.deviceCount).toBe(0);
  });
});

const cleanup: Array<() => void | Promise<void>> = [];
const accepted = { ok: true, status: 200, apnsId: "4dde8670-07f4-4a37-b27e-042804a73f65" };
const relayToken = "kpr1.fixture." + Buffer.alloc(48, 1).toString("base64url");
let tlsMaterial: { cert: Buffer; key: Buffer };

afterEach(async () => {
  vi.useRealTimers();
  try {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

function closeServer(server: net.Server): Promise<void> {
  return new Promise(resolve => server.close(() => resolve()));
}

async function listen(server: net.Server, port = 0): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
  });
  return (server.address() as net.AddressInfo).port;
}

type Exchange = { request: http.IncomingMessage; response: http.ServerResponse; body: string };
function reply(response: http.ServerResponse, status: number, body: object | string, headers?: http.OutgoingHttpHeaders) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function relay(handle: (delivery: Exchange, index: number) => void = ({ response }) => reply(response, 200, accepted), port = 0) {
  const deliveries: Exchange[] = [];
  const server = https.createServer(tlsMaterial, (request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; });
    request.once("end", () => {
      const delivery = { request, response, body };
      deliveries.push(delivery);
      handle(delivery, deliveries.length);
    });
  });
  const assigned = await listen(server, port);
  return { origin: "https://127.0.0.1:" + assigned, port: assigned, deliveries };
}

function relayClient(options: ConstructorParameters<typeof ApnsRelaySender>[0] = {}) {
  const client = new ApnsRelaySender({ tlsOptions: { ca: tlsMaterial.cert }, sleep: async () => {}, ...options });
  cleanup.push(() => client.close());
  return client;
}

function requestFor(record: Vector): PushRelaySendRequest {
  const { id: notificationId, cid: collapseIdHash, kid: _kid, kv: _kv, ...attributes } = outerFor(record);
  return { ...attributes, relayToken, notificationId, collapseIdHash, enc: record.apns.kulo.enc };
}

function relayInput(relayOrigin: string, changes: Partial<ApnsRelaySendInput> = {}): ApnsRelaySendInput {
  return { relayOrigin, request: requestFor(vectors.cases[0]!), createdAt: Date.now(), generation: 1, ...changes };
}

function forwardTunnel(socket: Duplex, head: Buffer, port: number) {
  const upstream = net.connect({ host: "127.0.0.1", port }, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy()).once("close", () => upstream.destroy());
}

describe("blind HTTPS relay sender", () => {
  beforeAll(() => {
    const directory = mkdtempSync(path.join(tmpdir(), "kulo-blind-relay-"));
    try {
      const keyFile = path.join(directory, "test.key");
      const cert = execFileSync("openssl", ["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-x509", "-nodes", "-keyout", keyFile, "-days", "1", "-subj", "/CN=localhost",
        "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: ["ignore", "pipe", "ignore"] });
      tlsMaterial = { cert, key: readFileSync(keyFile) };
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  beforeEach(() => { vi.stubEnv("no_proxy", "*"); });

  it("posts only the validated relay request to /v1/push and preserves the APNs 410 receipt", async () => {
    const receipt = { ok: false, status: 410, reason: "Unregistered", apnsId: accepted.apnsId, timestamp: 1_796_000_123_456 };
    const hub = await relay(({ response }, i) => reply(response, i === 1 ? 200 : 410, receipt));
    const sleep = vi.fn(async () => {});
    const client = relayClient({ sleep });
    const input = relayInput(hub.origin, { request: requestFor(vectors.cases.find(item => item.name === "apns-4096")!) });
    for (let i = 0; i < 2; i++) expect(await client.send(input)).toEqual(receipt);
    expect(sleep).not.toHaveBeenCalled();
    expect(hub.deliveries).toHaveLength(2);
    for (const { body, request } of hub.deliveries) {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("/v1/push");
      expect(request.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(request.headers.accept).toBe("application/json");
      expect(JSON.parse(body)).toEqual(input.request);
    }
  });

  it("rejects invalid origins, SOCKS proxies, invalid schemas and the 4097-byte vector before connecting", async () => {
    const unexpected = () => { throw new Error("Unexpected relay connection"); };
    const dials = [vi.spyOn(tls, "connect").mockImplementation(unexpected), vi.spyOn(net, "connect").mockImplementation(unexpected),
      vi.spyOn(http, "request").mockImplementation(unexpected), vi.spyOn(https, "request").mockImplementation(unexpected)];
    const sleep = vi.fn(async () => {});
    const client = relayClient({ sleep });
    const origin = "https://relay.invalid";
    const input = relayInput(origin);
    for (const value of [origin + "/", origin + "?x", origin + "#x", origin + "/v1/push",
      origin.replace("//", "//user@"), origin.replace("https:", "http:"), origin + ":0"]) {
      expect(await client.send({ ...input, relayOrigin: value })).toEqual({ ok: false, reason: "InvalidRelayEndpoint" });
    }
    expect(await client.send({ ...input, proxyUrl: "socks5://127.0.0.1:1080" })).toEqual({ ok: false, reason: "UnsupportedProxyProtocol" });
    expect(await client.send({ ...input, request: { ...input.request, relayToken: "invalid" } }))
      .toEqual({ ok: false, reason: "InvalidRelayRequest" });
    const oversized = vectors.cases.find(item => item.name === "apns-4097")!;
    const request = requestFor(oversized);
    const { v: _version, ...unversioned } = oversized.apns.kulo.enc;
    for (const enc of [oversized.apns.kulo.enc, unversioned, { ...unversioned, v: undefined }]) {
      expect(await client.send({ ...input, request: { ...request, enc } })).toEqual({ ok: false, reason: "PayloadTooLarge" });
    }
    for (const relayOrigin of ["http://outside.invalid", "http://localhost.example.invalid"]) {
      expect(await relayClient({ allowInsecureEndpointForTest: true }).send({ ...input, relayOrigin }))
        .toEqual({ ok: false, reason: "InvalidRelayEndpoint" });
    }
    vi.stubEnv("NODE_ENV", "production");
    for (const bypass of [{ tlsOptions: { ca: tlsMaterial.cert } }, { tlsOptions: {}, endpointOverride: "https://override.invalid" },
      { tlsOptions: {}, allowInsecureEndpointForTest: true }]) {
      expect(await relayClient(bypass).send(input)).toEqual({ ok: false, reason: "InvalidRelayEndpoint" });
    }
    for (const dial of dials) expect(dial).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("rejects an untrusted TLS certificate before posting", async () => {
    const hub = await relay();
    const sleep = vi.fn(async () => {});
    expect(await relayClient({ sleep, tlsOptions: {} }).send(relayInput(hub.origin))).toEqual({ ok: false, reason: "TlsVerificationFailed" });
    expect(hub.deliveries).toHaveLength(0);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("permits an explicitly configured HTTP loopback test endpoint", async () => {
    let requests = 0;
    const server = http.createServer((request, response) => {
      request.resume().once("end", () => { requests++; reply(response, 200, accepted); });
    });
    const endpointOverride = "http://127.0.0.1:" + await listen(server);
    const client = relayClient({ endpointOverride, allowInsecureEndpointForTest: true });
    expect(await client.send(relayInput("https://relay.invalid"))).toEqual(accepted);
    expect(requests).toBe(1);
  });

  it.each(["http", "https"] as const)("authenticates the %s CONNECT tunnel and keeps proxy credentials off the relay", async scheme => {
    const hub = await relay();
    const proxy = scheme === "https" ? https.createServer(tlsMaterial) : http.createServer();
    const tunnels: { authority?: string; host?: string; authorized: boolean }[] = [];
    proxy.on("connect", (req, socket, head) => {
      const authorized = req.headers["proxy-authorization"] === "Basic " + Buffer.from("fixture:test:pass").toString("base64");
      tunnels.push({ authority: req.url, host: req.headers.host, authorized });
      if (!authorized) { socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"); return; }
      forwardTunnel(socket, head, hub.port);
    });
    const port = await listen(proxy);
    const input = relayInput(hub.origin, { proxyUrl: scheme + "://fixture:test%3Apass@127.0.0.1:" + port });
    expect(await relayClient().send(input)).toEqual(accepted);
    expect(await relayClient().send({ ...input, proxyUrl: scheme + "://127.0.0.1:" + port }))
      .toEqual({ ok: false, reason: "ProxyAuthenticationRequired" });
    const authority = "127.0.0.1:" + hub.port;
    expect(tunnels).toEqual([{ authority, host: authority, authorized: true }, { authority, host: authority, authorized: false }]);
    expect(hub.deliveries).toHaveLength(1);
    expect(hub.deliveries[0]!.request.headers["proxy-authorization"]).toBeUndefined();
    expect(JSON.parse(hub.deliveries[0]!.body)).toEqual(input.request);
  });

  it("retries CONNECT 502, 503 and 504 before sending a single upstream POST", async () => {
    const hub = await relay();
    const proxy = http.createServer();
    const errors = [502, 503, 504, 504];
    let attempts = 0;
    proxy.on("connect", (_request, socket, head) => {
      const status = errors[attempts++];
      if (!status) { forwardTunnel(socket, head, hub.port); return; }
      const retry = status === 502 ? "Retry-After: 3\r\n" : "";
      socket.end("HTTP/1.1 " + status + " Temporary Proxy Failure\r\n" + retry + "\r\n");
    });
    const port = await listen(proxy);
    const waits: number[] = [];
    const client = relayClient({ sleep: async ms => { waits.push(ms); } });
    const input = relayInput(hub.origin, { proxyUrl: "http://127.0.0.1:" + port });
    expect(await client.send(input)).toEqual({ ok: false, reason: "ProxyConnectFailed" });
    expect(hub.deliveries).toHaveLength(0);
    expect(await client.send(input)).toEqual(accepted);
    expect(waits).toEqual([3000, 4000, 1000]);
    expect(attempts).toBe(5);
    expect(hub.deliveries).toHaveLength(1);
  });

  it.each([429, 500, 503])("bounds retries for %i and honors both Retry-After and relay retryAfterMs", async status => {
    let now = 1_796_000_000_000;
    const refusal = { ok: false, status, reason: "ServiceUnavailable", apnsId: accepted.apnsId };
    const hub = await relay(({ response }, i) => {
      if (i === 1) reply(response, status, { ok: false, code: "temporarily_busy", retryAfterMs: 6000 }, { "retry-after": "7" });
      else if (i === 2) reply(response, 200, { ...refusal, retryAfterMs: 11_000 },
        { "retry-after": new Date(now + (status === 503 ? 12_000 : 8000)).toUTCString() });
      else reply(response, status, refusal);
    });
    const waits: number[] = [];
    const client = relayClient({ now: () => now, sleep: async ms => { waits.push(ms); now += ms; } });
    expect(await client.send(relayInput(hub.origin, { createdAt: now }))).toEqual(refusal);
    expect(waits).toEqual([7000, status === 503 ? 12_000 : 11_000]);
    expect(hub.deliveries).toHaveLength(3);
    expect(new Set(hub.deliveries.map(d => d.body)).size).toBe(1);
  });

  it.each([429, 500])("uses exponential backoff for %i without a Retry-After hint", async status => {
    const hub = await relay(({ response }, i) => i < 3
      ? reply(response, status, { ok: false, code: "temporarily_busy" }) : reply(response, 200, accepted));
    const waits: number[] = [];
    const client = relayClient({ sleep: async ms => { waits.push(ms); } });
    expect(await client.send(relayInput(hub.origin))).toEqual(accepted);
    expect(waits).toEqual(status === 429 ? [2000, 8000] : [1000, 4000]);
    expect(hub.deliveries).toHaveLength(3);
  });

  it("retains validated errors and marks malformed success or a lost upstream receipt as uncertain", async () => {
    const hub = await relay(({ response }, i) => {
      if (i === 1) reply(response, 400, { ok: false, code: "invalid_relay_token", retryAfterMs: 900 });
      else if (i === 4) reply(response, 502, { ok: false, code: "apns_transport_error" });
      else reply(response, i === 2 ? 400 : 200, "private upstream diagnostic: " + relayToken);
    });
    const input = relayInput(hub.origin);
    const sleep = vi.fn(async () => {});
    const client = relayClient({ sleep });
    expect(await client.send(input)).toEqual({ ok: false, status: 400, reason: "invalid_relay_token", retryAfterMs: 900 });
    expect(await client.send(input)).toEqual({ ok: false, status: 400, reason: "RelayRejected" });
    expect(await client.send(input)).toEqual({ ok: false, status: 200, reason: "RelayRejected", uncertain: true });
    expect(await client.send(input)).toEqual({ ok: false, status: 502, reason: "apns_transport_error", uncertain: true });
    expect(sleep).not.toHaveBeenCalled();
    expect(hub.deliveries).toHaveLength(4);
  });

  it.each([
    { httpStatus: 502, body: { ok: false, status: 502, reason: "ApnsDeliveryUnknown" }, unknown: true },
    { httpStatus: 504, body: { ok: false, status: 504, reason: "ApnsDeliveryUnknown" }, unknown: true },
    { httpStatus: 200, body: { ok: false, status: 502 }, unknown: true },
    { httpStatus: 200, body: { ok: false, status: 504, reason: "ApnsRejected" }, unknown: true },
    { httpStatus: 504, body: { ok: false, status: 504, reason: "UnknownUpstreamReason" }, unknown: true },
    { httpStatus: 503, body: { ok: false, status: 503, reason: "ApnsDeliveryUnknown", retryAfterMs: 1000 }, unknown: true },
    { httpStatus: 502, body: { ok: false, code: "apns_transport_error" }, unknown: true },
    { httpStatus: 504, body: { ok: false, code: "apns_transport_error" }, unknown: true },
    { httpStatus: 502, body: { ok: false, status: 502, reason: "BadDeviceToken" }, unknown: false },
    { httpStatus: 504, body: { ok: false, status: 504, reason: "ServiceUnavailable" }, unknown: false },
    { httpStatus: 400, body: { ok: false, status: 400, reason: "BadDeviceToken" }, unknown: false },
  ])("arbitrates relay HTTP $httpStatus $body with one POST", async ({ httpStatus, body, unknown }) => {
    // A stream pair carries the real TLS and HTTP exchange without opening a listening port.
    const post = vi.fn((request: http.IncomingMessage, response: http.ServerResponse) => {
      request.resume().once("end", () => reply(response, httpStatus, body));
    });
    const server = https.createServer(tlsMaterial, post);
    const connect = tls.connect;
    vi.spyOn(tls, "connect").mockImplementation((options: tls.ConnectionOptions | number) => {
      if (typeof options === "number") throw new Error("Expected relay TLS options");
      const [client, peer] = duplexPair();
      server.emit("connection", peer);
      client.once("close", () => peer.destroy());
      return connect({ ...options, socket: client });
    });
    for (const name of ["KEY_ID", "TEAM_ID", "PRIVATE_KEY_PEM", "PRIVATE_KEY_PATH"]) vi.stubEnv("KULO_APNS_" + name, undefined);
    const stateDir = mkdtempSync(path.join(tmpdir(), "kulo-relay-receipt-"));
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const localVault = new LocalConnectionVault({ stateDir, keyStore: { getOrCreateKey: async () => Buffer.alloc(32, 7) } });
    const connectionManager = { localVault, rememberSecrets: vi.fn(), redact: (text: string) => text };
    const sleep = vi.fn(async () => {});
    const relaySender = relayClient({ endpointOverride: "https://localhost", sleep });
    const send = vi.spyOn(relaySender, "send");
    const apnsRuntime = createApnsRuntime({ stateDir, hubId: "hub", connectionManager, relaySender,
      devices: { enabled: true, isMobilePrincipal: id => id === "phone" }, isHandoverBarrierActive: () => false,
      getCurrentTicketBoard: () => ({ tickets: [] }), listTopics: async () => [],
      getSettings: () => ({ blocks: { presentation: { value: { agentName: "Kulo" } } } }) });
    cleanup.push(() => apnsRuntime.close());
    await apnsRuntime.ready;
    await apnsRuntime.store.saveConfig({ pushRelayEnabled: true });
    await apnsRuntime.store.registerDevice("phone", { apnsToken: "ab".repeat(32), bundleId: "io.kulo.app", environment: "sandbox",
      pushRelay: { origin: apnsRuntime.store.relayStore.relayOrigin, relayToken, expiresAt: Date.now() + 30 * 86_400_000, grantGeneration: 1 },
      e2ee: { kid: "fixture-key", keyVersion: 1, pushKeyB64Url: vectors.pushKeyB64Url } }, { protocolVersion: 2 });

    const privacyTracker = new PushPrivacyTracker({ stateDir });
    const store = new PushChannelsStore({ stateDir, connectionManager });
    const fallback = vi.fn<PushChannelOutboundRequester>(async () => ({ ok: true, status: 200, bodyText: "" }));
    const channelsRuntime = new PushChannelsRuntime({ store, privacy: privacyTracker, requester: fallback,
      getGlobalContentPreview: () => "none", getHubName: () => "Hub", redact: connectionManager.redact, isHandoverBarrierActive: () => false });
    cleanup.push(() => channelsRuntime.close());
    await channelsRuntime.ready;
    await store.createChannel({ type: "webhook", triggerMode: "fallback_when_no_apns", url: "https://fallback.example.test/notify" });
    const coordinator = new PushCoordinator({ apnsRuntime, channelsRuntime, privacyTracker, subscribe: () => () => {},
      broadcastPushConfigUpdated: vi.fn(), isHandoverBarrierActive: () => false });
    cleanup.push(() => coordinator.close());
    const alert: PushAlertInput = { eventId: "receipt", category: "reply_completed", collapseId: "hub.receipt", createdAt: Date.now(),
      destination: { kind: "topic", hubId: "hub", topicId: "topic" } };

    const summary = await coordinator.dispatchAlert(alert);
    expect(summary).toMatchObject({ status: unknown ? "unknown" : "all_failed", attemptedCount: 1, deliveredCount: 0,
      unknownCount: unknown ? 1 : 0, failedCount: unknown ? 0 : 1 });
    const expected = "code" in body ? { ok: false, status: httpStatus, reason: body.code } : body;
    expect(await send.mock.results[0]!.value).toEqual({ ...expected, ...(unknown && { uncertain: true }) });
    expect(await coordinator.dispatchAlert(alert)).toMatchObject({ status: "suppressed", reason: "duplicate" });
    expect(post.mock.calls.map(([request]) => [request.method, request.url])).toEqual([["POST", "/v1/push"]]);
    expect(sleep).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(unknown ? 0 : 1);
  });

  it("accepts a 16 KiB receipt and drops a larger receipt without replaying the written POST", async () => {
    const hub = await relay(({ response }, i) => {
      const json = JSON.stringify(i === 1 ? accepted : { ok: false, status: 503, reason: "ServiceUnavailable" });
      const size = 16 * 1024 + (i === 1 ? 0 : 1);
      reply(response, i === 1 ? 200 : 503, json.padStart(size, " "));
    });
    const sleep = vi.fn(async () => {});
    const client = relayClient({ sleep });
    const input = relayInput(hub.origin);
    expect(await client.send(input)).toEqual(accepted);
    expect(await client.send(input)).toEqual({ ok: false, reason: "RelayRejected", uncertain: true });
    expect(sleep).not.toHaveBeenCalled();
    expect(hub.deliveries).toHaveLength(2);
  });

  it("requires time for another full retry inside the five-minute event lifetime", async () => {
    let now = 1_796_000_000_000;
    const hub = await relay(({ response }) => reply(response, 429, { ok: false, code: "slow_down" }, { "retry-after": "2" }));
    const waits: number[] = [];
    const client = relayClient({ now: () => now, sleep: async ms => { waits.push(ms); now += 300_001; } });
    const send = (age: number) => client.send(relayInput(hub.origin, { createdAt: now - age }));
    expect(await send(300_001)).toEqual({ ok: false, reason: "EventExpired" });
    expect(hub.deliveries).toHaveLength(0);
    expect(await send(299_000)).toEqual({ ok: false, reason: "EventExpired" });
    expect(waits).toEqual([]);
    expect(await send(0)).toEqual({ ok: false, reason: "EventExpired" });
    expect(waits).toEqual([2000]);
    expect(hub.deliveries).toHaveLength(2);
  });

  it.each([
    { status: 403, reason: "InvalidProviderToken" },
    { status: 403, reason: "MissingProviderToken" },
    { status: 503, reason: "provider_circuit_open" },
    { status: 503, reason: "apns_circuit_open" },
  ])("holds the circuit open for 60 seconds after $reason", async ({ status, reason }) => {
    let now = 1_796_000_000_000;
    const sleep = vi.fn(async () => {});
    const body = status === 503 ? { ok: false, code: reason } : { ok: false, status, reason, apnsId: accepted.apnsId };
    const hub = await relay(({ response }, i) => i === 1 ? reply(response, status, body) : reply(response, 200, accepted));
    const client = relayClient({ now: () => now, sleep });
    const send = () => client.send(relayInput(hub.origin, { createdAt: now }));
    expect(await send()).toMatchObject({ ok: false, status, reason });
    now += 59_999;
    expect(await send()).toEqual({ ok: false, reason: "RelayCircuitOpen" });
    expect(hub.deliveries).toHaveLength(1);
    now++;
    expect(await send()).toEqual(accepted);
    expect(sleep).not.toHaveBeenCalled();
    expect(hub.deliveries).toHaveLength(2);
  });

  it("clears a provider circuit on credentials rotation and fences the stale generation", async () => {
    const hub = await relay(({ response }, i) => i === 1
      ? reply(response, 403, { ok: false, status: 403, reason: "InvalidProviderToken" }) : reply(response, 200, accepted));
    const client = relayClient();
    const input = relayInput(hub.origin);
    expect(await client.send(input)).toMatchObject({ status: 403, reason: "InvalidProviderToken" });
    expect(await client.send(input)).toEqual({ ok: false, reason: "RelayCircuitOpen" });
    client.rotate(2);
    expect(await client.send(input)).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(await client.send({ ...input, generation: 2 })).toEqual(accepted);
    expect(hub.deliveries).toHaveLength(2);
  });

  it("rechecks shouldSend before connecting and when a retry wakes", async () => {
    const hub = await relay(({ response }) => reply(response, 500, { ok: false, code: "temporarily_busy" }));
    let allowed = false;
    const sleep = vi.fn(async () => { allowed = false; });
    const client = relayClient({ sleep });
    const input = relayInput(hub.origin, { shouldSend: () => allowed });
    expect(await client.send(input)).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(hub.deliveries).toHaveLength(0);
    allowed = true;
    expect(await client.send(input)).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(sleep).toHaveBeenCalledOnce();
    expect(hub.deliveries).toHaveLength(1);
  });

  it.each(["rotate", "close"] as const)("cancels an outstanding POST on %s without retrying it", async action => {
    const arrived = Promise.withResolvers<void>();
    const hub = await relay(({ response }, i) => i === 1 ? arrived.resolve() : reply(response, 200, accepted));
    const sleep = vi.fn(async () => {});
    const client = relayClient({ sleep });
    const input = relayInput(hub.origin);
    const pending = client.send(input);
    await arrived.promise;
    if (action === "rotate") client.rotate(2);
    else client.close();
    expect(await pending).toEqual({ ok: false, reason: "DispatchSuppressed", uncertain: true });
    expect(await client.send(input)).toEqual({ ok: false, reason: "DispatchSuppressed" });
    expect(hub.deliveries).toHaveLength(1);
    if (action === "rotate") expect(await client.send({ ...input, generation: 2 })).toEqual(accepted);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(["timeout", "disconnect", "interrupted response"] as const)("does not repeat the written POST after %s", async fault => {
    const arrived = Promise.withResolvers<void>();
    const hub = await relay(({ response }) => {
      arrived.resolve();
      if (fault === "disconnect") response.destroy();
      if (fault === "interrupted response") {
        response.writeHead(200, { "content-type": "application/json", "content-length": "128" });
        response.write('{"ok":', () => setImmediate(() => response.destroy()));
      }
    });
    const sleep = vi.fn(async () => {});
    const client = relayClient({ ioTimeoutMs: 10_000, sleep });
    if (fault === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = client.send(relayInput(hub.origin));
    await arrived.promise;
    if (fault === "timeout") await vi.advanceTimersByTimeAsync(10_001);
    expect(await pending).toEqual({ ok: false, reason: fault === "timeout" ? "RelayRequestTimeout" : "RelayConnectionClosed", uncertain: true });
    expect(hub.deliveries).toHaveLength(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each(["timeout", "disconnect"] as const)("retries a TLS handshake %s before the POST is written", async fault => {
    const arrived = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    let connections = 0;
    const port = await listen(net.createServer(socket => {
      arrived[connections++]?.resolve();
      if (fault === "disconnect") socket.destroy();
    }));
    const waits: number[] = [];
    const client = relayClient({ ioTimeoutMs: 10_000, sleep: async ms => { waits.push(ms); } });
    if (fault === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = client.send(relayInput("https://127.0.0.1:" + port));
    if (fault === "timeout") {
      for (const attempt of arrived) { await attempt.promise; await vi.advanceTimersByTimeAsync(10_001); }
    }
    expect(await pending).toEqual({ ok: false, reason: fault === "timeout" ? "RelayRequestTimeout" : "RelayConnectionClosed" });
    expect(waits).toEqual([1000, 4000]);
    expect(connections).toBe(3);
  });

  it("retries a refused connection before any body can be written", async () => {
    const reservation = net.createServer();
    const port = await listen(reservation);
    await closeServer(reservation);
    const waits: number[] = [];
    let delivered = 0;
    const client = relayClient({ sleep: async ms => {
      waits.push(ms);
      await relay(({ response }) => { delivered++; reply(response, 200, accepted); }, port);
    } });
    expect(await client.send(relayInput("https://127.0.0.1:" + port))).toEqual(accepted);
    expect(waits).toEqual([1000]);
    expect(delivered).toBe(1);
  });
});
