import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as protocol from "@kulo/protocol";
import * as relay from "@kulo/push-relay";

type Contract<T> = readonly [
  { parse(input: unknown): T; safeParse(input: unknown): { success: boolean } },
  (input: unknown) => relay.PushRelayValidation<T>,
];

const send = [protocol.PushRelaySendRequestSchema, relay.validatePushRelaySendRequest] as const;
const encrypted = [protocol.PushE2eeEnvelopeSchema, relay.validatePushRelayEncryptedEnvelope] as const;
const result = [protocol.PushRelaySendResponseSchema, relay.validatePushRelaySendResponse] as const;
const attest = [protocol.PushRelayAttestRequestSchema, relay.validatePushRelayAttestRequest] as const;
const assertKey = [protocol.PushRelayAssertRequestSchema, relay.validatePushRelayAssertRequest] as const;
const attestGrant = [protocol.PushRelayAttestResponseSchema, relay.validatePushRelayAttestResponse] as const;
const assertGrant = [protocol.PushRelayAssertResponseSchema, relay.validatePushRelayAssertResponse] as const;
const revoke = [protocol.PushRelayRevokeRequestSchema, relay.validatePushRelayRevokeRequest] as const;
const revoked = [protocol.PushRelayRevokeResponseSchema, relay.validatePushRelayRevokeResponse] as const;
const error = [protocol.PushRelayErrorResponseSchema, relay.validatePushRelayErrorResponse] as const;

function roundTrip<T>([schema, validate]: Contract<T>, wire: unknown): T {
  const fromProtocol = validate(JSON.parse(JSON.stringify(schema.parse(wire))));
  expect(fromProtocol).toStrictEqual({ ok: true, value: wire });
  const fromRelay = validate(wire);
  if (!fromRelay.ok) throw new Error(JSON.stringify(fromRelay.error));
  expect(schema.parse(JSON.parse(JSON.stringify(fromRelay.value)))).toStrictEqual(wire);
  return fromRelay.value;
}

function rejectBoth([schema, validate]: Contract<unknown>, wire: unknown) {
  expect({ protocol: schema.safeParse(wire).success, relay: validate(wire).ok })
    .toEqual({ protocol: false, relay: false });
}

const relayToken = "kpr1.fixture." + Buffer.alloc(29, 0xfb).toString("base64url");
const common = {
  relayToken, collapseIdHash: "hub.h." + "89abcdef".repeat(6),
  notificationId: "BDA2CF10-B3F1-4F68-B789-4BB531DC7454",
};
const background = { ...common, pushType: "e2ee_background" } as const;
const alert = {
  ...common, pushType: "e2ee_alert", locale: "zh", urgent: true, category: "KULO_PROACTIVE_PUSH",
} as const;
const envelope = {
  alg: "A256GCM", kid: "fixture_key-1", kv: 1,
  iv: Buffer.alloc(12, 0xfb).toString("base64url"), ct: Buffer.alloc(16).toString("base64url"),
} as const;
const grant = { relayToken, expiresAt: 1_900_000_000_123, grantGeneration: 3 };
const keyId = Buffer.alloc(32, 0xfb).toString("base64");
const registrations = [
  {
    challenge: Buffer.alloc(16, 0xfb).toString("base64url"), kind: "device", env: "sandbox",
    platform: "ios", bundleId: "io.kulo.app", apnsToken: "fe".repeat(32),
  },
  {
    challenge: Buffer.alloc(128, 0xff).toString("base64url"), kind: "device", env: "production",
    platform: "watchos", bundleId: "io.kulo.app.watchkitapp", apnsToken: "10".repeat(128),
  },
] as const;
const proof = Buffer.from([251, 255]).toString("base64url");
const accepted = { ok: true, status: 200, apnsId: "ab807856-8f8e-1423-1544-001122334455" };
const unregistered = {
  ...accepted, ok: false, status: 410, reason: "Unregistered", timestamp: 1_800_000_000_137,
};

