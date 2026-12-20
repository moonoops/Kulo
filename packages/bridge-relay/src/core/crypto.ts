// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import { BridgeRelayError, isValidRouteId } from "./schema.js";

export interface TunnelTokenPayload {
  v: 1;
  hubId: string;
  routeId: string;
  keyHash: string;
  iat: number;
  exp: number;
}

const isTunnelTokenPayload = (v: unknown): v is TunnelTokenPayload => {
  if (!E.isRecord(v)) return false;
  return (
    v.v === 1
    && typeof v.hubId === "string" && v.hubId.length >= 1 && v.hubId.length <= 128
    && typeof v.routeId === "string" && isValidRouteId(v.routeId)
    && typeof v.keyHash === "string" && /^[0-9a-f]{64}$/.test(v.keyHash)
    && typeof v.iat === "number" && Number.isSafeInteger(v.iat) && v.iat > 0
    && typeof v.exp === "number" && Number.isSafeInteger(v.exp) && v.exp > v.iat
  );
};

export const tunnelTokenSealer = E.createTokenSealer<TunnelTokenPayload>({
  prefix: "kbt",
  aadPrefix: "kulo-bridge-tunnel-v1",
  isFormat: (token) => E.isSealedTokenFormat(token, "kbt"),
  isPayload: isTunnelTokenPayload,
  invalidError: () => new BridgeRelayError(401, "invalid_token"),
  expiredError: () => new BridgeRelayError(401, "token_expired"),
});

/**
 * Verifies an Ed25519 Hub registration proof using Web Crypto (`crypto.subtle`),
 * compatible with both Cloudflare Workers and Node.js 22.
 */
export async function verifyHubRegistrationSignature(input: {
  hubId: string;
  challenge: string;
  timestamp: number;
  publicKeySpki: string;
  signature: string;
}): Promise<{ keyHashHex: string; derivedRouteId: string }> {
  let spkiBytes: Uint8Array<ArrayBuffer>;
  let sigBytes: Uint8Array<ArrayBuffer>;
  try {
    spkiBytes = E.base64UrlDecode(input.publicKeySpki);
    sigBytes = E.base64UrlDecode(input.signature);
  } catch {
    throw new BridgeRelayError(401, "invalid_signature");
  }
  if (spkiBytes.byteLength < 32 || spkiBytes.byteLength > 128 || sigBytes.byteLength !== 64) {
    throw new BridgeRelayError(401, "invalid_signature");
  }

  let publicKey: E.WebCryptoKey;
  try {
    publicKey = await crypto.subtle.importKey("spki", spkiBytes, { name: "Ed25519" }, false, ["verify"]);
  } catch {
    throw new BridgeRelayError(401, "invalid_signature");
  }

  const message = E.utf8Encode(`kulo-bridge-register-v1\n${input.challenge}\n${input.hubId}\n${input.timestamp}`);
  let ok = false;
  try {
    ok = await crypto.subtle.verify("Ed25519", publicKey, sigBytes, message);
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new BridgeRelayError(401, "invalid_signature");
  }

  const keyHash = await E.sha256(spkiBytes);
  const keyHashHex = E.hexEncode(keyHash);
  const derivedRouteId = `r_${E.base64UrlEncode(keyHash.subarray(0, 18))}`;
  return { keyHashHex, derivedRouteId };
}
