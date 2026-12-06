// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as E from "../src/index.js";
import * as F from "./fixtures.js";

const NOW = Date.UTC(2026, 2, 15, 12, 0, 0);
const u8 = (...n: number[]) => Uint8Array.of(...n);

describe("@kulo/edge-core", () => {
  it("pins Apple Root CA and enforces codecs + constantTimeEqual", () => {
    expect(F.certSha256(E.APPLE_APP_ATTEST_ROOT_PEM)).toBe(F.APPLE_ROOT_SHA256);
    for (const [enc, txt] of [["", ""], ["Zg==", "f"], ["Zm8=", "fo"], ["Zm9v", "foo"]] as const) {
      expect([E.base64Encode(E.utf8Encode(txt)), E.utf8Decode(E.base64Decode(enc))]).toEqual([enc, txt]);
    }
    for (const [fn, bads] of [
      [E.base64Decode, ["A", "AA", "AA=", "AA==\n", "A=A=", "AB==", "AAB=", "____", " A==", "A==="]],
      [E.base64UrlDecode, ["A", "AR", "AAB", "+w", "_w=", "--\n", "A/A"]],
      [E.hexDecode, ["ffc", "g0"]],
    ] as const) {
      for (const bad of bads) expect(() => fn(bad)).toThrow();
    }
    const big = randomBytes(300_001);
    expect(E.base64Encode(big)).toBe(big.toString("base64"));
    expect(Buffer.from(E.base64UrlDecode(E.base64UrlEncode(big)))).toEqual(big);
    expect(E.hexEncode(E.hexDecode("cAbA00"))).toBe("caba00");
    expect(E.utf8Decode(E.utf8Encode("\uFEFF🧭字"))).toBe("\uFEFF🧭字");
    expect(() => E.utf8Decode(u8(0xc3, 0x28))).toThrow();
    const b = u8(1, 2, 3);
    expect(E.concatBytes(b.subarray(1), b.subarray(0, 1))).toEqual(u8(2, 3, 1));
    expect(E.constantTimeEqual(b, b.slice())).toBe(true);
    for (const diff of [u8(1, 2, 4), u8(1, 2, 3, 0)]) expect(E.constantTimeEqual(b, diff)).toBe(false);
    expect(E.constantTimeEqual(new Uint8Array(), u8(0))).toBe(false);
  });

  it("enforces deterministic CBOR and minimal DER->P1363 scalars", () => {
    const map = u8(0xa2, 1, 0x82, 0xf4, 0xf5, 0x21, 0x42, 0xff, 0x80);
    const framed = E.concatBytes(u8(0), map, u8(0xf6));
    const item = E.decodeCborPrefix(framed, 1, { maxBytes: map.length, maxCollectionLength: 2 });
    expect(item.bytesRead).toBe(map.length);
    expect(item.value).toEqual(new Map<unknown, unknown>([[1, [false, true]], [-2, u8(255, 128)]]));
    expect(E.decodeCborPrefix(framed, 1 + item.bytesRead).value).toBeNull();
    expect(() => E.decodeCborPrefix(framed, 1, { maxBytes: map.length - 1 })).toThrow();
    expect(() => E.decodeCbor(map, { maxCollectionLength: 1 })).toThrow();
    const proto = E.concatBytes(u8(0xa1, 0x69), E.utf8Encode("__proto__"), u8(0x61, 0x78));
    expect(E.decodeCbor(proto)).toEqual(new Map([["__proto__", "x"]]));
    for (const bad of [
      [0x01, 0x00], [0x42, 0x01], [0x9f, 0x01, 0xff], [0xa2, 1, 2, 1, 3],
      [0x18, 1], [0x61, 0xff], [...Array<number>(18).fill(0x81), 0],
    ]) expect(() => E.decodeCbor(Uint8Array.from(bad))).toThrow();
    for (const [size, order] of [
      [32, "ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551"],
      [48, "ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973"],
    ] as const) {
      const sig = (r: Uint8Array) => u8(0x30, r.length + 5, 2, r.length, ...r, 2, 1, 1);
      const max = E.hexDecode((BigInt("0x" + order) - 1n).toString(16));
      const out = E.derEcdsaToP1363(sig(u8(0, ...max)), size);
      expect(out.subarray(0, size)).toEqual(max);
      expect(out.subarray(size)).toEqual(u8(...new Uint8Array(size - 1), 1));
      for (const bad of [[], [0], [0x80], [0, 1], [0, ...E.hexDecode(order)], [1, ...new Uint8Array(size)]]) {
        expect(() => E.derEcdsaToP1363(sig(Uint8Array.from(bad)), size)).toThrow();
      }
    }
  });

  it("verifies App Attest attestation/assertion and seal ring cache", async () => {
    const auth = F.createAttestAuthority();
    const dev = F.createAppleDevice();
    const cd = E.utf8Encode("kulo.core-test.v1\0ch");
    const sc = { keyId: dev.keyId, env: "production", platform: "ios", bundleId: "io.kulo.app", clientData: cd } as const;
    const att = F.buildAppleAttestation(auth, dev, { env: "production", bundleId: "io.kulo.app", clientData: cd });
    const v = await E.verifyCoreAppAttestAttestation({ ...sc, attestationObject: att },
      { teamId: F.TEST_TEAM, now: NOW, trustedRoots: [auth.root] });
    const rec = { ...v, lastSignCount: 0, grantGeneration: 1 };
    const asrt = (count: number, raw?: boolean) =>
      F.buildAppleAssertion(dev, { bundleId: "io.kulo.app", clientData: cd, count, raw });
    expect(await E.verifyCoreAppAttestAssertion({ ...sc, assertion: asrt(1) }, rec, { teamId: F.TEST_TEAM })).toBe(1);
    expect(await E.verifyCoreAppAttestAssertion({ ...sc, assertion: asrt(2, true) }, { ...rec, lastSignCount: 1 },
      { teamId: F.TEST_TEAM })).toBe(2);

    const k1 = randomBytes(32).toString("base64url");
    const spy = vi.spyOn(crypto.subtle, "importKey");
    onTestFinished(() => spy.mockRestore());
    const r1 = await E.parseSealKeyRing(`k1:${k1}`);
    const r2 = await E.createSealKeyRing({ k1, k2: k1 }, "k2");
    const codec: E.SealTokenCodec<{ v: 1; exp: number }> = {
      prefix: "kt1", aadPrefix: "kulo.test.v1", isFormat: t => t.startsWith("kt1."),
      isPayload: (x): x is { v: 1; exp: number } => E.isRecord(x) && x.v === 1,
      invalidError: () => new Error("invalid"), expiredError: () => new Error("expired"),
    };
    const tok = await E.sealAesGcmToken(r1, { v: 1, exp: NOW + 1000 }, codec, NOW);
    expect(await E.unsealAesGcmToken(r2, tok, codec, NOW)).toEqual({ v: 1, exp: NOW + 1000 });
    await expect(E.unsealAesGcmToken(r2, tok.replace(".k1.", ".k2."), codec, NOW)).rejects.toThrow("invalid");
    await expect(E.unsealAesGcmToken(r2, tok, codec, NOW + 1000)).rejects.toThrow("expired");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("keeps @kulo/edge-core Apache-2.0, zero-dep, and Worker-pure", () => {
    expect(F.checkEdgePackageIsolation(join(import.meta.dirname, ".."),
      { allowEdgeCore: false, minFiles: 7 }).violations).toEqual([]);
  });
});