const messages: [string, Contract<unknown>, object][] = [
  ["encrypted envelope", encrypted, envelope],
  ["locked-device alert", send, alert],
  ["encrypted alert", send, { ...alert, enc: envelope, badge: 0, expiration: 0 }],
  ["background wake-up", send, background],
  ["encrypted background", send, { ...background, enc: { ...envelope, v: 1 }, expiration: 1_800_000_017 }],
  ["APNs 200", result, accepted], ["APNs 410", result, unregistered],
  ["APNs retry", result, { ok: false, status: 429, reason: "TooManyRequests", retryAfterMs: 2500 }],
  ["attestation grant", attestGrant, grant], ["assertion grant", assertGrant, grant],
  ["revocation", revoke, { relayToken }], ["revocation receipt", revoked, { ok: true }],
  ["relay error", error, { ok: false, code: "rate_limited", retryAfterMs: 3500 }],
];
for (const device of registrations) {
  messages.push(
    [device.platform + " attestation", attest, { ...device, keyId, attestationObject: proof }],
    [device.platform + " assertion", assertKey, { ...device, keyId, assertion: proof }],
  );
}

describe("wire agreement between the Hub protocol and the standalone relay", () => {
  it.each(messages)("round-trips %s across both parsers", (_name, contract, wire) => {
    roundTrip(contract, wire);
  });

  it.each(messages)("rejects unknown fields on %s", (_name, contract, wire) => {
    rejectBoth(contract, { ...wire, topicId: "private-topic" });
  });

  it.each(registrations)("binds the same six $platform registration fields in the same UTF-8 bytes", device => {
    // Spell the wire prefix and separators independently of either implementation.
    const expected = Buffer.from("kulo.app-attest.v1\0" + device.challenge + "\0device\0" + device.env + "\0"
      + device.platform + "\0" + device.bundleId + "\0" + device.apnsToken, "utf8");
    const clientData = protocol.PushRelayClientDataSchema.parse(device);
    expect(Buffer.from(protocol.buildPushRelayClientData(clientData))).toEqual(expected);
    expect(Buffer.from(relay.buildCanonicalClientData(clientData))).toEqual(expected);
  });

  it("accepts the inclusive proof and sealed-token limits", () => {
    const device = { ...registrations[0], keyId };
    for (const length of [1, 65_536]) {
      const encoded = Buffer.alloc(length, 0xfb).toString("base64url");
      roundTrip(attest, { ...device, attestationObject: encoded });
      roundTrip(assertKey, { ...device, assertion: encoded });
    }
    const largest = "kpr1." + "k".repeat(64) + "." + Buffer.alloc(4096).toString("base64url");
    roundTrip(revoke, { relayToken: largest });
  });

  it("projects only generic localized text and opaque routing when a device key is locked", () => {
    const routing = { v: 2, id: common.notificationId, cid: common.collapseIdHash };
    for (const [locale, body] of [["zh", "你有一条新通知。"], ["en", "You have a new notification."]] as const) {
      const request = roundTrip(send, { ...alert, locale, urgent: false });
      expect(relay.buildApnsPushPayload(request)).toStrictEqual({
        aps: {
          alert: { title: "Kulo", body }, category: alert.category,
          sound: "default", "interruption-level": "active", "mutable-content": 0,
        },
        kulo: routing,
      });
    }
    expect(relay.buildApnsPushPayload(roundTrip(send, background))).toStrictEqual({
      aps: { "content-available": 1 }, kulo: routing,
    });
  });
});

