import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import type WebSocket from "ws";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openProcess, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { createPinnedWebSocket, EnvManager, pinnedFetch, PublicIngressManager, readClusterMembership, startDevicePeer } from "@kulo/env";
import { RelayServer } from "../packages/env/src/relay-server.js";
import { createStandbyHostBridge, resolveClusterPaths } from "@kulo/hub";
import { applyReplicaForPromotion } from "../packages/hub/src/cluster-lifecycle.js";
import * as P from "@kulo/protocol";
import * as R from "@kulo/push-relay";
import {
  PushE2eeEnvelopeSchema, PushE2eeInnerPayloadSchema, PushE2eeVectorsSchema, PushRelayCollapseIdSchema,
  fitsApnsPayloadBudget, parseDeviceJoinInput, type ClusterTopology, type DeviceInterconnectionView,
  type DeviceInvitation, type DevicePeerConfig, type EnvToHubControlMessage, type HubToEnvControlMessage,
  type MobileConnectionMetadata, type MobileInvitation, type MobileInvitationData, type MobilePairingProfile,
  type MobilePublicProfile, type NodePublicAccessConfig, type PushE2eeInnerPayload, type PushE2eeVectors,
  type PushRelaySendRequest,
} from "@kulo/protocol";
import { createPeerEndpointSelector } from "../packages/env/src/endpoint-selector.js";
import { localPeerProxyToken, readPeerConfig, savePeerConfig } from "../packages/env/src/peer-config.js";
import { claimDevicePeer, DevicePeerInUseError, discoverDevicePeer } from "../packages/env/src/peer-runtime-owner.js";
import { ApnsDispatchQueue } from "../packages/hub/src/apns-runtime.js";
import {
  blindCollapseId, buildPushE2eeAad, buildRelayOuterApnsPayload as outerApns, decodePushE2eeKey,
  decryptPushInnerJson as decJson, decryptPushInnerPayload as decInner, encryptPushInnerPayload as encInner,
  estimateRelayApnsBytes as estBytes, fitEncryptedInnerPayload as fitInner, randomBlindCollapseId,
} from "../packages/hub/src/apns-e2ee.js";
import { ApnsRelaySender, type ApnsRelaySendInput } from "../packages/hub/src/apns-relay-sender.js";
import type { PushAlertInput } from "../packages/hub/src/apns-runtime.js";
import { buildDemotedPeerConfig, ensureStandbyTlsIdentity, resolveClusterTlsIdentityFile } from "../packages/hub/src/cluster-tls-identity.js";
import type { DeviceState, StoredDevice } from "../packages/hub/src/device-cluster-state.js";
import { DeviceInterconnectionManager } from "../packages/hub/src/devices.js";
import { orderedCandidates } from "../packages/hub/src/public-endpoint-candidates.js";
import { PushChannelsRuntime, type PushChannelOutboundRequester } from "../packages/hub/src/push-channels-runtime.js";
import { PushChannelsStore } from "../packages/hub/src/push-channels-runtime.js";
import { PushCoordinator } from "../packages/hub/src/push-wiring.js";
import { makePeerConfig, MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { listenServer } from "./helpers/net-ws-harness.js";
import { createNativePushFixture } from "./helpers/push-harness.js";
import {
  createDeferred as gate, readJson, registerCleanup, TINY_PNG, useTempDir, withSqliteDb, writeJson as wrJson,
} from "./helpers/temp-env.js";

const vecs: PushE2eeVectors = JSON.parse(fs.readFileSync(new URL("../packages/protocol/fixtures/push-e2ee-vectors.json", import.meta.url), "utf8"));
PushE2eeVectorsSchema.parse(vecs);
const pushKey = Buffer.from(vecs.pushKeyB64Url, "base64url");
type Vec = PushE2eeVectors["cases"][number];
type Alert = Exclude<PushE2eeInnerPayload, { kind: "sync_hint" }>;
type Sent = { ok: true; label: string };
type Ex = { req: http.IncomingMessage; res: http.ServerResponse; body: string };
type HPaths = ReturnType<typeof resolveClusterPaths>;
type Contract<T = unknown> = readonly [
  { parse(x: unknown): T; safeParse(x: unknown): { success: boolean } },
  (x: unknown) => R.PushRelayValidation<T>,
];

const sent = (label: string): Sent => ({ ok: true, label });
const fail = (reason: string, extra: Record<string, unknown> = {}) => ({ ok: false, reason, ...extra });
const tick = () => new Promise<void>((r) => setImmediate(r));
const ok200 = { ok: true, status: 200, apnsId: "4dde8670-07f4-4a37-b27e-042804a73f65" };
const rTok = "kpr1.fixture." + Buffer.alloc(48, 1).toString("base64url");
const connFile = process.env.KULO_CONNECTOR_PATH?.trim() ?? fileURLToPath(
  new URL(`../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url),
);
const withConn = it.skipIf(!fs.existsSync(connFile));
const j = path.join;
const sha = (d: string | Buffer) => createHash("sha256").update(d).digest("hex");
let tlsMat: { cert: Buffer; key: Buffer };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const vec = (n: string) => vecs.cases.find((c) => c.name === n)!;
const errCode = (fn: () => unknown, code: string) => expect(fn).toThrow(expect.objectContaining({ code }));
const sendEq = async (c: ApnsRelaySender, i: ApnsRelaySendInput, e: unknown) => expect(await c.send(i)).toEqual(e);
const closeSrv = (s: net.Server) => new Promise<void>((r) => s.close(() => r()));
const outerFor = ({ aad, apns: { aps } }: Vec) =>
  !("alert" in aps)
    ? { ...aad, pushType: "e2ee_background" as const }
    : {
        ...aad, pushType: "e2ee_alert" as const,
        locale: (aps.alert.body === "你有一条新通知。" ? "zh" : "en") as "zh" | "en",
        category: aps.category, urgent: aps["interruption-level"] === "time-sensitive", badge: aps.badge,
      };
const flip = (enc: string) => {
  const b = Buffer.from(enc, "base64url");
  b[0] = b[0]! ^ 1;
  return b.toString("base64url");
};

function reply(res: http.ServerResponse, status: number, body: object | string, headers?: http.OutgoingHttpHeaders) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function relay(handle: (ex: Ex, i: number) => void = ({ res }) => reply(res, 200, ok200), port = 0) {
  const deliveries: Ex[] = [];
  const srv = https.createServer(tlsMat, (req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (c: string) => {
      body += c;
    });
    req.once("end", () => {
      const ex = { req, res, body };
      deliveries.push(ex);
      handle(ex, deliveries.length);
    });
  });
  const assigned = await listenServer(srv, port);
  return { origin: `https://127.0.0.1:${assigned}`, port: assigned, deliveries };
}

function relayCli(opts: ConstructorParameters<typeof ApnsRelaySender>[0] = {}) {
  const c = new ApnsRelaySender({ tlsOptions: { ca: tlsMat.cert }, sleep: async () => {}, ...opts });
  registerCleanup(() => c.close());
  return c;
}
const recSleep = (w: number[], extra?: (ms: number) => Promise<void> | void) => async (ms: number) => {
  w.push(ms);
  await extra?.(ms);
};
const reqFor = (rec: Vec): PushRelaySendRequest => {
  const { id: notificationId, cid: collapseIdHash, kid: _k, kv: _v, ...attrs } = outerFor(rec);
  return { ...attrs, relayToken: rTok, notificationId, collapseIdHash, enc: rec.apns.kulo.enc };
};
const rIn = (relayOrigin: string, ch: Partial<ApnsRelaySendInput> = {}): ApnsRelaySendInput => ({
  relayOrigin, request: reqFor(vecs.cases[0]!), createdAt: Date.now(), generation: 1, ...ch,
});
function fwdTunnel(sock: Duplex, head: Buffer, port: number) {
  const up = net.connect({ host: "127.0.0.1", port }, () => {
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) up.write(head);
    up.pipe(sock).pipe(up);
  });
  up.on("error", () => sock.destroy());
  sock.on("error", () => up.destroy()).once("close", () => up.destroy());
}

describe("blind APNs envelopes & dispatch queue", () => {
  it("verifies collapse vectors, keys, projection, tamper/AAD, trimming, 4097 fit", async () => {
    expect(vecs.collapseCases).toHaveLength(5);
    for (const c of vecs.collapseCases) expect(await blindCollapseId(c.kind, c.rawId, pushKey)).toBe(c.expected);
    for (const kind of ["hub", "blocked"] as const) {
      const ids = Array.from({ length: 10 }, () => randomBlindCollapseId(kind));
      expect(new Set(ids).size).toBe(10);
      expect(ids.every((id) => id.startsWith(kind + ".h.") && PushRelayCollapseIdSchema.safeParse(id).success)).toBe(true);
    }
    expect(vecs.cases.map((c) => c.name)).toEqual([
      "alert-english", "alert-chinese-emoji-escapes", "background-sync-hint",
      "inner-2683", "inner-2685", "apns-4095", "apns-4096", "apns-4097",
    ]);
    expect(vecs.aadTamperCases).toHaveLength(4);
    expect(decodePushE2eeKey(vecs.pushKeyB64Url)).toEqual(pushKey);
    expect(decodePushE2eeKey(Uint8Array.from(pushKey))).toEqual(pushKey);
    const noncanon = vecs.pushKeyB64Url.slice(0, -1) + "9";
    expect(Buffer.from(noncanon, "base64url")).toEqual(pushKey);
    for (const bad of [noncanon, vecs.pushKeyB64Url + "=", Buffer.alloc(31), Buffer.alloc(33)]) {
      errCode(() => decodePushE2eeKey(bad), "InvalidPushKey");
    }

    const { apns: { kulo: { enc } }, aad, innerJson } = vecs.cases[0]!;
    const seal = (bytes: Buffer) => {
      const c = createCipheriv("aes-256-gcm", pushKey, Buffer.from(enc.iv, "base64url"));
      c.setAAD(buildPushE2eeAad(aad));
      return { ...enc, ct: Buffer.concat([c.update(bytes), c.final(), c.getAuthTag()]).toString("base64url") };
    };
    const badJson = '{"kind":"sync_hint","badge":-1}';
    const badEnv = seal(Buffer.from(badJson));
    expect(decJson(badEnv, pushKey, aad)).toBe(badJson);
    errCode(() => decInner(badEnv, pushKey, aad), "InvalidPushInnerPayload");
    expect(() => decJson(seal(Buffer.from([0xc3, 0x28])), pushKey, aad)).toThrow();

    for (const item of vecs.cases.slice(0, 3)) {
      const { aps, kulo: { v, id, cid } } = item.apns;
      expect(outerApns(outerFor(item))).toEqual({ aps: "alert" in aps ? { ...aps, "mutable-content": 0 } : aps, kulo: { v, id, cid } });
    }
    for (const bad of [{ ...enc, alg: "A128GCM" }, { ...enc, iv: Buffer.alloc(13).toString("base64url") }, { ...enc, ct: Buffer.alloc(15).toString("base64url") }]) {
      errCode(() => decJson(bad as typeof enc, pushKey, aad), "InvalidPushEnvelope");
    }
    const sealed = Buffer.from(enc.ct, "base64url");
    sealed[sealed.length - 1] = sealed[sealed.length - 1]! ^ 1;
    errCode(() => decInner({ ...enc, ct: sealed.toString("base64url") }, pushKey, aad), "PushAuthenticationFailed");
    errCode(() => decInner(enc, Buffer.alloc(32), aad), "PushAuthenticationFailed");

    for (const t of vecs.aadTamperCases) {
      const v = vec(t.caseName);
      expect(() => decInner(v.apns.kulo.enc, pushKey, t.aad)).toThrow();
      errCode(() => decJson({ ...v.apns.kulo.enc, kid: t.aad.kid, kv: t.aad.kv }, pushKey, t.aad), "PushAuthenticationFailed");
    }
    for (const mut of [{ kid: enc.kid + "x" }, { kv: enc.kv + 1 }, { iv: flip(enc.iv) }, { ct: flip(enc.ct) }]) {
      expect(() => decJson({ ...enc, ...mut }, pushKey, aad)).toThrow();
    }
    const spaced = " " + innerJson + "\n";
    const [e1, e2] = [encInner(spaced, vecs.pushKeyB64Url, aad), encInner(spaced, vecs.pushKeyB64Url, aad)];
    expect(e1.iv).not.toBe(e2.iv);
    expect(decJson(e1, pushKey, aad)).toBe(spaced);
    expect(() => encInner(innerJson, pushKey.subarray(1), aad)).toThrow();
    expect(() => encInner(innerJson, pushKey, aad, Buffer.alloc(11))).toThrow();

    const em = vec("alert-chinese-emoji-escapes");
    const fields = ["b", "st", "t"] as const;
    for (const f of fields) {
      const inner: Alert = JSON.parse(em.innerJson);
      const text = 'Read 报告🧭"\\\n'.repeat(500);
      inner[f] = text;
      const orig = structuredClone(inner);
      const outer = outerFor(em);
      const fit = fitInner(inner, outer) as Alert;
      expect(inner).toEqual(orig);
      expect({ hubId: fit.hubId, dst: fit.dst, th: fit.th }).toEqual({ hubId: inner.hubId, dst: inner.dst, th: inner.th });
      for (const n of fields.slice(0, fields.indexOf(f))) expect(Array.from(fit[n] ?? "").length).toBeLessThanOrEqual(1);
      for (const n of fields.slice(fields.indexOf(f) + 1)) expect(fit[n]).toBe(inner[n]);
      expect(fit[f]!.endsWith("…")).toBe(true);
      const pref = fit[f]!.slice(0, -1);
      expect(pref.length > 0 && pref.length < text.length && text.startsWith(pref)).toBe(true);
      expect(pref).not.toMatch(/\p{Surrogate}/u);
      expect(PushE2eeInnerPayloadSchema.safeParse(fit).success).toBe(true);
      expect(fitsApnsPayloadBudget(outerApns(outer, encInner(fit, pushKey, em.aad)))).toBe(true);
    }

    const r4097 = vec("apns-4097");
    const in4097: Alert = JSON.parse(r4097.innerJson);
    const out4097 = outerFor(r4097);
    const fit4097 = fitInner(in4097, out4097) as Alert;
    expect(fit4097).toEqual({ ...in4097, b: fit4097.b });
    expect(fit4097.b).not.toBe(in4097.b);
    const env4097 = encInner(fit4097, pushKey, r4097.aad, r4097.apns.kulo.enc.iv);
    expect(estBytes(out4097, env4097)).toBeLessThanOrEqual(4096);
    expect(fitsApnsPayloadBudget(outerApns(out4097, env4097))).toBe(true);
    errCode(() => fitInner({ ...in4097, t: "", b: "", st: "", th: "路线".repeat(1400) }, out4097), "PayloadTooLarge");
    errCode(() => fitInner({ kind: "sync_hint", clearedTopicId: "话题".repeat(700), renewRelayToken: true }), "PayloadTooLarge");

    for (const rec of [vec("apns-4096"), r4097]) {
      const { v: _v, ...unv } = rec.apns.kulo.enc;
      for (const e of [unv, { ...unv, v: undefined }]) {
        expect(JSON.stringify(outerApns(outerFor(rec), e))).toBe(JSON.stringify(rec.apns));
        expect(estBytes(outerFor(rec), e)).toBe(rec.apnsBytes);
      }
    }
    const { id, cid, ...unass } = out4097;
    const fitUn = fitInner(in4097, unass) as Alert;
    expect(fitUn).toEqual({ ...in4097, b: fitUn.b });
    expect(() => outerApns(unass)).toThrow();
    expect(() => estBytes(unass, r4097.apns.kulo.enc)).toThrow();
    const aadUn = { ...r4097.aad, id, cid: cid.replace(/^hub\./, "blocked.") };
    expect(estBytes({ ...unass, ...aadUn }, encInner(fitUn, pushKey, aadUn))).toBeLessThanOrEqual(4096);
  });

  it.each(vecs.cases)("matches AES-GCM, projection & budgets of $name", (v) => {
    const { aad, innerJson, apns } = v;
    const { enc } = apns.kulo;
    const inner = JSON.parse(innerJson);
    const aadB = buildPushE2eeAad(aad);
    expect(Buffer.from(aadB).toString("hex")).toBe(v.aadHex);
    const c = createCipheriv("aes-256-gcm", pushKey, Buffer.from(enc.iv, "base64url"));
    c.setAAD(aadB);
    const ct = Buffer.concat([c.update(innerJson, "utf8"), c.final(), c.getAuthTag()]);
    expect(c.getAuthTag().toString("hex")).toBe(v.tagHex);
    expect(ct.toString("base64url")).toBe(enc.ct);
    const outer = outerFor(v);
    const payload = outerApns(outer, enc);
    expect(Buffer.from(JSON.stringify(payload))).toEqual(Buffer.from(JSON.stringify(apns)));
    expect({
      innerBytes: Buffer.byteLength(innerJson), ctBytes: ct.byteLength, ctChars: enc.ct.length,
      apnsBytes: Buffer.byteLength(JSON.stringify(payload)), fitsApns: fitsApnsPayloadBudget(payload),
      fitsInner: PushE2eeInnerPayloadSchema.safeParse(inner).success,
      fitsEnvelope: PushE2eeEnvelopeSchema.safeParse(enc).success,
    }).toEqual({
      innerBytes: v.innerBytes, ctBytes: v.ctBytes, ctChars: v.ctChars, apnsBytes: v.apnsBytes,
      fitsApns: v.fitsApns, fitsInner: v.fitsInner, fitsEnvelope: v.fitsEnvelope,
    });
    expect(estBytes(outer, enc)).toBe(v.apnsBytes);
    expect([P.apnsPayloadByteLength(apns), R.fitsApnsPayloadBudget(apns)]).toEqual([v.apnsBytes, v.fitsApns]);
    const wire = reqFor(v);
    if (v.fitsInner && v.fitsEnvelope) {
      expect(encInner(innerJson, pushKey, aad, enc.iv)).toEqual(enc);
      expect(decJson(enc, pushKey, aad)).toBe(innerJson);
      expect(decInner(enc, pushKey, aad)).toEqual(inner);
      if (v.fitsApns) expect(JSON.stringify(fitInner(inner, outer))).toBe(innerJson);
    } else {
      errCode(() => encInner(innerJson, pushKey, aad, enc.iv), "PayloadTooLarge");
      expect(() => decJson(enc, pushKey, aad)).toThrow();
    }
    if (!v.fitsEnvelope) {
      expect([R.validatePushRelayEncryptedEnvelope(enc).ok, R.validatePushRelaySendRequest(wire).ok]).toEqual([false, false]);
      expect(() => R.buildApnsPushPayload(wire)).toThrow(/^invalid_request$/);
    } else {
      expect(R.validatePushRelayEncryptedEnvelope(enc)).toStrictEqual({ ok: true, value: enc });
      const parsed = R.validatePushRelaySendRequest(wire);
      expect(parsed.ok).toBe(true);
      if (!v.fitsApns) expect(() => R.buildApnsPushPayload(wire)).toThrow(/^payload_too_large$/);
      else expect(Buffer.from(JSON.stringify(R.buildApnsPushPayload(wire)), "utf8")).toEqual(Buffer.from(JSON.stringify(apns), "utf8"));
    }
  });

  it("enforces Hub/relay wire contract agreement, invalid vector rejection, and Apache-2.0 package contract", async () => {
    const C = {
      send: [P.PushRelaySendRequestSchema, R.validatePushRelaySendRequest],
      enc: [P.PushE2eeEnvelopeSchema, R.validatePushRelayEncryptedEnvelope],
      res: [P.PushRelaySendResponseSchema, R.validatePushRelaySendResponse],
      attest: [P.PushRelayAttestRequestSchema, R.validatePushRelayAttestRequest],
      assert: [P.PushRelayAssertRequestSchema, R.validatePushRelayAssertRequest],
      attRes: [P.PushRelayAttestResponseSchema, R.validatePushRelayAttestResponse],
      asrRes: [P.PushRelayAssertResponseSchema, R.validatePushRelayAssertResponse],
      revoke: [P.PushRelayRevokeRequestSchema, R.validatePushRelayRevokeRequest],
      revRes: [P.PushRelayRevokeResponseSchema, R.validatePushRelayRevokeResponse],
      err: [P.PushRelayErrorResponseSchema, R.validatePushRelayErrorResponse],
    } as const;
    const b64u = (n: number, f = 0) => Buffer.alloc(n, f).toString("base64url");
    const clone = (x: unknown) => JSON.parse(JSON.stringify(x));
    const roundTrip = <T>([s, v]: Contract<T>, w: unknown): T => {
      expect(v(clone(s.parse(w)))).toStrictEqual({ ok: true, value: w });
      const out = v(w);
      if (!out.ok) throw new Error(JSON.stringify(out.error));
      expect(s.parse(clone(out.value))).toStrictEqual(w);
      return out.value;
    };
    const rejectBoth = ([s, v]: Contract, w: unknown) => expect([s.safeParse(w).success, v(w).ok]).toEqual([false, false]);
    const tok = `kpr1.fixture.${b64u(29, 0xfb)}`;
    const cid0 = `hub.h.${"89abcdef".repeat(6)}`;
    const nid0 = "BDA2CF10-B3F1-4F68-B789-4BB531DC7454";
    const base = { relayToken: tok, collapseIdHash: cid0, notificationId: nid0 };
    const bg = { ...base, pushType: "e2ee_background" } as const;
    const al = { ...base, pushType: "e2ee_alert", locale: "zh", urgent: true, category: "KULO_PROACTIVE_PUSH" } as const;
    const env = { alg: "A256GCM", kid: "fixture_key-1", kv: 1, iv: b64u(12, 0xfb), ct: b64u(16) } as const;
    const grant = { relayToken: tok, expiresAt: 1_900_000_000_123, grantGeneration: 3 };
    const keyId = Buffer.alloc(32, 0xfb).toString("base64");
    const regs = [
      { challenge: b64u(16, 0xfb), kind: "device", env: "sandbox", platform: "ios", bundleId: "io.kulo.app", apnsToken: "fe".repeat(32) },
      { challenge: b64u(128, 0xff), kind: "device", env: "production", platform: "watchos", bundleId: "io.kulo.app.watchkitapp", apnsToken: "10".repeat(128) },
    ] as const;
    const proof = Buffer.from([251, 255]).toString("base64url");
    const okR = { ok: true, status: 200, apnsId: "ab807856-8f8e-1423-1544-001122334455" };
    const unreg = { ...okR, ok: false, status: 410, reason: "Unregistered", timestamp: 1_800_000_000_137 };
    const validMsgs: Array<[Contract, object]> = [
      [C.enc, env], [C.send, al], [C.send, { ...al, enc: env, badge: 0, expiration: 0 }],
      [C.send, bg], [C.send, { ...bg, enc: { ...env, v: 1 }, expiration: 1_800_000_017 }],
      [C.res, okR], [C.res, unreg], [C.res, { ok: false, status: 429, reason: "TooManyRequests", retryAfterMs: 2500 }],
      [C.attRes, grant], [C.asrRes, grant], [C.revoke, { relayToken: tok }],
      [C.revRes, { ok: true }], [C.err, { ok: false, code: "rate_limited", retryAfterMs: 3500 }],
      ...regs.flatMap((d): Array<[Contract, object]> => [
        [C.attest, { ...d, keyId, attestationObject: proof }], [C.assert, { ...d, keyId, assertion: proof }],
      ]),
    ];
    for (const [c, w] of validMsgs) {
      roundTrip(c, w);
      rejectBoth(c, { ...w, topicId: "private-topic" });
    }
    for (const d of regs) {
      const exp = Buffer.from(["kulo.app-attest.v1", d.challenge, "device", d.env, d.platform, d.bundleId, d.apnsToken].join("\0"), "utf8");
      const p = P.PushRelayClientDataSchema.parse(d);
      expect([Buffer.from(P.buildPushRelayClientData(p)), Buffer.from(R.buildCanonicalClientData(p))]).toEqual([exp, exp]);
    }
    for (const len of [1, 65_536]) {
      roundTrip(C.attest, { ...regs[0], keyId, attestationObject: b64u(len, 0xfb) });
      roundTrip(C.assert, { ...regs[0], keyId, assertion: b64u(len, 0xfb) });
    }
    roundTrip(C.revoke, { relayToken: `kpr1.${"k".repeat(64)}.${b64u(4096)}` });
    const kulo = { v: 2, id: nid0, cid: cid0 };
    for (const [locale, body] of [["zh", "你有一条新通知。"], ["en", "You have a new notification."]] as const) {
      expect(R.buildApnsPushPayload(roundTrip(C.send, { ...al, locale, urgent: false }))).toStrictEqual({
        aps: { alert: { title: "Kulo", body }, category: al.category, sound: "default", "interruption-level": "active", "mutable-content": 0 },
        kulo,
      });
    }
    expect(R.buildApnsPushPayload(roundTrip(C.send, bg))).toStrictEqual({ aps: { "content-available": 1 }, kulo });
    const sealed = b64u(29);
    for (const w of [
      null, [], base, { ...bg, pushType: "liveactivity" }, { ...al, title: "p" }, { ...al, body: "p" },
      { ...bg, clearedTopicId: "t" }, { ...bg, badge: 1 }, { ...bg, pushType: "e2ee_alert" }, { ...al, locale: "de" },
      { ...al, urgent: 1 }, { ...al, category: "CUSTOM" }, { ...al, badge: 100 }, { ...al, badge: -1 },
      { ...al, badge: 0.5 }, { ...bg, expiration: -1 }, { ...bg, expiration: Number.MAX_SAFE_INTEGER + 1 },
      { ...bg, collapseIdHash: "hub.topic-123" }, { ...bg, collapseIdHash: `hub.h.${"AB".repeat(24)}` },
      { ...bg, collapseIdHash: cid0.slice(0, -1) }, { ...bg, notificationId: "notification-1" },
      { ...bg, notificationId: "BDA2CF10-B3F1-7F68-B789-4BB531DC7454" },
      { ...bg, notificationId: "BDA2CF10-B3F1-4F68-7789-4BB531DC7454" }, { ...al, relayToken: "invalid" },
    ]) rejectBoth(C.send, w);
    for (const f of [
      { b: "p" }, { pushKey: "p" }, { v: 2 }, { alg: "A128GCM" }, { kid: "" }, { kid: "a".repeat(129) },
      { kv: 0 }, { kv: 1.5 }, { iv: b64u(11) }, { iv: `${env.iv}=` }, { ct: b64u(15) },
      { ct: `${"A".repeat(21)}B` }, { ct: "A".repeat(25) }, { ct: `${env.ct}==` }, { ct: b64u(2701) },
    ]) {
      const bad = { ...env, ...f };
      for (const [c, w] of [[C.enc, bad], [C.send, { ...al, enc: bad }], [C.send, { ...bg, enc: bad }]] as const) rejectBoth(c, w);
    }
    for (const f of [
      { kind: "liveactivity" }, { env: "development" }, { platform: "other" }, { bundleId: "io.kulo.app.watchkitapp" },
      { bundleId: "other.app" }, { apnsToken: "AF".repeat(32) }, { apnsToken: "af".repeat(31) }, { apnsToken: "af".repeat(129) },
      { apnsToken: "a".repeat(65) }, { apnsToken: "xy".repeat(32) }, { challenge: b64u(15) }, { challenge: b64u(129) },
      { challenge: `${"A".repeat(21)}B` }, { keyId: keyId.slice(0, -1) }, { keyId: `${"A".repeat(42)}B=` }, { keyId: `${b64u(32, 0xfb)}=` },
    ]) {
      rejectBoth(C.attest, { ...regs[0], keyId, ...f, attestationObject: proof });
      rejectBoth(C.assert, { ...regs[0], keyId, ...f, assertion: proof });
    }
    const w1 = { ...regs[1], keyId };
    for (const [c, p] of [
      [C.attest, { ...w1, bundleId: "io.kulo.app", attestationObject: proof }],
      [C.assert, { ...w1, bundleId: "io.kulo.app", assertion: proof }],
      [C.attest, { ...w1, assertion: proof }], [C.assert, { ...w1, attestationObject: proof }],
      [C.res, { ...okR, ok: false }], [C.res, { ...unreg, ok: true }], [C.revoke, {}], [C.revRes, { ok: false }],
    ] as const) rejectBoth(c, p);
    for (const bad of ["", "_x", "/w==", b64u(65_537)]) {
      rejectBoth(C.attest, { ...regs[0], keyId, attestationObject: bad });
      rejectBoth(C.assert, { ...regs[0], keyId, assertion: bad });
    }
    for (const bad of [
      `kpr2.seal.${sealed}`, `kpr1..${sealed}`, `kpr1.${"k".repeat(65)}.${sealed}`, `${tok}.extra`,
      `kpr1.seal.${b64u(28)}`, `kpr1.seal.${b64u(4097)}`, `kpr1.seal.${sealed}=`, `kpr1.seal.${sealed.slice(0, -1)}B`,
    ]) {
      for (const [c, p] of [[C.send, { ...bg, relayToken: bad }], [C.revoke, { relayToken: bad }], [C.attRes, { ...grant, relayToken: bad }], [C.asrRes, { ...grant, relayToken: bad }]] as const) {
        rejectBoth(c, p);
      }
    }
    for (const f of [{ status: 99 }, { status: 600 }, { status: 199.5 }, { apnsId: "not-an-apple-id" }, { reason: "arbitrary reason text" }, { timestamp: -1 }, { retryAfterMs: 0.5 }]) {
      rejectBoth(C.res, { ...unreg, ...f });
    }
    for (const c of [C.attRes, C.asrRes]) {
      for (const f of [{ expiresAt: -1 }, { grantGeneration: 0 }]) rejectBoth(c, { ...grant, ...f });
    }
    for (const f of [{ ok: true }, { code: "BadRequest" }, { code: "a".repeat(65) }, { retryAfterMs: -1 }]) {
      rejectBoth(C.err, { ok: false, code: "bad_request", ...f });
    }
    expect([
      P.MAX_RELAY_INNER_PLAINTEXT_BYTES, P.MAX_RELAY_ENC_CT_B64URL_CHARS,
      P.MAX_RELAY_ENC_CT_DECODED_BYTES, R.MAX_RELAY_ENC_CT_DECODED_BYTES, P.APNS_MAX_PAYLOAD_BYTES, R.APNS_MAX_PAYLOAD_BYTES,
    ]).toEqual([2684, 3600, 2700, 2700, 4096, 4096]);
    for (const v of vecs.collapseCases) {
      const cid = await P.blindCollapseId(v.kind, v.rawId, pushKey);
      expect(R.buildApnsPushPayload(roundTrip(C.send, { ...bg, collapseIdHash: cid }))).toMatchObject({ kulo: { cid: v.expected } });
    }
    const checkApache = (dir: string, allowEdge: boolean) => {
      const baseUrl = new URL(`../packages/${dir}/`, import.meta.url);
      const pkg = JSON.parse(fs.readFileSync(new URL("package.json", baseUrl), "utf8"));
      const lic = fs.readFileSync(new URL("LICENSE", baseUrl), "utf8");
      expect([pkg.license, /Apache License\s+Version 2\.0, January 2004/.test(lic), lic.includes("END OF TERMS AND CONDITIONS")]).toEqual(["Apache-2.0", true, true]);
      expect(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })).toEqual([]);
      const kuloDev = Object.keys(pkg.devDependencies ?? {}).filter((n) => n.startsWith("@kulo/"));
      expect(allowEdge ? kuloDev.every((n) => n === "@kulo/edge-core") : kuloDev.length === 0).toBe(true);
      return { pkg, kuloDev };
    };
    const rPkg = checkApache("push-relay", true);
    expect([rPkg.pkg.name, rPkg.pkg.bundledDependencies ?? rPkg.pkg.bundleDependencies ?? []]).toEqual(["@kulo/push-relay", []]);
    if (rPkg.kuloDev.includes("@kulo/edge-core")) checkApache("edge-core", false);
  });

  it("enforces concurrency, superseding, FIFO eviction, limits, suppression, redaction", async () => {
    const enq = (q: ApnsDispatchQueue<Sent>, log: string[], d: string, cid: string, lbl: string, wait?: Promise<void>) =>
      q.enqueue(d, cid, async () => {
        log.push(lbl);
        await wait;
        return sent(lbl);
      });
    const idle = async (q: ApnsDispatchQueue<Sent>) => {
      await tick();
      expect(q.deviceCount).toBe(0);
    };

    const q1 = new ApnsDispatchQueue<Sent>();
    const g = [gate(), gate(), gate()];
    const s1: string[] = [];
    const [first, old, newest, second, third] = [
      enq(q1, s1, "p", "same", "first", g[0]!.promise), enq(q1, s1, "p", "same", "old"),
      enq(q1, s1, "p", "same", "newest"), enq(q1, s1, "p", "other", "second", g[1]!.promise),
      enq(q1, s1, "p", "third", "third", g[2]!.promise),
    ];
    expect(await enq(q1, s1, "w", "same", "watch")).toEqual(sent("watch"));
    expect(await old).toEqual(fail("Superseded"));
    expect(s1).toEqual(["first", "second", "watch"]);
    expect([q1.activeCount("p"), q1.pendingCount("p")]).toEqual([2, 2]);
    g[1]!.resolve();
    await second;
    await tick();
    expect(s1).toEqual(["first", "second", "watch", "third"]);
    g[0]!.resolve();
    expect(await newest).toEqual(sent("newest"));
    g[2]!.resolve();
    expect(await Promise.all([first, third])).toEqual([sent("first"), sent("third")]);
    await idle(q1);

    const q2 = new ApnsDispatchQueue<Sent>();
    const g2 = gate();
    const run2 = ["a", "b"].map((c) => enq(q2, [], "p", c, c, g2.promise));
    const ord: string[] = [];
    const w2 = Array.from({ length: 65 }, (_, i) => enq(q2, ord, "p", "c-" + i, String(i)));
    expect(await w2[0]).toEqual(fail("QueueFull"));
    expect([q2.pendingCount("p"), ord.length]).toEqual([64, 0]);
    g2.resolve();
    const seq = Array.from({ length: 64 }, (_, i) => String(i + 1));
    expect(await Promise.all(w2.slice(1))).toEqual(seq.map(sent));
    expect(ord).toEqual(seq);
    await Promise.all(run2);
    await idle(q2);

    for (const lim of [{ maxConcurrentPerDevice: 0 }, { maxPendingPerDevice: -1 }, { maxPendingPerDevice: 0.5 }]) {
      expect(() => new ApnsDispatchQueue(lim)).toThrow(RangeError);
    }
    const q3 = new ApnsDispatchQueue<Sent>({ maxConcurrentPerDevice: 1, maxPendingPerDevice: 0 });
    const g3 = gate<Sent>();
    const act3 = q3.enqueue("p", "1", () => g3.promise);
    const unused = vi.fn(() => sent("q"));
    for (const c of ["1", "2"]) expect(await q3.enqueue("p", c, unused)).toEqual(fail("QueueFull"));
    expect(unused).not.toHaveBeenCalled();
    g3.resolve(sent("first"));
    expect(await act3).toEqual(sent("first"));
    expect(await q3.enqueue("p", "2", () => sent("next"))).toEqual(sent("next"));
    expect(q3.deviceCount).toBe(0);

    const q4 = new ApnsDispatchQueue<Sent>({ maxConcurrentPerDevice: 1 });
    const g4 = gate();
    const act4 = ["p", "w"].map((id) => enq(q4, [], id, "a", id, g4.promise));
    const [p4, w4] = [q4.enqueue("p", "b", unused), q4.enqueue("w", "b", unused)];
    q4.discardDevice("p");
    expect(await p4).toEqual(fail("DispatchSuppressed"));
    expect(q4.pendingCount("w")).toBe(1);
    q4.discardAll();
    expect(await w4).toEqual(fail("DispatchSuppressed"));
    const bc = q4.enqueue("w", "c", unused);
    q4.close();
    expect(await bc).toEqual(fail("DispatchSuppressed"));
    expect(await q4.enqueue("n", "n", unused)).toEqual(fail("DispatchSuppressed"));
    g4.resolve();
    expect(await Promise.all(act4)).toEqual([sent("p"), sent("w")]);
    expect(unused).not.toHaveBeenCalled();
    await idle(q4);
    expect([q4.activeCount("x"), q4.pendingCount("x")]).toEqual([0, 0]);

    const q5 = new ApnsDispatchQueue<Sent>({ maxConcurrentPerDevice: 1, maxPendingPerDevice: 2 });
    const g5 = gate();
    const s5: string[] = [];
    const run5 = enq(q5, s5, "p", "same", "run", g5.promise);
    const disc5 = enq(q5, s5, "p", "same", "disc");
    q5.discardDevice("p");
    expect(await disc5).toEqual(fail("DispatchSuppressed"));
    const [sup5, later5, rep5] = [enq(q5, s5, "p", "same", "sup"), enq(q5, s5, "p", "other", "later"), enq(q5, s5, "p", "same", "rep")];
    expect(await sup5).toEqual(fail("Superseded"));
    g5.resolve();
    expect(await Promise.all([run5, rep5, later5])).toEqual([sent("run"), sent("rep"), sent("later")]);
    expect(s5).toEqual(["run", "rep", "later"]);
    await idle(q5);

    const q6 = new ApnsDispatchQueue<Sent>();
    const logs = (["warn", "error", "log", "info", "debug"] as const).map((l) => vi.spyOn(console, l).mockImplementation(() => {}));
    const err = new Error("private fixture content");
    const [dev, cid] = ["priv-dev", "priv-cid"];
    expect(await q6.enqueue(dev, cid, () => { throw err; })).toEqual(fail("ApnsDispatchFailed"));
    expect(await q6.enqueue(dev, cid, async () => { throw err; })).toEqual(fail("ApnsDispatchFailed"));
    expect(await q6.enqueue(dev, cid, async () => sent("next"))).toEqual(sent("next"));
    const calls = logs.flatMap((l) => l.mock.calls);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(args.every((v) => typeof v === "string")).toBe(true);
      for (const sec of [err.message, dev, cid]) expect(args.join(" ")).not.toContain(sec);
    }
    await idle(q6);
  });
});

