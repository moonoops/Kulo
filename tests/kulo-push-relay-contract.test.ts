import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as P from "@kulo/protocol";
import * as R from "@kulo/push-relay";

type Contract<T = unknown> = readonly [
  { parse(x: unknown): T; safeParse(x: unknown): { success: boolean } },
  (x: unknown) => R.PushRelayValidation<T>,
];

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
function roundTrip<T>([s, v]: Contract<T>, wire: unknown): T {
  expect(v(clone(s.parse(wire)))).toStrictEqual({ ok: true, value: wire });
  const out = v(wire);
  if (!out.ok) throw new Error(JSON.stringify(out.error));
  expect(s.parse(clone(out.value))).toStrictEqual(wire);
  return out.value;
}
function rejectBoth([s, v]: Contract, wire: unknown) {
  expect([s.safeParse(wire).success, v(wire).ok]).toEqual([false, false]);
}

const tok = "kpr1.fixture." + b64u(29, 0xfb);
const cid0 = "hub.h." + "89abcdef".repeat(6);
const nid0 = "BDA2CF10-B3F1-4F68-B789-4BB531DC7454";
const base = { relayToken: tok, collapseIdHash: cid0, notificationId: nid0 };
const bg = { ...base, pushType: "e2ee_background" } as const;
const alert = { ...base, pushType: "e2ee_alert", locale: "zh", urgent: true, category: "KULO_PROACTIVE_PUSH" } as const;
const env = { alg: "A256GCM", kid: "fixture_key-1", kv: 1, iv: b64u(12, 0xfb), ct: b64u(16) } as const;
const grant = { relayToken: tok, expiresAt: 1_900_000_000_123, grantGeneration: 3 };
const keyId = Buffer.alloc(32, 0xfb).toString("base64");
const regs = [
  { challenge: b64u(16, 0xfb), kind: "device", env: "sandbox", platform: "ios", bundleId: "io.kulo.app", apnsToken: "fe".repeat(32) },
  { challenge: b64u(128, 0xff), kind: "device", env: "production", platform: "watchos", bundleId: "io.kulo.app.watchkitapp", apnsToken: "10".repeat(128) },
] as const;
const proof = Buffer.from([251, 255]).toString("base64url");
const okRes = { ok: true, status: 200, apnsId: "ab807856-8f8e-1423-1544-001122334455" };
const unreg = { ...okRes, ok: false, status: 410, reason: "Unregistered", timestamp: 1_800_000_000_137 };

const validMsgs: [string, Contract, object][] = [
  ["enc", C.enc, env], ["locked alert", C.send, alert], ["enc alert", C.send, { ...alert, enc: env, badge: 0, expiration: 0 }],
  ["bg", C.send, bg], ["enc bg", C.send, { ...bg, enc: { ...env, v: 1 }, expiration: 1_800_000_017 }],
  ["200", C.res, okRes], ["410", C.res, unreg], ["429", C.res, { ok: false, status: 429, reason: "TooManyRequests", retryAfterMs: 2500 }],
  ["attRes", C.attRes, grant], ["asrRes", C.asrRes, grant], ["revoke", C.revoke, { relayToken: tok }],
  ["revRes", C.revRes, { ok: true }], ["err", C.err, { ok: false, code: "rate_limited", retryAfterMs: 3500 }],
  ...regs.flatMap((d): [string, Contract, object][] => [
    [d.platform + " att", C.attest, { ...d, keyId, attestationObject: proof }],
    [d.platform + " asr", C.assert, { ...d, keyId, assertion: proof }],
  ]),
];