const sendFailures: [string, unknown][] = [
  ["non-object", null], ["array", []], ["omitted pushType", common],
  ["unsupported pushType", { ...background, pushType: "liveactivity" }],
  ["free-form title", { ...alert, title: "preview" }], ["free-form body", { ...alert, body: "preview" }],
  ["plaintext destination", { ...background, clearedTopicId: "topic" }],
  ["alert-only fields on a background", { ...background, badge: 1 }],
  ["missing alert fields", { ...background, pushType: "e2ee_alert" }],
  ["invalid locale", { ...alert, locale: "de" }], ["non-boolean urgent flag", { ...alert, urgent: 1 }],
  ["unknown category", { ...alert, category: "CUSTOM" }], ["badge above 99", { ...alert, badge: 100 }],
  ["negative badge", { ...alert, badge: -1 }], ["fractional badge", { ...alert, badge: 0.5 }],
  ["negative expiration", { ...background, expiration: -1 }],
  ["unsafe expiration", { ...background, expiration: Number.MAX_SAFE_INTEGER + 1 }],
  ["unblinded collapse ID", { ...background, collapseIdHash: "hub.topic-123" }],
  ["uppercase collapse digest", { ...background, collapseIdHash: "hub.h." + "AB".repeat(24) }],
  ["truncated collapse digest", { ...background, collapseIdHash: common.collapseIdHash.slice(0, -1) }],
  ["legacy notification ID", { ...background, notificationId: "notification-1" }],
  ["non-v4 UUID", { ...background, notificationId: "BDA2CF10-B3F1-7F68-B789-4BB531DC7454" }],
  ["invalid UUID variant", { ...background, notificationId: "BDA2CF10-B3F1-4F68-7789-4BB531DC7454" }],
  ["unsealed token", { ...alert, relayToken: "invalid" }],
];
const envelopeFailures: [string, object][] = [
  ["unencrypted preview", { b: "private" }], ["device push key", { pushKey: "private" }],
  ["unknown version", { v: 2 }], ["unknown algorithm", { alg: "A128GCM" }],
  ["empty key identifier", { kid: "" }], ["oversized key identifier", { kid: "a".repeat(129) }],
  ["key version zero", { kv: 0 }], ["fractional key version", { kv: 1.5 }],
  ["short IV", { iv: Buffer.alloc(11).toString("base64url") }], ["padded IV", { iv: envelope.iv + "=" }],
  ["short authentication tag", { ct: Buffer.alloc(15).toString("base64url") }],
  ["unused ciphertext tail bits", { ct: "A".repeat(21) + "B" }],
  ["invalid ciphertext length", { ct: "A".repeat(25) }], ["padded ciphertext", { ct: envelope.ct + "==" }],
  ["oversized ciphertext", { ct: Buffer.alloc(2701).toString("base64url") }],
];
const registrationFailures: [string, object][] = [
  ["non-device kind", { kind: "liveactivity" }], ["unknown environment", { env: "development" }],
  ["unknown platform", { platform: "other" }], ["wrong bundle for platform", { bundleId: "io.kulo.app.watchkitapp" }],
  ["third-party bundle", { bundleId: "other.app" }], ["uppercase APNs token", { apnsToken: "AF".repeat(32) }],
  ["short APNs token", { apnsToken: "af".repeat(31) }], ["long APNs token", { apnsToken: "af".repeat(129) }],
  ["odd-length APNs token", { apnsToken: "a".repeat(65) }], ["invalid APNs token hex", { apnsToken: "xy".repeat(32) }],
  ["short challenge", { challenge: Buffer.alloc(15).toString("base64url") }],
  ["long challenge", { challenge: Buffer.alloc(129).toString("base64url") }],
  ["noncanonical challenge tail", { challenge: "A".repeat(21) + "B" }],
  ["unpadded Apple key identifier", { keyId: keyId.slice(0, -1) }],
  ["noncanonical Apple key identifier tail", { keyId: "A".repeat(42) + "B=" }],
  ["base64url Apple key identifier", { keyId: Buffer.alloc(32, 0xfb).toString("base64url") + "=" }],
];
const sealed = Buffer.alloc(29).toString("base64url");
const tokenFailures: [string, string][] = [
  ["unknown version", "kpr2.seal." + sealed], ["missing seal key", "kpr1.." + sealed],
  ["oversized seal key", "kpr1." + "k".repeat(65) + "." + sealed], ["trailing segment", relayToken + ".extra"],
  ["undersized sealed body", "kpr1.seal." + Buffer.alloc(28).toString("base64url")],
  ["oversized sealed body", "kpr1.seal." + Buffer.alloc(4097).toString("base64url")],
  ["padded sealed body", "kpr1.seal." + sealed + "="], ["unused sealed tail bits", "kpr1.seal." + sealed.slice(0, -1) + "B"],
];