describe("blind HTTPS relay sender", () => {
  beforeAll(() => {
    const dir = useTempDir("kulo-relay-", { autoCleanup: false });
    try {
      const kf = j(dir, "t.key");
      const cert = execFileSync("openssl", [
        "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-x509", "-nodes", "-keyout", kf, "-days", "1", "-subj", "/CN=localhost",
        "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ], { stdio: ["ignore", "pipe", "ignore"] });
      tlsMat = { cert, key: fs.readFileSync(kf) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  beforeEach(() => {
    vi.stubEnv("no_proxy", "*");
  });

  it("posts validated requests, enforces endpoint/TLS/receipt bounds, loopback override", async () => {
    const rcpt = fail("Unregistered", { status: 410, apnsId: ok200.apnsId, timestamp: 1_796_000_123_456 });
    const hub = await relay(({ res }, i) => reply(res, i === 1 ? 200 : 410, rcpt));
    const sleep = vi.fn(async () => {});
    const client = relayCli({ sleep });
    const inp = rIn(hub.origin, { request: reqFor(vec("apns-4096")) });
    for (let i = 0; i < 2; i++) await sendEq(client, inp, rcpt);
    expect(sleep).not.toHaveBeenCalled();
    expect(hub.deliveries).toHaveLength(2);
    for (const { body, req } of hub.deliveries) {
      expect([req.method, req.url, req.headers["content-type"], req.headers.accept]).toEqual([
        "POST", "/v1/push", "application/json; charset=utf-8", "application/json",
      ]);
      expect(JSON.parse(body)).toEqual(inp.request);
    }
    await sendEq(relayCli({ sleep, tlsOptions: {} }), rIn(hub.origin), fail("TlsVerificationFailed"));
    expect(hub.deliveries).toHaveLength(2);

    let loopN = 0;
    const hSrv = http.createServer((req, res) => req.resume().once("end", () => {
      loopN++;
      reply(res, 200, ok200);
    }));
    await sendEq(relayCli({ endpointOverride: "http://127.0.0.1:" + await listenServer(hSrv), allowInsecureEndpointForTest: true }), rIn("https://r.invalid"), ok200);
    expect(loopN).toBe(1);

    const errHub = await relay(({ res }, i) => {
      if (i === 1) reply(res, 400, { ok: false, code: "invalid_relay_token", retryAfterMs: 900 });
      else if (i === 4) reply(res, 502, { ok: false, code: "apns_transport_error" });
      else reply(res, i === 2 ? 400 : 200, "priv: " + rTok);
    });
    for (const exp of [
      fail("invalid_relay_token", { status: 400, retryAfterMs: 900 }), fail("RelayRejected", { status: 400 }),
      fail("RelayRejected", { status: 200, uncertain: true }), fail("apns_transport_error", { status: 502, uncertain: true }),
    ]) await sendEq(client, rIn(errHub.origin), exp);

    const szHub = await relay(({ res }, i) => {
      const json = JSON.stringify(i === 1 ? ok200 : { ok: false, status: 503, reason: "ServiceUnavailable" });
      reply(res, i === 1 ? 200 : 503, json.padStart(16 * 1024 + (i === 1 ? 0 : 1), " "));
    });
    await sendEq(client, rIn(szHub.origin), ok200);
    await sendEq(client, rIn(szHub.origin), fail("RelayRejected", { uncertain: true }));
    expect(sleep).not.toHaveBeenCalled();

    const dials = [tls, net, http, https].map((m, i) => vi.spyOn(m as any, i < 2 ? "connect" : "request").mockImplementation(() => {
      throw new Error("Unexpected dial");
    }));
    const orig = "https://r.invalid";
    const badIn = rIn(orig);
    for (const v of [orig + "/", orig + "?x", orig + "#x", orig + "/v1/push", orig.replace("//", "//u@"), orig.replace("https:", "http:"), orig + ":0"]) {
      await sendEq(client, { ...badIn, relayOrigin: v }, fail("InvalidRelayEndpoint"));
    }
    await sendEq(client, { ...badIn, proxyUrl: "socks5://127.0.0.1:1080" }, fail("UnsupportedProxyProtocol"));
    await sendEq(client, { ...badIn, request: { ...badIn.request, relayToken: "invalid" } }, fail("InvalidRelayRequest"));
    const over = vec("apns-4097");
    const { v: _v, ...unv } = over.apns.kulo.enc;
    for (const e of [over.apns.kulo.enc, unv, { ...unv, v: undefined }]) {
      await sendEq(client, { ...badIn, request: { ...reqFor(over), enc: e } }, fail("PayloadTooLarge"));
    }
    for (const o of ["http://out.invalid", "http://localhost.e.invalid"]) {
      await sendEq(relayCli({ allowInsecureEndpointForTest: true }), { ...badIn, relayOrigin: o }, fail("InvalidRelayEndpoint"));
    }
    vi.stubEnv("NODE_ENV", "production");
    for (const b of [{ tlsOptions: { ca: tlsMat.cert } }, { tlsOptions: {}, endpointOverride: "https://o.invalid" }, { tlsOptions: {}, allowInsecureEndpointForTest: true }]) {
      await sendEq(relayCli(b), badIn, fail("InvalidRelayEndpoint"));
    }
    for (const d of dials) expect(d).not.toHaveBeenCalled();
  });

  it("handles CONNECT, retries/backoff, lifetime, circuits, rotation, cancel, faults", async () => {
    for (const scheme of ["http", "https"] as const) {
      const hub = await relay();
      const proxy = scheme === "https" ? https.createServer(tlsMat) : http.createServer();
      const tunnels: Array<{ authority?: string; host?: string; authorized: boolean }> = [];
      proxy.on("connect", (req, sock, head) => {
        const authorized = req.headers["proxy-authorization"] === "Basic " + Buffer.from("u:p:w").toString("base64");
        tunnels.push({ authority: req.url, host: req.headers.host, authorized });
        if (!authorized) return void sock.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        fwdTunnel(sock, head, hub.port);
      });
      const port = await listenServer(proxy);
      const inp = rIn(hub.origin, { proxyUrl: `${scheme}://u:p%3Aw@127.0.0.1:${port}` });
      await sendEq(relayCli(), inp, ok200);
      await sendEq(relayCli(), { ...inp, proxyUrl: `${scheme}://127.0.0.1:${port}` }, fail("ProxyAuthenticationRequired"));
      const auth = "127.0.0.1:" + hub.port;
      expect(tunnels).toEqual([{ authority: auth, host: auth, authorized: true }, { authority: auth, host: auth, authorized: false }]);
      expect(hub.deliveries[0]!.req.headers["proxy-authorization"]).toBeUndefined();
    }

    const pHub = await relay();
    const rProxy = http.createServer();
    const errs = [502, 503, 504, 504];
    let att = 0;
    rProxy.on("connect", (_r, sock, head) => {
      const st = errs[att++];
      if (!st) return fwdTunnel(sock, head, pHub.port);
      sock.end(`HTTP/1.1 ${st} Temp\r\n${st === 502 ? "Retry-After: 3\r\n" : ""}\r\n`);
    });
    const pW: number[] = [];
    const pCli = relayCli({ sleep: recSleep(pW) });
    const pIn = rIn(pHub.origin, { proxyUrl: "http://127.0.0.1:" + await listenServer(rProxy) });
    await sendEq(pCli, pIn, fail("ProxyConnectFailed"));
    expect(pHub.deliveries).toHaveLength(0);
    await sendEq(pCli, pIn, ok200);
    expect(pW).toEqual([3000, 4000, 1000]);
    expect(att).toBe(5);

    for (const status of [429, 500, 503]) {
      let now = 1_796_000_000_000;
      const ref = fail("ServiceUnavailable", { status, apnsId: ok200.apnsId });
      const hub = await relay(({ res }, i) => {
        if (i === 1) reply(res, status, { ok: false, code: "temporarily_busy", retryAfterMs: 6000 }, { "retry-after": "7" });
        else if (i === 2) reply(res, 200, { ...ref, retryAfterMs: 11_000 }, { "retry-after": new Date(now + (status === 503 ? 12_000 : 8000)).toUTCString() });
        else reply(res, status, ref);
      });
      const w: number[] = [];
      const c = relayCli({ now: () => now, sleep: recSleep(w, (ms) => { now += ms; }) });
      await sendEq(c, rIn(hub.origin, { createdAt: now }), ref);
      expect(w).toEqual([7000, status === 503 ? 12_000 : 11_000]);
      expect(new Set(hub.deliveries.map((d) => d.body)).size).toBe(1);
    }

    for (const st of [429, 500]) {
      const hub = await relay(({ res }, i) => (i < 3 ? reply(res, st, { ok: false, code: "temporarily_busy" }) : reply(res, 200, ok200)));
      const w: number[] = [];
      await sendEq(relayCli({ sleep: recSleep(w) }), rIn(hub.origin), ok200);
      expect(w).toEqual(st === 429 ? [2000, 8000] : [1000, 4000]);
    }

    let expNow = 1_796_000_000_000;
    const expHub = await relay(({ res }) => reply(res, 429, { ok: false, code: "slow_down" }, { "retry-after": "2" }));
    const expW: number[] = [];
    const expCli = relayCli({ now: () => expNow, sleep: recSleep(expW, () => { expNow += 300_001; }) });
    await sendEq(expCli, rIn(expHub.origin, { createdAt: expNow - 300_001 }), fail("EventExpired"));
    expect(expHub.deliveries).toHaveLength(0);
    await sendEq(expCli, rIn(expHub.origin, { createdAt: expNow - 299_000 }), fail("EventExpired"));
    expect(expW).toEqual([]);
    await sendEq(expCli, rIn(expHub.origin, { createdAt: expNow }), fail("EventExpired"));
    expect(expW).toEqual([2000]);

    for (const [st, reason] of [[403, "InvalidProviderToken"], [403, "MissingProviderToken"], [503, "provider_circuit_open"], [503, "apns_circuit_open"]] as const) {
      let now = 1_796_000_000_000;
      const sleep = vi.fn(async () => {});
      const body = st === 503 ? { ok: false, code: reason } : { ok: false, status: st, reason, apnsId: ok200.apnsId };
      const hub = await relay(({ res }, i) => (i === 1 ? reply(res, st, body) : reply(res, 200, ok200)));
      const c = relayCli({ now: () => now, sleep });
      const inp = rIn(hub.origin, { createdAt: now });
      expect(await c.send(inp)).toMatchObject({ ok: false, status: st, reason });
      now += 59_999;
      await sendEq(c, { ...inp, createdAt: now }, fail("RelayCircuitOpen"));
      if (reason === "InvalidProviderToken") {
        c.rotate(2);
        await sendEq(c, { ...inp, createdAt: now }, fail("DispatchSuppressed"));
        await sendEq(c, { ...inp, createdAt: now, generation: 2 }, ok200);
      } else {
        now++;
        await sendEq(c, { ...inp, createdAt: now }, ok200);
      }
      expect(sleep).not.toHaveBeenCalled();
    }

    const shHub = await relay(({ res }) => reply(res, 500, { ok: false, code: "temporarily_busy" }));
    let allow = false;
    const shSleep = vi.fn(async () => {
      allow = false;
    });
    const shIn = rIn(shHub.origin, { shouldSend: () => allow });
    const shCli = relayCli({ sleep: shSleep });
    await sendEq(shCli, shIn, fail("DispatchSuppressed"));
    allow = true;
    await sendEq(shCli, shIn, fail("DispatchSuppressed"));
    expect(shSleep).toHaveBeenCalledOnce();
    expect(shHub.deliveries).toHaveLength(1);

    for (const act of ["rotate", "close"] as const) {
      const arr = gate();
      const hub = await relay(({ res }, i) => (i === 1 ? arr.resolve() : reply(res, 200, ok200)));
      const sleep = vi.fn(async () => {});
      const c = relayCli({ sleep });
      const inp = rIn(hub.origin);
      const pend = c.send(inp);
      await arr.promise;
      if (act === "rotate") c.rotate(2);
      else c.close();
      expect(await pend).toEqual(fail("DispatchSuppressed", { uncertain: true }));
      await sendEq(c, inp, fail("DispatchSuppressed"));
      if (act === "rotate") await sendEq(c, { ...inp, generation: 2 }, ok200);
      expect(sleep).not.toHaveBeenCalled();
    }

    for (const fault of ["timeout", "disconnect", "interrupted"] as const) {
      const arr = gate();
      const hub = await relay(({ res }) => {
        arr.resolve();
        if (fault === "disconnect") res.destroy();
        if (fault === "interrupted") {
          res.writeHead(200, { "content-type": "application/json", "content-length": "128" });
          res.write('{"ok":', () => setImmediate(() => res.destroy()));
        }
      });
      const sleep = vi.fn(async () => {});
      const c = relayCli({ ioTimeoutMs: 10_000, sleep });
      if (fault === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pend = c.send(rIn(hub.origin));
      await arr.promise;
      if (fault === "timeout") await vi.advanceTimersByTimeAsync(10_001);
      expect(await pend).toEqual(fail(fault === "timeout" ? "RelayRequestTimeout" : "RelayConnectionClosed", { uncertain: true }));
      expect(hub.deliveries).toHaveLength(1);
      expect(sleep).not.toHaveBeenCalled();
      vi.useRealTimers();
    }

    for (const fault of ["timeout", "disconnect"] as const) {
      const arr = [gate(), gate(), gate()];
      let conns = 0;
      const port = await listenServer(net.createServer((s) => {
        arr[conns++]?.resolve();
        if (fault === "disconnect") s.destroy();
      }));
      const w: number[] = [];
      const c = relayCli({ ioTimeoutMs: 10_000, sleep: recSleep(w) });
      if (fault === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pend = c.send(rIn("https://127.0.0.1:" + port));
      if (fault === "timeout") {
        for (const a of arr) {
          await a.promise;
          await vi.advanceTimersByTimeAsync(10_001);
        }
      }
      expect(await pend).toEqual(fail(fault === "timeout" ? "RelayRequestTimeout" : "RelayConnectionClosed"));
      expect(w).toEqual([1000, 4000]);
      expect(conns).toBe(3);
      vi.useRealTimers();
    }

    const resv = net.createServer();
    const port = await listenServer(resv);
    await closeSrv(resv);
    const w: number[] = [];
    let deliv = 0;
    const refCli = relayCli({
      sleep: recSleep(w, async () => {
        await relay(({ res }) => {
          deliv++;
          reply(res, 200, ok200);
        }, port);
      }),
    });
    await sendEq(refCli, rIn("https://127.0.0.1:" + port), ok200);
    expect(w).toEqual([1000]);
    expect(deliv).toBe(1);
  });

  it.each([
    [502, { ok: false, status: 502, reason: "ApnsDeliveryUnknown" }, true],
    [504, { ok: false, status: 504, reason: "ApnsDeliveryUnknown" }, true],
    [200, { ok: false, status: 502 }, true],
    [200, { ok: false, status: 504, reason: "ApnsRejected" }, true],
    [504, { ok: false, status: 504, reason: "UnknownUpstreamReason" }, true],
    [503, { ok: false, status: 503, reason: "ApnsDeliveryUnknown", retryAfterMs: 1000 }, true],
    [502, { ok: false, code: "apns_transport_error" }, true],
    [504, { ok: false, code: "apns_transport_error" }, true],
    [502, { ok: false, status: 502, reason: "BadDeviceToken" }, false],
    [504, { ok: false, status: 504, reason: "ServiceUnavailable" }, false],
    [400, { ok: false, status: 400, reason: "BadDeviceToken" }, false],
  ] as const)("arbitrates relay HTTP %s with one POST", async (httpStatus, body, unknown) => {
    const post = vi.fn((req: http.IncomingMessage, res: http.ServerResponse) => req.resume().once("end", () => reply(res, httpStatus, body)));
    const srv = https.createServer(tlsMat, post);
    const origConn = tls.connect;
    vi.spyOn(tls, "connect").mockImplementation((opts: tls.ConnectionOptions | number) => {
      if (typeof opts === "number") throw new Error("Expected TLS options");
      const [cSock, peer] = duplexPair();
      srv.emit("connection", peer);
      cSock.once("close", () => peer.destroy());
      return origConn({ ...opts, socket: cSock });
    });
    for (const k of ["KEY_ID", "TEAM_ID", "PRIVATE_KEY_PEM", "PRIVATE_KEY_PATH"]) vi.stubEnv("KULO_APNS_" + k, undefined);
    const sleep = vi.fn(async () => {});
    const relaySender = relayCli({ endpointOverride: "https://localhost", sleep });
    const send = vi.spyOn(relaySender, "send");
    const fx = await createNativePushFixture({
      hubId: "hub", epoch: Date.now(), initialMobs: ["p"], relayOrigin: P.KULO_OFFICIAL_PUSH_RELAY_ORIGIN, relaySender, on: true,
    });
    const { stateDir, cm: connectionManager, runtime: apnsRuntime, privacy } = fx;
    await apnsRuntime.store.registerDevice("p", {
      apnsToken: "ab".repeat(32), bundleId: "io.kulo.app", environment: "sandbox",
      pushRelay: { origin: apnsRuntime.store.relayStore.relayOrigin, relayToken: rTok, expiresAt: Date.now() + 30 * 86_400_000, grantGeneration: 1 },
      e2ee: { kid: "k", keyVersion: 1, pushKeyB64Url: vecs.pushKeyB64Url },
    }, { protocolVersion: 2 });

    const store = new PushChannelsStore({ stateDir, connectionManager });
    const fallback = vi.fn<PushChannelOutboundRequester>(async () => ({ ok: true, status: 200, bodyText: "" }));
    const channelsRuntime = new PushChannelsRuntime({
      store, requester: fallback, privacy, getGlobalContentPreview: () => "full",
      getHubName: () => "Kulo", redact: (t) => t, isHandoverBarrierActive: () => false,
    });
    await store.createChannel({ type: "webhook", triggerMode: "fallback_when_no_apns", url: "https://fb.test/n" });
    const coord = new PushCoordinator({
      apnsRuntime, channelsRuntime, privacyTracker: privacy, subscribe: () => () => {},
      broadcastPushConfigUpdated: vi.fn(), isHandoverBarrierActive: () => false,
    });
    registerCleanup(() => coord.close());
    const alert: PushAlertInput = {
      eventId: "r", category: "reply_completed", collapseId: "hub.r",
      createdAt: Date.now(), destination: { kind: "topic", hubId: "hub", topicId: "t" },
    };
    expect(await coord.dispatchAlert(alert)).toMatchObject({
      status: unknown ? "unknown" : "all_failed", attemptedCount: 1, deliveredCount: 0,
      unknownCount: unknown ? 1 : 0, failedCount: unknown ? 0 : 1,
    });
    const exp = "code" in body ? { ok: false, status: httpStatus, reason: body.code } : body;
    expect(await send.mock.results[0]!.value).toEqual({ ...exp, ...(unknown && { uncertain: true }) });
    expect(await coord.dispatchAlert(alert)).toMatchObject({ status: "suppressed", reason: "duplicate" });
    expect(post.mock.calls.map(([r]) => [r.method, r.url])).toEqual([["POST", "/v1/push"]]);
    expect(sleep).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(unknown ? 0 : 1);
  });
});

const keyStore = (dir: string) => new MemoryKeyStore(`${dir}\0`);
const jsonReq = (method: string, body?: unknown, token?: string): RequestInit => ({
  method,
  headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
  ...(body !== undefined && { body: JSON.stringify(body) }),
  signal: AbortSignal.timeout(8_000),
});
const readDev = (p: HPaths): DeviceState => readJson<DeviceState>(p.hubStateDir, "devices.json");
const cDev = (id: string): StoredDevice => ({
  kind: "reverse-ws", id, name: id, rootDir: "/work", pairedAt: 1,
  envToken: randomUUID(), clientToken: randomUUID(), syncToken: randomUUID(), standby: true,
});
const cState = (hubId: string, p: StoredDevice, s: StoredDevice): DeviceState => ({
  version: 1, hubId, enabled: true, clusterEpoch: 1, localNodeId: p.id, primaryNodeId: p.id, preferredPrimaryNodeId: p.id, devices: [p, s],
});
const mkTopo = (hubId: string, primaryId: string, epoch: number, hubs: ClusterTopology["hubs"]): ClusterTopology => ({
  version: 1, hubId, primaryNodeId: primaryId, preferredPrimaryNodeId: primaryId, epoch, updatedAt: Date.now(), hubs,
});
function writeRep(paths: HPaths, state: DeviceState) {
  const rep = j(paths.standbyDir, "replica");
  wrJson(j(rep, "devices.json"), state);
  wrJson(j(rep, "replica-state.json"), {
    version: 1, hubId: state.hubId, primaryNodeId: state.primaryNodeId, epoch: state.clusterEpoch,
    generation: 1, vaultRevision: 0, syncedAt: Date.now(), uploadsComplete: true, pendingVaultEnvelope: false,
  });
  withSqliteDb(j(rep, "kulo.sqlite"), (db) => {
    db.exec("CREATE TABLE replica_marker (id INTEGER PRIMARY KEY)");
  });
}
function mkDiskId(file: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  const scr = j(useTempDir("kulo-key-"), "k.pem");
  fs.writeFileSync(scr, pem, { mode: 0o600 });
  const cert = execFileSync("openssl", ["req", "-new", "-x509", "-key", scr, "-days", "2", "-subj", "/CN=k.test"]);
  wrJson(file, { certificate: cert.toString("utf8"), privateKey: pem });
  return sha(publicKey.export({ format: "der", type: "spki" }));
}
const diskPin = (file: string) =>
  sha(new X509Certificate(JSON.parse(fs.readFileSync(file, "utf8")).certificate).publicKey.export({ format: "der", type: "spki" }));
const promote = (paths: HPaths, nodeId: string, targetEpoch: number, reason: "failover" | "handover") =>
  applyReplicaForPromotion(paths, { nodeId, targetEpoch, reason, keyStore: keyStore(paths.dataDir) });

async function startRtHub(opts: { directory?: string; publicIngress?: PublicIngressManager } = {}) {
  const directory = opts.directory ?? useTempDir("kulo-rt-");
  const paths = resolveClusterPaths(directory);
  const ws = j(directory, "workspace");
  fs.mkdirSync(ws, { recursive: true });
  vi.stubEnv("KULO_HINDSIGHT_ENABLED", "false");
  const fx = await createHubFixture({
    enableLocalEnv: false, modelId: "rt",
    config: {
      stateDir: paths.hubStateDir, localEnvRoot: ws, workerEnvIds: [],
      model: { defaultProvider: "openai", defaultModel: "rt", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" },
    },
    http: {
      clusterPaths: paths, peerConfigPath: paths.peerConfigPath, peerRootDir: ws,
      clusterKeyStore: keyStore(directory), publicIngress: opts.publicIngress, clusterFenceIntervalMs: 60_000,
      mobileConnector: { systemTailscaleOrigins: [], enableTailscale: false },
    },
  });
  const admin = (p: string, m = "GET", b?: unknown) => fetch(new URL(p, fx.server!.url), jsonReq(m, b, HUB_TEST_ADMIN_TOKEN));
  expect((await admin("/api/devices", "PATCH", { enabled: true })).status).toBe(200);
  return { directory, paths, hub: fx.hub, server: fx.server!, admin, close: fx.close };
}
type RtHub = Awaited<ReturnType<typeof startRtHub>>;

async function pairComp(f: RtHub, name: string, rootDir?: string, ips: string[] = []) {
  const inv = await f.admin("/api/devices/invitations", "POST", { name, hubUrl: `http://192.168.41.10:${f.server.port}` });
  expect(inv.status).toBe(201);
  const { inviteToken } = parseDeviceJoinInput(((await inv.json()) as DeviceInvitation).command);
  const paired = await f.admin("/api/devices/pair", "POST", {
    inviteToken, ...(rootDir ? { rootDir } : {}),
    info: { hostname: name.toLowerCase(), platform: "linux", arch: "x64", release: "t", cpu: "t", memoryBytes: 1, ips },
  });
  expect(paired.status).toBe(200);
  return (await paired.json()) as DevicePeerConfig;
}

async function mobileInv(f: RtHub) {
  const inv = await f.admin("/api/mobile/invitations", "POST", { name: "Phone" });
  expect(inv.status).toBe(201);
  const { qrValue } = (await inv.json()) as MobileInvitation;
  const data: MobileInvitationData = JSON.parse(Buffer.from(new URL(qrValue).searchParams.get("data")!, "base64url").toString("utf8"));
  const origin = new URL(data.candidates.find((e) => e.route === "lan")!.origin);
  origin.hostname = "127.0.0.1";
  const req = (p: string, m = "GET", b?: unknown, t?: string) => pinnedFetch(new URL(p, origin), jsonReq(m, b, t), { expectedSpkiSHA256: data.spkiSHA256 });
  const pair = async () => {
    const r = await req("/api/mobile/pair", "POST", {
      invitationId: data.invitationId, invitationToken: data.invitationToken, installationId: randomUUID(), attemptId: randomUUID(), deviceName: "Phone",
      info: { hostname: "p", platform: "android", arch: "arm64", release: "t", cpu: "", memoryBytes: 0, ips: [] },
    });
    expect(r.status).toBe(200);
    return (await r.json()) as MobilePairingProfile;
  };
  return { origin: origin.origin, spkiSHA256: data.spkiSHA256, data, req, pair };
}
type MobEntry = Awaited<ReturnType<typeof mobileInv>>;

async function openEnvWs(m: MobEntry) {
  const u = new URL("/ws/env", m.origin);
  u.protocol = "wss:";
  const ws = createPinnedWebSocket(u, { expectedSpkiSHA256: m.spkiSHA256, handshakeTimeout: 5_000 });
  registerCleanup(() => ws.terminate());
  await once(ws, "open", { signal: AbortSignal.timeout(5_000) });
  return ws;
}
async function holdPort(requested = 0) {
  const blk = net.createServer();
  const port = await listenServer(blk, requested, "0.0.0.0");
  return {
    port,
    release: async () => {
      if (blk.listening) await closeSrv(blk);
    },
  };
}

describe("public routing, endpoint selection & cluster TLS failover", () => {
  it("races route waves, keeps handover route, preserves host TLS across failover/wipe", async () => {
    const [lan, direct, rly, tail, self, pin] = [
      "https://192.168.31.2:8111", "https://h.test:7790", "https://g.test:7791",
      "https://100.68.42.2:8443", "https://s.test:7792", "37".repeat(32),
    ];
    const adv = orderedCandidates([
      { route: "relay", origin: self, relayNodeId: "peer" }, { route: "tailscale", origin: tail },
      { route: "public", origin: direct }, { route: "relay", origin: rly, relayNodeId: "gw" }, { route: "lan", origin: lan },
    ]);
    const primary = { nodeId: "p", name: "P", role: "primary" as const, priority: 0, online: true, spkiSHA256: pin, endpoints: adv, urls: [self, tail, rly, direct, lan] };
    const cfg = makePeerConfig({ deviceId: "peer", hubUrl: tail, rootDir: "/w", cluster: mkTopo("grp", "p", 1, [primary]) });
    vi.useFakeTimers();
    const calls: Array<{ origin: string; at: number; signal: AbortSignal }> = [];
    const selector = createPeerEndpointSelector({ config: cfg, activeHub: new URL(tail) }, {
      probe: async (t, signal) => {
        calls.push({ origin: t.origin, at: Date.now(), signal });
        if (t.origin === direct) throw new Error("unreachable");
        if (t.origin !== tail) await new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }));
      },
    });
    const t0 = Date.now();
    const first = selector.selectPrimaryRoute();
    await vi.advanceTimersByTimeAsync(450);
    expect(await first).toMatchObject({ origin: tail, nodeId: "p", spkiSHA256: pin });
    expect(calls.map((c) => [c.origin, c.at - t0])).toEqual([[lan, 0], [direct, 150], [rly, 300], [tail, 450]]);
    expect(calls.filter((c) => c.signal.aborted).map((c) => c.origin)).toEqual([lan, rly]);
    expect(selector.cooldown.isCoolingDown(direct)).toBe(true);
    expect([lan, rly, self].some((o) => selector.cooldown.isCoolingDown(o))).toBe(false);

    primary.endpoints = adv.filter((e) => e.route === "lan" || e.route === "tailscale");
    primary.urls = [tail, lan];
    calls.length = 0;
    const t1 = Date.now();
    const second = selector.selectPrimaryRoute();
    await vi.advanceTimersByTimeAsync(150);
    expect((await second).origin).toBe(tail);
    expect(calls.map((c) => [c.origin, c.at - t1])).toEqual([[lan, 0], [tail, 150]]);
    vi.useRealTimers();

    const [hLan, hRly, hSelf] = ["http://192.168.41.2:7790", "https://r.test:8443", "https://sb.test:8443"];
    const hCfg = makePeerConfig({
      deviceId: "sb", hubUrl: hRly, rootDir: "/w", hubSpkiSHA256: pin,
      cluster: mkTopo("grp", "p", 1, [{
        nodeId: "p", name: "P", role: "primary", priority: 0, online: true, spkiSHA256: pin, urls: [hLan],
        endpoints: [{ route: "lan", origin: hLan }, { route: "relay", origin: hRly, relayNodeId: "gw" }, { route: "relay", origin: hSelf, relayNodeId: "sb" }],
      }]),
    });
    const sel = (orig: string, node: string, url?: string) =>
      createPeerEndpointSelector({ config: hCfg, activeHub: new URL(orig), activeNodeId: node }).handoverTarget("p", url);
    expect(sel(hRly, "p", hLan)).toMatchObject({ origin: hRly, nodeId: "p", spkiSHA256: pin });
    expect(sel(hRly, "p")).toMatchObject({ origin: hRly });
    expect(sel(hRly, "prev", hLan)).toMatchObject({ origin: hLan, nodeId: "p" });
    expect(sel(hSelf, "p", hLan)).toMatchObject({ origin: hLan, nodeId: "p" });
    expect([sel(hRly, "prev", hSelf), sel(hRly, "prev")]).toEqual([undefined, undefined]);

    const hubId = randomUUID();
    const [a, b] = [resolveClusterPaths(useTempDir("kulo-rt-a-")), resolveClusterPaths(useTempDir("kulo-rt-b-"))];
    const actF = (p: HPaths) => j(p.hubStateDir, "mobile-connect/fixture-identity.json");
    const [aV, bV] = [resolveClusterTlsIdentityFile(a.dataDir, hubId), resolveClusterTlsIdentityFile(b.dataDir, hubId)];
    const [d1, d2] = [cDev("primary"), cDev("standby")];
    const d2Acc = (d2.publicAccess = { enabled: true, port: 41443, allowRelay: true });
    const aPin = (d1.mobileSpkiSHA256 = mkDiskId(actF(a)));
    const bPin = (d2.mobileSpkiSHA256 = mkDiskId(bV));
    const st = cState(hubId, d1, d2);
    wrJson(j(a.hubStateDir, "devices.json"), st);
    expect(aPin).not.toBe(bPin);
    const offline = { connectorOptions: { binaryPath: j(a.dataDir, "absent") } };
    expect(await ensureStandbyTlsIdentity(a.dataDir, hubId, offline)).toBe(aPin);
    expect(diskPin(aV)).toBe(aPin);

    wrJson(j(b.hubStateDir, "devices.json"), { ...st, hubId: randomUUID() });
    const fPin = mkDiskId(actF(b));
    writeRep(b, st);
    const prom = await promote(b, d2.id, 2, "failover");
    expect(prom.epoch).toBe(2);
    expect(diskPin(j(prom.archivedStandalonePath!, "mobile-connect/fixture-identity.json"))).toBe(fPin);
    expect([diskPin(actF(b)), diskPin(bV)]).toEqual([bPin, bPin]);
    expect(readClusterMembership(b.clusterMembershipPath)).toMatchObject({ primaryNodeId: d2.id, epoch: 2 });
    expect(readDev(b).localPublicAccess).toEqual(d2Acc);

    const upd = { ...d2Acc, externalPort: 42443 };
    new DeviceInterconnectionManager(b.hubStateDir, new EnvManager({ enableLocal: false })).setLocalPublicAccess(upd);
    expect(readDev(b).localPublicAccess).toEqual(upd);
    expect(readDev(b).devices.find((d) => d.id === d2.id)?.publicAccess).toEqual(upd);
    writeRep(a, readDev(b));
    fs.unlinkSync(actF(a));
    await promote(a, d1.id, 3, "handover");
    expect(readClusterMembership(a.clusterMembershipPath)).toMatchObject({
      primaryNodeId: d1.id, epoch: 3,
      hubs: expect.arrayContaining([
        expect.objectContaining({ nodeId: d1.id, role: "primary", spkiSHA256: aPin }),
        expect.objectContaining({ nodeId: d2.id, role: "standby", spkiSHA256: bPin }),
      ]),
    });
    expect(diskPin(actF(a))).toBe(aPin);
    await createStandbyHostBridge({ paths: b, keyStore: keyStore(b.dataDir) }).wipeStandby("standby_revoked");
    expect(fs.existsSync(b.standbyDir)).toBe(false);
    expect(await ensureStandbyTlsIdentity(b.dataDir, hubId, offline)).toBe(bPin);
    expect([diskPin(bV), diskPin(aV)]).toEqual([bPin, aPin]);
  });

  withConn("restores bound public port on conflict and validates slow bind and remote config", async () => {
    const ingress = new PublicIngressManager();
    registerCleanup(() => ingress.stop());
    const f = await startRtHub({ publicIngress: ingress });
    const route = "/api/devices/local/public-access";
    const put = (c: NodePublicAccessConfig) => f.admin(route, "PUT", c);
    const meta = async () => (await (await f.admin("/api/mobile/connection")).json()) as MobileConnectionMetadata;
    const origs = async () => (await meta()).candidates.filter((c) => c.route === "public").map((c) => c.origin);
    expect(await origs()).toEqual([]);

    const p2 = await holdPort();
    const blk = { enabled: true, port: p2.port, customHost: "occ.test" };
    const expectBusy = async () => {
      const r = await put(blk);
      expect(r.status).toBe(409);
      expect((await r.json()).code).toBe("public_port_in_use");
    };
    await expectBusy();
    expect(readDev(f.paths)).not.toHaveProperty("localPublicAccess");

    const p1 = await holdPort();
    await p1.release();
    const work = { enabled: true, port: p1.port, customHost: "orig.test", allowRelay: false };
    expect((await put(work)).status).toBe(200);
    expect(await origs()).toEqual([`https://${work.customHost}:${p1.port}`]);
    await expectBusy();
    expect(readDev(f.paths).localPublicAccess).toEqual(work);
    expect(ingress.listenPort).toBe(p1.port);
    expect(((await (await f.admin("/api/devices")).json()) as DeviceInterconnectionView).devices.find((d) => d.kind === "local")?.publicAccess).toEqual(work);
    const pin = (await meta()).spkiSHA256;
    const info = await pinnedFetch(`https://127.0.0.1:${p1.port}/api/mobile/info`, undefined, { expectedSpkiSHA256: pin, timeoutMs: 3_000 });
    expect(info.status).toBe(200);
    expect((await info.json()).spkiSHA256).toBe(pin);

    const [started, release] = [gate(), gate()];
    registerCleanup(() => release.resolve());
    const origBind = ingress.setLocalHubTarget.bind(ingress);
    vi.spyOn(ingress, "setLocalHubTarget").mockImplementationOnce(async (t) => {
      started.resolve();
      await release.promise;
      return origBind(t);
    });
    let done = false;
    const att = put(blk).then((r) => {
      done = true;
      return r;
    });
    await started.promise;
    await new Promise((r) => setTimeout(r, 2_150));
    expect(done).toBe(false);
    release.resolve();
    const rej = await att;
    expect(rej.status).toBe(409);
    expect((await rej.json()).code).toBe("public_port_in_use");
    expect(readDev(f.paths).localPublicAccess).toEqual(work);
    expect(ingress.listenPort).toBe(p1.port);

    expect((await put({ ...work, externalPort: f.server.port })).status).toBe(400);
    expect((await f.admin(route, "PUT", { enabled: false })).status).toBe(200);
    expect(ingress.isListening()).toBe(false);
    expect((await put(work)).status).toBe(200);
    expect((await put({ enabled: false, port: f.server.port, externalPort: f.server.port })).status).toBe(200);
    expect((await put({ ...blk, enabled: false })).status).toBe(200);
    expect(ingress.isListening()).toBe(false);
    expect(await origs()).toEqual([]);

    const { deviceId } = await pairComp(f, "Relay", undefined, ["192.168.41.20"]);
    const remote = { enabled: true, allowRelay: true, port: f.server.port, externalPort: f.server.port, customHost: "r.test" };
    expect((await f.admin(`/api/devices/${deviceId}/public-access`, "PUT", remote)).status).toBe(200);
    expect(readDev(f.paths).devices.find((d) => d.id === deviceId)?.publicAccess).toEqual(remote);
  });

  withConn("keeps desktop media cookie, launcher tokens, and live process across route changes", async () => {
    const f = await startRtHub();
    const tlsE = await mobileInv(f);
    await tlsE.pair();
    const rIng = new PublicIngressManager();
    registerCleanup(() => rIng.stop());
    const rNode = new RelayServer({ publicIngress: rIng, getWsRelayTarget: () => null, onStatusChange() {} });
    registerCleanup(() => rNode.close());
    await rNode.applyConfig({
      hubId: tlsE.data.hubId, configRevision: 1, enabled: true, listenPort: 0, expectedSpkiSHA256: tlsE.spkiSHA256,
      leaseExpiresAt: Date.now() + 120_000, wsRelayPath: "/ws/relay", maxConnections: 64, maxPerIpConnections: 16,
      directTargets: [{ transport: "lan", host: "127.0.0.1", port: Number(new URL(tlsE.origin).port) }],
    });
    expect(rIng.mode).toBe("relay");
    const rUrl = new URL(`https://dr.test:${rIng.listenPort}`);
    const origLk = dns.lookup.bind(dns);
    vi.spyOn(dns, "lookup").mockImplementation((...args: Parameters<typeof dns.lookup>) => {
      if (args[0] === rUrl.hostname) args[0] = "127.0.0.1";
      return origLk(...args);
    });
    const rootDir = useTempDir("kulo-peer-");
    const file = j(f.directory, "desktop-peer.json");
    const rEp = { route: "relay" as const, origin: rUrl.origin, relayNodeId: "test-relay" };
    const boot: DevicePeerConfig = {
      ...(await pairComp(f, "Desktop", rootDir)),
      hubId: undefined, cluster: undefined, hubUrl: rUrl.origin, hubSpkiSHA256: tlsE.spkiSHA256, hubEndpoints: [rEp],
    };
    savePeerConfig(boot, file);
    const oldTok = localPeerProxyToken(boot);
    const peer = await startDevicePeer(boot, { configPath: file, port: 0, heartbeatIdleMs: 0, upgradeCheckIntervalMs: 3_600_000, failoverProbeIntervalMs: 3_600_000 });
    registerCleanup(() => peer.close());
    await peer.ready;
    const api = (p: string, init?: RequestInit) => fetch(new URL(p, peer.url), init);
    const readyAt = (orig: string) => vi.waitFor(async () => {
      const body = await (await api("/_kulo/peer-status", jsonReq("GET", undefined, oldTok))).json();
      expect(body).toMatchObject({ hubUrl: orig, ready: true });
    }, { timeout: 8_000 });
    await readyAt(rUrl.origin);
    const view = (await (await f.admin("/api/devices")).json()) as DeviceInterconnectionView;
    const stableProf = { ...boot, hubId: view.hubId, hubUrl: "https://o.test" };
    const stableTok = localPeerProxyToken(stableProf);
    expect(stableTok).not.toBe(oldTok);
    expect(peer.authToken).toBe(stableTok);

    const img = f.hub.uploads.saveUpload({ name: "p.png", mimeType: "image/png", bytes: TINY_PNG, ownerId: boot.deviceId });
    const cookie = (await api("/api/media/session", jsonReq("POST", undefined, oldTok))).headers.get("set-cookie")?.split(";")[0]!;
    const readImg = async () => expect(Buffer.from(await (await api(`/api/uploads/${img.id}`, { headers: { cookie }, signal: AbortSignal.timeout(8_000) })).arrayBuffer())).toEqual(TINY_PNG);
    await readImg();

    const lan = new URL(f.server.url).origin;
    const endpoints = [{ route: "lan" as const, origin: lan }, rEp];
    const topo = mkTopo(view.hubId, view.currentDeviceId, view.clusterEpoch ?? 1, [{
      nodeId: view.currentDeviceId, name: "P", role: "primary", priority: 0, online: true, spkiSHA256: tlsE.spkiSHA256, urls: [rUrl.origin, lan], endpoints,
    }]);
    const adv = async () => {
      f.hub.envManager.broadcastClusterTopology(topo);
      await vi.waitFor(() => expect(readPeerConfig(file)?.hubEndpoints).toEqual(endpoints), { timeout: 5_000 });
    };
    await adv();
    const env = f.hub.envManager.createExecutionEnv(boot.deviceId, rootDir, { sandboxed: false, executionMode: "trusted" });
    if (!(env instanceof RemoteExecutionEnv)) throw new Error("Expected RemoteExecutionEnv");
    let out = "";
    const child = await openProcess(env.connection, {
      cwd: rootDir, argv: [process.execPath, "-e", "require('node:readline').createInterface({input:process.stdin}).on('line',l=>console.log(process.pid,l))"],
      onStdout(b) {
        out += Buffer.from(b).toString();
      },
    });
    registerCleanup(() => {
      child.close();
      env.connection.close();
    });
    const echo = async (line: string) => {
      child.write(line + "\n");
      await vi.waitFor(() => expect(out.split(/\r?\n/)).toContain(`${child.pid} ${line}`), { timeout: 5_000 });
    };
    await echo("before");
    await peer.probeUpgradeNow();
    expect(peer.getActiveHubUrl()).toBe(rUrl.origin);
    peer.switchRouteOrigin(lan);
    await readImg();
    await readyAt(lan);
    await echo("after");
    child.closeStdin();
    await expect(child.exited).resolves.toBe(0);
    env.connection.close();

    peer.switchRouteOrigin(rUrl.origin);
    await readyAt(rUrl.origin);
    await adv();
    await vi.waitFor(async () => {
      await peer.probeUpgradeNow();
      expect(peer.getActiveHubUrl()).toBe(lan);
    }, { timeout: 8_000 });
    await readyAt(lan);
    await readImg();
    for (const [profile, token] of [[boot, oldTok], [stableProf, stableTok]] as const) {
      expect(() => claimDevicePeer(profile, file).close()).toThrow(DevicePeerInUseError);
      expect((await discoverDevicePeer(profile, token, file))?.url.port).toBe(String(peer.port));
      expect((await api("/api/topics", jsonReq("GET", undefined, token))).status).toBe(200);
    }
  }, 45_000);

  withConn("keeps registered mobile Env usable until staged replacement succeeds over TLS", async () => {
    const f = await startRtHub();
    const mobile = await mobileInv(f);
    const phone = await mobile.pair();
    const issue = (b?: unknown) => mobile.req("/api/mobile/connection/lease", "POST", b, phone.clientToken);
    const lease = async (b?: unknown) => {
      const r = await issue(b);
      expect(r.status).toBe(200);
      return ((await r.json()) as { lease: string }).lease;
    };
    const reg = async (prof: MobilePairingProfile, l: string, name: string, denied?: number, fields: Partial<Extract<EnvToHubControlMessage, { type: "env.register" }>> = {}) => {
      const ws = await openEnvWs(mobile);
      const res = once(ws, denied === undefined ? "message" : "close", { signal: AbortSignal.timeout(5_000) });
      ws.send(JSON.stringify({
        type: "env.register", envId: prof.deviceId, token: prof.envToken, name, connectionLease: l,
        rootDir: "", arch: "arm64", platform: "android", executionKind: "native-device",
        capabilities: ["android-device"], ...fields,
      }));
      const [val] = await res;
      if (denied !== undefined) expect(val).toBe(denied);
      else expect(JSON.parse(val.toString())).toMatchObject({ type: "hub.registered", envId: prof.deviceId });
      return ws;
    };
    const rev = async (ws: WebSocket, n: number) => {
      ws.send(JSON.stringify({
        type: "env.android_status",
        status: {
          version: 1, catalogVersion: 3, enabled: true, paused: false, revision: n,
          grants: ["device"], capabilities: [{ action: "system_info", available: true }],
        },
      }));
      await vi.waitFor(() => expect(f.hub.envManager.getEnvDescriptor(phone.deviceId)?.android?.revision).toBe(n), { timeout: 3_000 });
    };

    const actL = await lease();
    const active = await reg(phone, actL, "Active");
    for (const b of [{ mode: "unknown" }, { mode: null }, []]) expect((await issue(b)).status).toBe(400);
    await rev(active, 1);

    const staged = await lease({ mode: "staged" });
    await reg(phone, "invalid-lease", "Rej", 4009);
    await reg({ ...phone, envToken: "wrong" }, staged, "Untr", 4001);
    await reg(phone, staged, "Inv", 4002, { capabilities: ["fs"] });
    await rev(active, 2);

    const retired = once(active, "close", { signal: AbortSignal.timeout(5_000) });
    const next = await reg(phone, staged, "Repl");
    expect((await retired)[0]).toBe(4000);
    await reg(phone, actL, "Stale", 4009);
    await rev(next, 3);

    let cur = next;
    for (const b of [{ mode: "replace" }, {}, undefined]) {
      const fenced = once(cur, "close", { signal: AbortSignal.timeout(5_000) });
      const rep = await lease(b);
      expect((await fenced)[0]).toBe(4009);
      cur = await reg(phone, rep, "Imm");
    }
  });

  withConn("serves same public port across promotion/failback and releases without relay consent", async () => {
    const hubId = randomUUID();
    const [a, b] = [resolveClusterPaths(useTempDir("kulo-fo-a-")), resolveClusterPaths(useTempDir("kulo-fo-b-"))];
    const [first, second] = [cDev("first"), cDev("second")];
    const [p1, p2] = [await holdPort(), await holdPort()];
    first.publicAccess = { enabled: true, port: p1.port, customHost: "f.test", allowRelay: false };
    const sAcc = { enabled: true, port: p2.port, customHost: "s.test", externalPort: 8444 };
    second.publicAccess = { ...sAcc, allowRelay: false };
    const sPin = (second.mobileSpkiSHA256 = await ensureStandbyTlsIdentity(b.dataDir, hubId));
    wrJson(j(a.hubStateDir, "devices.json"), cState(hubId, first, second));
    const ingress = new PublicIngressManager();
    registerCleanup(() => ingress.stop());

    await p1.release();
    const primary = await startRtHub({ directory: a.dataDir });
    const e1 = await mobileInv(primary);
    const phone = await e1.pair();
    const pubProf = (await (await e1.req("/api/mobile/connection", "GET", undefined, phone.clientToken)).json()) as MobilePublicProfile;
    for (const prof of [phone, pubProf]) {
      expect(prof.endpointRevision).toBeGreaterThan(0);
      expect(prof.cluster).toEqual({ epoch: 1, primaryNodeId: first.id, preferredPrimaryNodeId: first.id });
      expect(prof.clusterHubs).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeId: first.id, role: "primary", spkiSHA256: e1.spkiSHA256 }),
        expect.objectContaining({
          nodeId: second.id, role: "standby", spkiSHA256: sPin,
          candidates: expect.arrayContaining([{ route: "public", origin: "https://s.test:8444", tlsPinned: true, priority: 1 }]),
        }),
      ]));
    }
    expect(sPin).not.toBe(e1.spkiSHA256);

    const adv = expect.arrayContaining([
      expect.objectContaining({ route: "lan", origin: e1.data.candidates.find((c) => c.route === "lan")!.origin }),
      expect.objectContaining({ route: "public", origin: `https://f.test:${p1.port}` }),
    ]);
    const regWs = await openEnvWs(e1);
    const regMsgs: HubToEnvControlMessage[] = [];
    regWs.on("message", (r) => regMsgs.push(JSON.parse(r.toString())));
    regWs.send(JSON.stringify({
      type: "env.register", envId: second.id, token: second.envToken, name: second.name, rootDir: second.rootDir,
      platform: "linux", arch: "x64", executionKind: "pi-env", capabilities: [], mobileSpkiSHA256: second.mobileSpkiSHA256,
    }));
    await vi.waitFor(() => expect(regMsgs.some((m) => m.type === "hub.cluster_topology")).toBe(true), { timeout: 5_000 });
    const ack = regMsgs.find((m) => m.type === "hub.registered")!;
    const chg = regMsgs.find((m) => m.type === "hub.cluster_topology")!;
    expect(regMsgs.indexOf(ack)).toBeLessThan(regMsgs.indexOf(chg));
    regWs.close();
    expect(ack).toMatchObject({ hubId, hubSpkiSHA256: e1.spkiSHA256, hubEndpoints: adv });
    expect(chg.topology.hubs.find((h) => h.nodeId === first.id)?.endpoints ?? ack.hubEndpoints).toEqual(adv);

    const peerWs = useTempDir("kulo-fo-peer-");
    const peerOn = async (entry: MobEntry, epoch: number, publicAccess: NodePublicAccessConfig) => {
      const cfg = buildDemotedPeerConfig({
        deviceId: second.id, name: second.name, hubUrl: entry.origin, rootDir: peerWs, publicAccess,
        selfTokens: { envToken: second.envToken, clientToken: second.clientToken, syncToken: second.syncToken! },
        cluster: mkTopo(hubId, first.id, epoch, [{
          nodeId: first.id, name: first.name, role: "primary", online: true, priority: 0,
          urls: [entry.origin], endpoints: [{ route: "lan", origin: entry.origin }], spkiSHA256: entry.spkiSHA256,
        }]),
      });
      expect([cfg.hubId, cfg.hubSpkiSHA256, cfg.publicAccess?.allowRelay]).toEqual([hubId, entry.spkiSHA256, publicAccess.allowRelay === true]);
      savePeerConfig(cfg, b.peerConfigPath);
      const peer = await startDevicePeer(cfg, {
        port: 0, configPath: b.peerConfigPath, publicIngress: ingress, mobileSpkiSHA256: sPin,
        upgradeCheckIntervalMs: 60_000, failoverProbeIntervalMs: 60_000,
      });
      registerCleanup(() => peer.close());
      await peer.ready;
      return peer;
    };
    const checkPort = (mode: "relay" | "local-hub", pin: string) => vi.waitFor(async () => {
      expect([ingress.mode, ingress.listenPort]).toEqual([mode, p2.port]);
      const info = await pinnedFetch(`https://127.0.0.1:${p2.port}/api/mobile/info`, undefined, { expectedSpkiSHA256: pin, timeoutMs: 1_500 });
      expect(await info.json()).toMatchObject({ hubId, spkiSHA256: pin });
    }, { timeout: 10_000 });

    const rAcc = { ...sAcc, allowRelay: true };
    const route = `/api/devices/${second.id}/public-access`;
    expect((await primary.admin(route, "PUT", rAcc)).status).toBe(200);
    await p2.release();
    const authPeer = await peerOn(e1, 1, rAcc);
    await checkPort("relay", e1.spkiSHA256);
    await vi.waitFor(() => expect(readPeerConfig(b.peerConfigPath)?.hubEndpoints).toEqual(adv));
    const listens = vi.spyOn(net.Server.prototype, "listen");
    await authPeer.close();
    expect(ingress.listenPort).toBe(p2.port);
    await primary.close();

    writeRep(b, readDev(a));
    await promote(b, second.id, 2, "failover");
    const prom = await startRtHub({ directory: b.dataDir, publicIngress: ingress });
    await checkPort("local-hub", sPin);
    await prom.close();
    expect(ingress.listenPort).toBe(p2.port);

    writeRep(a, readDev(b));
    await promote(a, first.id, 3, "handover");
    const rest = await startRtHub({ directory: a.dataDir });
    const e3 = await mobileInv(rest);
    expect(e3.spkiSHA256).toBe(e1.spkiSHA256);
    const dem = await peerOn(e3, 3, rAcc);
    await checkPort("relay", e1.spkiSHA256);
    expect(listens.mock.calls.some(([arg]) => arg === p2.port || (arg !== null && typeof arg === "object" && "port" in arg && arg.port === p2.port))).toBe(false);
    listens.mockRestore();
    await dem.close();

    expect((await rest.admin(route, "PUT", { ...sAcc, allowRelay: false })).status).toBe(200);
    await peerOn(e3, 3, sAcc);
    expect(ingress.isListening()).toBe(false);
    const rec = await holdPort(p2.port);
    await rec.release();
  }, 90_000);
});