describe("wire agreement between Hub protocol and standalone relay", () => {
  it.each(validMsgs)("round-trips %s and rejects unknown fields", (_n, c, w) => {
    roundTrip(c, w);
    rejectBoth(c, { ...w, topicId: "private-topic" });
  });

  it("binds six registration fields, accepts inclusive limits, and projects locked payloads", () => {
    for (const d of regs) {
      const raw = ["kulo.app-attest.v1", d.challenge, "device", d.env, d.platform, d.bundleId, d.apnsToken].join("\0");
      const exp = Buffer.from(raw, "utf8");
      const p = P.PushRelayClientDataSchema.parse(d);
      expect([Buffer.from(P.buildPushRelayClientData(p)), Buffer.from(R.buildCanonicalClientData(p))]).toEqual([exp, exp]);
    }
    const dev = { ...regs[0], keyId };
    for (const len of [1, 65_536]) {
      const enc = b64u(len, 0xfb);
      roundTrip(C.attest, { ...dev, attestationObject: enc });
      roundTrip(C.assert, { ...dev, assertion: enc });
    }
    roundTrip(C.revoke, { relayToken: "kpr1." + "k".repeat(64) + "." + b64u(4096) });
    const kulo = { v: 2, id: nid0, cid: cid0 };
    for (const [locale, body] of [["zh", "你有一条新通知。"], ["en", "You have a new notification."]] as const) {
      const req = roundTrip(C.send, { ...alert, locale, urgent: false });
      const aps = {
        alert: { title: "Kulo", body }, category: alert.category, sound: "default",
        "interruption-level": "active", "mutable-content": 0,
      };
      expect(R.buildApnsPushPayload(req)).toStrictEqual({ aps, kulo });
    }
    expect(R.buildApnsPushPayload(roundTrip(C.send, bg))).toStrictEqual({ aps: { "content-available": 1 }, kulo });
  });
});

const sealed = b64u(29);
const sendBad: unknown[] = [
  null, [], base, { ...bg, pushType: "liveactivity" }, { ...alert, title: "p" }, { ...alert, body: "p" },
  { ...bg, clearedTopicId: "t" }, { ...bg, badge: 1 }, { ...bg, pushType: "e2ee_alert" }, { ...alert, locale: "de" },
  { ...alert, urgent: 1 }, { ...alert, category: "CUSTOM" }, { ...alert, badge: 100 }, { ...alert, badge: -1 },
  { ...alert, badge: 0.5 }, { ...bg, expiration: -1 }, { ...bg, expiration: Number.MAX_SAFE_INTEGER + 1 },
  { ...bg, collapseIdHash: "hub.topic-123" }, { ...bg, collapseIdHash: "hub.h." + "AB".repeat(24) },
  { ...bg, collapseIdHash: cid0.slice(0, -1) }, { ...bg, notificationId: "notification-1" },
  { ...bg, notificationId: "BDA2CF10-B3F1-7F68-B789-4BB531DC7454" },
  { ...bg, notificationId: "BDA2CF10-B3F1-4F68-7789-4BB531DC7454" }, { ...alert, relayToken: "invalid" },
];
const envBad: object[] = [
  { b: "p" }, { pushKey: "p" }, { v: 2 }, { alg: "A128GCM" }, { kid: "" }, { kid: "a".repeat(129) },
  { kv: 0 }, { kv: 1.5 }, { iv: b64u(11) }, { iv: env.iv + "=" }, { ct: b64u(15) },
  { ct: "A".repeat(21) + "B" }, { ct: "A".repeat(25) }, { ct: env.ct + "==" }, { ct: b64u(2701) },
];
const regBad: object[] = [
  { kind: "liveactivity" }, { env: "development" }, { platform: "other" }, { bundleId: "io.kulo.app.watchkitapp" },
  { bundleId: "other.app" }, { apnsToken: "AF".repeat(32) }, { apnsToken: "af".repeat(31) }, { apnsToken: "af".repeat(129) },
  { apnsToken: "a".repeat(65) }, { apnsToken: "xy".repeat(32) }, { challenge: b64u(15) }, { challenge: b64u(129) },
  { challenge: "A".repeat(21) + "B" }, { keyId: keyId.slice(0, -1) }, { keyId: "A".repeat(42) + "B=" },
  { keyId: b64u(32, 0xfb) + "=" },
];
const tokBad = [
  "kpr2.seal." + sealed, "kpr1.." + sealed, "kpr1." + "k".repeat(65) + "." + sealed, tok + ".extra",
  "kpr1.seal." + b64u(28), "kpr1.seal." + b64u(4097), "kpr1.seal." + sealed + "=",
  "kpr1.seal." + sealed.slice(0, -1) + "B",
];