describe("invalid relay messages", () => {
  it.each(sendFailures)("rejects a send request with %s", (_name, wire) => rejectBoth(send, wire));

  it.each(envelopeFailures)("rejects an encrypted envelope with %s on both routes", (_name, fields) => {
    const enc = { ...envelope, ...fields };
    rejectBoth(encrypted, enc);
    rejectBoth(send, { ...alert, enc });
    rejectBoth(send, { ...background, enc });
  });

  it.each(registrationFailures)("rejects %s during attestation and assertion", (_name, fields) => {
    const device = { ...registrations[0], keyId, ...fields };
    rejectBoth(attest, { ...device, attestationObject: proof });
    rejectBoth(assertKey, { ...device, assertion: proof });
  });

  it("rejects a phone bundle on a watch and forbids exchanging the two proof fields", () => {
    const watch = { ...registrations[1], keyId };
    rejectBoth(attest, { ...watch, bundleId: "io.kulo.app", attestationObject: proof });
    rejectBoth(assertKey, { ...watch, bundleId: "io.kulo.app", assertion: proof });
    rejectBoth(attest, { ...watch, assertion: proof });
    rejectBoth(assertKey, { ...watch, attestationObject: proof });
  });

  it.each([["empty", ""], ["bad tail", "_x"], ["padded", "/w=="], ["oversized", Buffer.alloc(65_537).toString("base64url")]])(
    "rejects %s proof encoding on both registration operations", (_name, invalid) => {
      const device = { ...registrations[0], keyId };
      rejectBoth(attest, { ...device, attestationObject: invalid });
      rejectBoth(assertKey, { ...device, assertion: invalid });
    },
  );
  it.each(tokenFailures)("rejects a relay token with %s wherever used", (_name, invalid) => {
    rejectBoth(send, { ...background, relayToken: invalid });
    rejectBoth(revoke, { relayToken: invalid });
    for (const contract of [attestGrant, assertGrant]) rejectBoth(contract, { ...grant, relayToken: invalid });
  });
  it("rejects inconsistent receipts, grant and retry metadata", () => {
    rejectBoth(result, { ...accepted, ok: false });
    rejectBoth(result, { ...unregistered, ok: true });
    for (const fields of [{ status: 99 }, { status: 600 }, { status: 199.5 }, { apnsId: "not-an-apple-id" },
      { reason: "arbitrary reason text" }, { timestamp: -1 }, { retryAfterMs: 0.5 }]) {
      rejectBoth(result, { ...unregistered, ...fields });
    }
    for (const contract of [attestGrant, assertGrant]) {
      rejectBoth(contract, { ...grant, expiresAt: -1 });
      rejectBoth(contract, { ...grant, grantGeneration: 0 });
    }
    rejectBoth(revoke, {});
    rejectBoth(revoked, { ok: false });
    for (const fields of [{ ok: true }, { code: "BadRequest" }, { code: "a".repeat(65) }, { retryAfterMs: -1 }]) {
      rejectBoth(error, { ok: false, code: "bad_request", ...fields });
    }
  });
});

const vectors: protocol.PushE2eeVectors = JSON.parse(readFileSync(
  new URL("../packages/protocol/fixtures/push-e2ee-vectors.json", import.meta.url), "utf8",
));
// The fixture schema reorders APS keys. Preserve the raw JSON order for the on-wire byte comparison.
protocol.PushE2eeVectorsSchema.parse(vectors);
type Vector = protocol.PushE2eeVectors["cases"][number];
const pushKey = Buffer.from(vectors.pushKeyB64Url, "base64url");

function vectorRequest({ apns: { aps, kulo } }: Vector): protocol.PushRelaySendRequest {
  const fields = { relayToken, notificationId: kulo.id, collapseIdHash: kulo.cid, enc: kulo.enc };
  if ("content-available" in aps) return { ...fields, pushType: "e2ee_background" };
  return {
    ...fields, pushType: "e2ee_alert", category: aps.category, badge: aps.badge,
    locale: aps.alert.body === "你有一条新通知。" ? "zh" : "en",
    urgent: aps["interruption-level"] === "time-sensitive",
  };
}

