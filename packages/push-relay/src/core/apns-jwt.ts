import { base64Decode, base64UrlEncode, utf8Encode } from "./base64.js";

export interface ApnsJwtProvider {
  getToken(nowMs?: number): Promise<string>;
  /** Pass the rejected JWT to preserve a concurrent refresh for the same key. */
  invalidate(teamId: string, keyId: string, expectedToken?: string): void;
}

export async function createApnsJwtProvider(options: {
  teamId: string; keyId: string; privateKeyPem: string;
}): Promise<ApnsJwtProvider> {
  const { teamId, keyId } = options;
  if (![teamId, keyId].every(id => /^[A-Z0-9]{10}$/.test(id))) throw new TypeError("invalid_apns_identity");
  const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PRIVATE KEY-----$/.exec(options.privateKeyPem.trim());
  if (!pem) throw new TypeError("invalid_apns_signing_key");
  const key = await crypto.subtle.importKey("pkcs8", base64Decode(pem[1]!.replace(/\s/g, "")),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const encode = (value: object) => base64UrlEncode(utf8Encode(JSON.stringify(value)));
  const header = encode({ alg: "ES256", kid: keyId });
  let entry: { issuedAt: number; promise: Promise<string>; token?: string } | undefined;
  return {
    getToken(nowMs = Date.now()) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      const iat = Math.floor(nowMs / 1000);
      if (entry && nowMs >= entry.issuedAt && nowMs < entry.issuedAt + 50 * 60_000) return entry.promise;
      const signingInput = header + "." + encode({ iss: teamId, iat });
      const promise = crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8Encode(signingInput))
        .then(signature => {
          const token = signingInput + "." + base64UrlEncode(new Uint8Array(signature));
          if (entry?.promise === promise) entry.token = token;
          return token;
        })
        .catch(error => {
          if (entry?.promise === promise) entry = undefined;
          throw error;
        });
      entry = { issuedAt: nowMs, promise };
      return promise;
    },
    invalidate(team, kid, expectedToken) {
      if (team === teamId && kid === keyId && (expectedToken === undefined || entry?.token === expectedToken)) {
        entry = undefined;
      }
    },
  };
}