describe("invalid relay messages", () => {
  it.each(sendBad)("rejects send vector #%#", (w) => rejectBoth(C.send, w));
  it.each(envBad)("rejects envelope #%#", (f) => {
    const bad = { ...env, ...f };
    for (const [c, w] of [[C.enc, bad], [C.send, { ...alert, enc: bad }], [C.send, { ...bg, enc: bad }]] as const) {
      rejectBoth(c, w);
    }
  });
  it.each(regBad)("rejects registration #%#", (f) => {
    const dev = { ...regs[0], keyId, ...f };
    rejectBoth(C.attest, { ...dev, attestationObject: proof });
    rejectBoth(C.assert, { ...dev, assertion: proof });
  });

  it("rejects watch/proof mismatches, bad tokens, receipts, grants, and errors", () => {
    const w = { ...regs[1], keyId };
    const singlePairs = [
      [C.attest, { ...w, bundleId: "io.kulo.app", attestationObject: proof }],
      [C.assert, { ...w, bundleId: "io.kulo.app", assertion: proof }],
      [C.attest, { ...w, assertion: proof }], [C.assert, { ...w, attestationObject: proof }],
      [C.res, { ...okRes, ok: false }], [C.res, { ...unreg, ok: true }], [C.revoke, {}], [C.revRes, { ok: false }],
    ] as const;
    for (const [c, p] of singlePairs) rejectBoth(c, p);
    for (const bad of ["", "_x", "/w==", b64u(65_537)]) {
      rejectBoth(C.attest, { ...regs[0], keyId, attestationObject: bad });
      rejectBoth(C.assert, { ...regs[0], keyId, assertion: bad });
    }
    for (const bad of tokBad) {
      const uses = [
        [C.send, { ...bg, relayToken: bad }], [C.revoke, { relayToken: bad }],
        [C.attRes, { ...grant, relayToken: bad }], [C.asrRes, { ...grant, relayToken: bad }],
      ] as const;
      for (const [c, p] of uses) rejectBoth(c, p);
    }
    const badRes = [
      { status: 99 }, { status: 600 }, { status: 199.5 }, { apnsId: "not-an-apple-id" },
      { reason: "arbitrary reason text" }, { timestamp: -1 }, { retryAfterMs: 0.5 },
    ];
    for (const f of badRes) rejectBoth(C.res, { ...unreg, ...f });
    for (const c of [C.attRes, C.asrRes]) {
      for (const f of [{ expiresAt: -1 }, { grantGeneration: 0 }]) rejectBoth(c, { ...grant, ...f });
    }
    const badErr = [{ ok: true }, { code: "BadRequest" }, { code: "a".repeat(65) }, { retryAfterMs: -1 }];
    for (const f of badErr) rejectBoth(C.err, { ok: false, code: "bad_request", ...f });
  });
});

const vecUrl = new URL("../packages/protocol/fixtures/push-e2ee-vectors.json", import.meta.url);
const vectors: P.PushE2eeVectors = JSON.parse(readFileSync(vecUrl, "utf8"));
P.PushE2eeVectorsSchema.parse(vectors);
type Vec = P.PushE2eeVectors["cases"][number];
const pushKey = Buffer.from(vectors.pushKeyB64Url, "base64url");

function toWire({ apns: { aps, kulo } }: Vec): P.PushRelaySendRequest {
  const f = { relayToken: tok, notificationId: kulo.id, collapseIdHash: kulo.cid, enc: kulo.enc };
  if ("content-available" in aps) return { ...f, pushType: "e2ee_background" };
  return {
    ...f, pushType: "e2ee_alert", category: aps.category, badge: aps.badge,
    locale: aps.alert.body === "你有一条新通知。" ? "zh" : "en",
    urgent: aps["interruption-level"] === "time-sensitive",
  };
}
function decryptVec(v: Vec, aad: P.PushE2eeAadInput): Buffer {
  const sealedBytes = Buffer.from(v.apns.kulo.enc.ct, "base64url");
  const dec = createDecipheriv("aes-256-gcm", pushKey, Buffer.from(v.apns.kulo.enc.iv, "base64url"));
  dec.setAAD(P.buildPushE2eeAad(aad));
  dec.setAuthTag(sealedBytes.subarray(-16));
  return Buffer.concat([dec.update(sealedBytes.subarray(0, -16)), dec.final()]);
}