function decryptVector(vector: Vector, aad: protocol.PushE2eeAadInput): Buffer {
  const { ct, iv } = vector.apns.kulo.enc;
  const sealed = Buffer.from(ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", pushKey, Buffer.from(iv, "base64url"));
  decipher.setAAD(protocol.buildPushE2eeAad(aad));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
}

describe("shared E2EE and APNs wire vectors", () => {
  it("retains the independent inner, ciphertext and serialized APNs limits", () => {
    expect(protocol.MAX_RELAY_INNER_PLAINTEXT_BYTES).toBe(2684);
    expect(protocol.MAX_RELAY_ENC_CT_B64URL_CHARS).toBe(3600);
    expect([protocol.MAX_RELAY_ENC_CT_DECODED_BYTES, relay.MAX_RELAY_ENC_CT_DECODED_BYTES]).toEqual([2700, 2700]);
    expect([protocol.APNS_MAX_PAYLOAD_BYTES, relay.APNS_MAX_PAYLOAD_BYTES]).toEqual([4096, 4096]);
    expect(vectors.cases.map(v => v.innerBytes)).toEqual(expect.arrayContaining([2683, 2684, 2685]));
    expect(vectors.cases.map(v => v.apnsBytes)).toEqual(expect.arrayContaining([4095, 4096, 4097]));
  });

  it.each(vectors.cases)("$name matches the envelope, stage-specific decisions and serialized UTF-8 bytes", vector => {
    const { id, cid, enc } = vector.apns.kulo;
    const aad = { kid: enc.kid, kv: enc.kv, id, cid };
    const ct = Buffer.from(enc.ct, "base64url");
    const expected = Buffer.from(JSON.stringify(vector.apns), "utf8");
    expect(expected.length).toBe(vector.apnsBytes);
    expect(Buffer.byteLength(vector.innerJson, "utf8")).toBe(vector.innerBytes);
    expect(ct.length).toBe(vector.ctBytes);
    expect(enc.ct.length).toBe(vector.ctChars);
    expect(ct.subarray(-16).toString("hex")).toBe(vector.tagHex);
    expect(aad).toStrictEqual(vector.aad);
    expect(Buffer.from(protocol.buildPushE2eeAad(aad)).toString("hex")).toBe(vector.aadHex);
    expect(decryptVector(vector, aad)).toEqual(Buffer.from(vector.innerJson, "utf8"));
    expect(protocol.PushE2eeInnerPayloadSchema.safeParse(JSON.parse(vector.innerJson)).success).toBe(vector.fitsInner);
    expect(protocol.apnsPayloadByteLength(vector.apns)).toBe(vector.apnsBytes);
    expect(protocol.fitsApnsPayloadBudget(vector.apns)).toBe(vector.fitsApns);
    expect(relay.fitsApnsPayloadBudget(vector.apns)).toBe(vector.fitsApns);

    const wire = vectorRequest(vector);
    if (!vector.fitsEnvelope) {
      rejectBoth(encrypted, enc);
      rejectBoth(send, wire);
      expect(() => relay.buildApnsPushPayload(wire)).toThrow(/^invalid_request$/);
      return;
    }
    roundTrip(encrypted, enc);
    const request = roundTrip(send, wire);
    if (!vector.fitsApns) {
      expect(() => relay.buildApnsPushPayload(request)).toThrow(/^payload_too_large$/);
      return;
    }
    expect(Buffer.from(JSON.stringify(relay.buildApnsPushPayload(request)), "utf8")).toEqual(expected);
  });

  it.each(vectors.collapseCases)("preserves the blinded $kind collapse ID for $rawId", async vector => {
    const cid = await protocol.blindCollapseId(vector.kind, vector.rawId, pushKey);
    expect(cid).toBe(vector.expected);
    const request = roundTrip(send, { ...background, collapseIdHash: cid });
    expect(relay.buildApnsPushPayload(request)).toMatchObject({ kulo: { cid: vector.expected } });
  });

  it.each(vectors.aadTamperCases)("rejects decryption with modified AAD #%# for $caseName", ({ caseName, aad }) => {
    const vector = vectors.cases.find(v => v.name === caseName);
    if (!vector) throw new Error("Missing vector " + caseName);
    expect(() => decryptVector(vector, aad)).toThrow();
  });
});

it("ships its own Apache 2.0 license and requires no other runtime package", () => {
  const base = new URL("../packages/push-relay/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("package.json", base), "utf8"));
  const license = readFileSync(new URL("LICENSE", base), "utf8");
  expect(manifest.name).toBe("@kulo/push-relay");
  expect(manifest.license).toBe("Apache-2.0");
  expect(license).toMatch(/Apache License\s+Version 2\.0, January 2004/);
  expect(license).toContain("END OF TERMS AND CONDITIONS");
  expect(Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })).toEqual([]);
  expect(manifest.bundledDependencies ?? manifest.bundleDependencies ?? []).toEqual([]);
  const kuloDevDeps = Object.keys(manifest.devDependencies ?? {}).filter(name => name.startsWith("@kulo/"));
  expect(kuloDevDeps.every(name => name === "@kulo/edge-core")).toBe(true);
  if (kuloDevDeps.includes("@kulo/edge-core")) {
    const edgeBase = new URL("../packages/edge-core/", import.meta.url);
    const edgeManifest = JSON.parse(readFileSync(new URL("package.json", edgeBase), "utf8"));
    const edgeLicense = readFileSync(new URL("LICENSE", edgeBase), "utf8");
    expect(edgeManifest.license).toBe("Apache-2.0");
    expect(edgeLicense).toMatch(/Apache License\s+Version 2\.0, January 2004/);
    expect(Object.keys({ ...edgeManifest.dependencies, ...edgeManifest.peerDependencies, ...edgeManifest.optionalDependencies })).toEqual([]);
    expect(Object.keys(edgeManifest.devDependencies ?? {}).filter(name => name.startsWith("@kulo/"))).toEqual([]);
  }
});
