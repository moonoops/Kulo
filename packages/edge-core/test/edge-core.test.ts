// SPDX-License-Identifier: Apache-2.0
import { randomBytes, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  APPLE_APP_ATTEST_ROOT_PEM, base64Decode, base64Encode, base64UrlDecode, base64UrlEncode,
  concatBytes, constantTimeEqual, createSealKeyRing, decodeCbor, decodeCborPrefix,
  derEcdsaToP1363, hexDecode, hexEncode, parseSealKeyRing, sealAesGcmToken,
  unsealAesGcmToken, utf8Decode, utf8Encode, verifyCoreAppAttestAssertion,
  verifyCoreAppAttestAttestation, type SealTokenCodec,
} from "../src/index.js";
import {
  buildAppleAssertion, buildAppleAttestation, checkEdgePackageIsolation,
  createAppleDevice, createAttestAuthority, TEST_TEAM,
} from "./fixtures.js";

const NOW = Date.UTC(2026, 2, 15, 12, 0, 0);

describe("@kulo/edge-core primitives", () => {
  it("pins Apple App Attest Root CA fingerprint and enforces strict base64/hex/utf8/constantTimeEqual", () => {
    const cert = new X509Certificate(APPLE_APP_ATTEST_ROOT_PEM);
    expect(cert.fingerprint256.replaceAll(":", "").toLowerCase())
      .toBe("1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932");
    for (const [encoded, text] of [["", ""], ["Zg==", "f"], ["Zm8=", "fo"], ["Zm9v", "foo"]]) {
      expect(base64Encode(utf8Encode(text!))).toBe(encoded);
      expect(utf8Decode(base64Decode(encoded!))).toBe(text);
    }
    for (const bad of ["A", "AA", "AA=", "AA==\n", "A=A=", "AB==", "AAB=", "____", " A==", "A==="]) {
      expect(() => base64Decode(bad)).toThrow();
    }
    for (const bad of ["A", "AR", "AAB", "+w", "_w=", "--\n", "A/A"]) expect(() => base64UrlDecode(bad)).toThrow();
    const big = randomBytes(300_001);
    expect(base64Encode(big)).toBe(big.toString("base64"));
    expect(Buffer.from(base64UrlDecode(base64UrlEncode(big)))).toEqual(big);
    expect(hexEncode(hexDecode("cAbA00"))).toBe("caba00");
    expect(() => hexDecode("ffc")).toThrow();
    expect(() => hexDecode("g0")).toThrow();
    expect(utf8Decode(utf8Encode("\uFEFF🧭字"))).toBe("\uFEFF🧭字");
    expect(() => utf8Decode(Uint8Array.of(0xc3, 0x28))).toThrow();
    const b = Uint8Array.of(1, 2, 3);
    expect(concatBytes(b.subarray(1), b.subarray(0, 1))).toEqual(Uint8Array.of(2, 3, 1));
    expect(constantTimeEqual(b, b.slice())).toBe(true);
    for (const diff of [Uint8Array.of(1, 2, 4), Uint8Array.of(1, 2, 3, 0)]) expect(constantTimeEqual(b, diff)).toBe(false);
    expect(constantTimeEqual(new Uint8Array(), Uint8Array.of(0))).toBe(false);
  });

  it("enforces deterministic CBOR decoding and minimal ECDSA DER->P1363 scalars at 32 and 48 bytes", () => {
    const map = Uint8Array.of(0xa2, 1, 0x82, 0xf4, 0xf5, 0x21, 0x42, 0xff, 0x80);
    const framed = concatBytes(Uint8Array.of(0), map, Uint8Array.of(0xf6));
    const item = decodeCborPrefix(framed, 1, { maxBytes: map.length, maxCollectionLength: 2 });
    expect(item.bytesRead).toBe(map.length);
    expect(item.value).toEqual(new Map<unknown, unknown>([[1, [false, true]], [-2, Uint8Array.of(255, 128)]]));
    expect(decodeCborPrefix(framed, 1 + item.bytesRead).value).toBeNull();
    expect(() => decodeCborPrefix(framed, 1, { maxBytes: map.length - 1 })).toThrow();
    expect(() => decodeCbor(map, { maxCollectionLength: 1 })).toThrow();
    expect(decodeCbor(concatBytes(Uint8Array.of(0xa1, 0x69), utf8Encode("__proto__"), Uint8Array.of(0x61, 0x78))))
      .toEqual(new Map([["__proto__", "x"]]));
    for (const bad of [[0x01, 0x00], [0x42, 0x01], [0x9f, 0x01, 0xff], [0xa2, 1, 2, 1, 3], [0x18, 1], [0x61, 0xff],
      [...Array<number>(18).fill(0x81), 0]]) {
      expect(() => decodeCbor(Uint8Array.from(bad))).toThrow();
    }
    for (const [size, order] of [
      [32, "ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"],
      [48, "ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973"],
    ] as const) {
      const sig = (r: Uint8Array) => Uint8Array.of(0x30, r.length + 5, 2, r.length, ...r, 2, 1, 1);
      const max = hexDecode((BigInt("0x" + order) - 1n).toString(16));
      const out = derEcdsaToP1363(sig(Uint8Array.of(0, ...max)), size);
      expect(out.subarray(0, size)).toEqual(max);
      expect(out.subarray(size)).toEqual(Uint8Array.of(...new Uint8Array(size - 1), 1));
      for (const bad of [[], [0], [0x80], [0, 1], [0, ...hexDecode(order)], [1, ...new Uint8Array(size)]]) {
        expect(() => derEcdsaToP1363(sig(Uint8Array.from(bad)), size)).toThrow();
      }
    }
  });

  it("verifies Apple App Attest 9-step attestation + DER/raw assertion counter and AES-GCM seal ring cache", async () => {
    const authority = createAttestAuthority();
    const device = createAppleDevice();
    const cd = utf8Encode("kulo.core-test.v1\0ch");
    const verified = await verifyCoreAppAttestAttestation({
      keyId: device.keyId, env: "production", platform: "ios", bundleId: "io.kulo.app",
      attestationObject: buildAppleAttestation(authority, device, { env: "production", bundleId: "io.kulo.app", clientData: cd }),
      clientData: cd,
    }, { teamId: TEST_TEAM, now: NOW, trustedRoots: [authority.root] });
    const rec = { ...verified, lastSignCount: 0, grantGeneration: 1 };
    expect(await verifyCoreAppAttestAssertion({
      keyId: device.keyId, env: "production", platform: "ios", bundleId: "io.kulo.app",
      assertion: buildAppleAssertion(device, { bundleId: "io.kulo.app", clientData: cd, count: 1 }), clientData: cd,
    }, rec, { teamId: TEST_TEAM })).toBe(1);
    expect(await verifyCoreAppAttestAssertion({
      keyId: device.keyId, env: "production", platform: "ios", bundleId: "io.kulo.app",
      assertion: buildAppleAssertion(device, { bundleId: "io.kulo.app", clientData: cd, count: 2, raw: true }), clientData: cd,
    }, { ...rec, lastSignCount: 1 }, { teamId: TEST_TEAM })).toBe(2);

    const k1 = randomBytes(32).toString("base64url");
    const spy = vi.spyOn(crypto.subtle, "importKey");
    onTestFinished(() => spy.mockRestore());
    const ring1 = await parseSealKeyRing(`k1:${k1}`);
    const ring2 = await createSealKeyRing({ k1, k2: k1 }, "k2");
    expect(spy).toHaveBeenCalledTimes(1);
    const codec: SealTokenCodec<{ v: 1; exp: number }> = {
      prefix: "kt1", aadPrefix: "kulo.test.v1", isFormat: t => t.startsWith("kt1."),
      isPayload: (v): v is { v: 1; exp: number } => !!v && typeof v === "object" && (v as { v?: unknown }).v === 1,
      invalidError: () => new Error("invalid"), expiredError: () => new Error("expired"),
    };
    const tok = await sealAesGcmToken(ring1, { v: 1, exp: NOW + 1000 }, codec, NOW);
    expect(await unsealAesGcmToken(ring2, tok, codec, NOW)).toEqual({ v: 1, exp: NOW + 1000 });
    await expect(unsealAesGcmToken(ring2, tok.replace(".k1.", ".k2."), codec, NOW)).rejects.toThrow("invalid");
    await expect(unsealAesGcmToken(ring2, tok, codec, NOW + 1000)).rejects.toThrow("expired");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps @kulo/edge-core Apache-2.0, zero-dependency, and Worker-pure in src/core", () => {
    const check = checkEdgePackageIsolation(join(import.meta.dirname, ".."), { allowEdgeCore: false, minFiles: 7 });
    expect(check.violations).toEqual([]);
  });
});