describe("shared E2EE, APNs wire vectors, and Apache-2.0 package contract", () => {
  it("retains limits, collapse/AAD tamper cases, and Apache-2.0 + @kulo/edge-core contract", async () => {
    expect([
      P.MAX_RELAY_INNER_PLAINTEXT_BYTES, P.MAX_RELAY_ENC_CT_B64URL_CHARS,
      P.MAX_RELAY_ENC_CT_DECODED_BYTES, R.MAX_RELAY_ENC_CT_DECODED_BYTES,
      P.APNS_MAX_PAYLOAD_BYTES, R.APNS_MAX_PAYLOAD_BYTES,
    ]).toEqual([2684, 3600, 2700, 2700, 4096, 4096]);
    expect(vectors.cases.map((v) => v.innerBytes)).toEqual(expect.arrayContaining([2683, 2684, 2685]));
    expect(vectors.cases.map((v) => v.apnsBytes)).toEqual(expect.arrayContaining([4095, 4096, 4097]));
    for (const v of vectors.collapseCases) {
      const cid = await P.blindCollapseId(v.kind, v.rawId, pushKey);
      expect(cid).toBe(v.expected);
      expect(R.buildApnsPushPayload(roundTrip(C.send, { ...bg, collapseIdHash: cid }))).toMatchObject({ kulo: { cid: v.expected } });
    }
    for (const { caseName, aad } of vectors.aadTamperCases) {
      const v = vectors.cases.find((x) => x.name === caseName)!;
      expect(() => decryptVec(v, aad)).toThrow();
    }
    const checkApache = (dir: string, allowEdge: boolean) => {
      const baseUrl = new URL(`../packages/${dir}/`, import.meta.url);
      const pkg = JSON.parse(readFileSync(new URL("package.json", baseUrl), "utf8"));
      const lic = readFileSync(new URL("LICENSE", baseUrl), "utf8");
      expect(pkg.license).toBe("Apache-2.0");
      expect(lic).toMatch(/Apache License\s+Version 2\.0, January 2004/);
      expect(lic).toContain("END OF TERMS AND CONDITIONS");
      expect(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })).toEqual([]);
      const kuloDev = Object.keys(pkg.devDependencies ?? {}).filter((n) => n.startsWith("@kulo/"));
      expect(allowEdge ? kuloDev.every((n) => n === "@kulo/edge-core") : kuloDev.length === 0).toBe(true);
      return { pkg, kuloDev };
    };
    const relay = checkApache("push-relay", true);
    expect(relay.pkg.name).toBe("@kulo/push-relay");
    expect(relay.pkg.bundledDependencies ?? relay.pkg.bundleDependencies ?? []).toEqual([]);
    if (relay.kuloDev.includes("@kulo/edge-core")) checkApache("edge-core", false);
  });

  it.each(vectors.cases)("$name matches envelope, decisions, and UTF-8 bytes", (v) => {
    const { id, cid, enc } = v.apns.kulo;
    const aad = { kid: enc.kid, kv: enc.kv, id, cid };
    const ct = Buffer.from(enc.ct, "base64url");
    const expected = Buffer.from(JSON.stringify(v.apns), "utf8");
    expect([
      expected.length, Buffer.byteLength(v.innerJson, "utf8"), ct.length, enc.ct.length,
      ct.subarray(-16).toString("hex"),
    ]).toEqual([v.apnsBytes, v.innerBytes, v.ctBytes, v.ctChars, v.tagHex]);
    expect([aad, Buffer.from(P.buildPushE2eeAad(aad)).toString("hex"), decryptVec(v, aad).toString("utf8")])
      .toEqual([v.aad, v.aadHex, v.innerJson]);
    expect([
      P.PushE2eeInnerPayloadSchema.safeParse(JSON.parse(v.innerJson)).success,
      P.apnsPayloadByteLength(v.apns), P.fitsApnsPayloadBudget(v.apns), R.fitsApnsPayloadBudget(v.apns),
    ]).toEqual([v.fitsInner, v.apnsBytes, v.fitsApns, v.fitsApns]);
    const wire = toWire(v);
    if (!v.fitsEnvelope) {
      rejectBoth(C.enc, enc);
      rejectBoth(C.send, wire);
      expect(() => R.buildApnsPushPayload(wire)).toThrow(/^invalid_request$/);
      return;
    }
    roundTrip(C.enc, enc);
    const req = roundTrip(C.send, wire);
    if (!v.fitsApns) {
      expect(() => R.buildApnsPushPayload(req)).toThrow(/^payload_too_large$/);
      return;
    }
    expect(Buffer.from(JSON.stringify(R.buildApnsPushPayload(req)), "utf8")).toEqual(expected);
  });
});
