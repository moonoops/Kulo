import { base64Decode, base64UrlEncode, hexEncode, sha256, utf8Encode } from "./base64.js";

export interface ApnsJwtProvider {
  getToken(nowMs?: number): Promise<string>;
  /** Pass the rejected JWT to preserve a concurrent refresh for the same key. */
  invalidate(teamId: string, keyId: string, expectedToken?: string): Promise<void> | void;
}

export interface ApnsJwtSigner {
  readonly teamId: string;
  readonly keyId: string;
  sign(nowMs?: number): Promise<string>;
}

function parseApnsPrivateKeyDer(privateKeyPem: string): Uint8Array<ArrayBuffer> {
  const normalized = privateKeyPem.replaceAll("\\n", "\n").trim();
  const pem = /^-----BEGIN PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END PRIVATE KEY-----$/.exec(normalized);
  if (!pem) throw new TypeError("invalid_apns_signing_key");
  return base64Decode(pem[1]!.replace(/\s/g, ""));
}

/** Computes an 8-byte (16-hex-char) SHA-256 fingerprint of the PKCS#8 .p8 key without exposing key material. */
export async function computeApnsKeyFingerprint(privateKeyPem: string): Promise<string> {
  const digest = await sha256(parseApnsPrivateKeyDer(privateKeyPem));
  return hexEncode(digest.subarray(0, 8));
}

export async function createApnsJwtSigner(options: {
  teamId: string; keyId: string; privateKeyPem: string;
}): Promise<ApnsJwtSigner> {
  const { teamId, keyId } = options;
  if (![teamId, keyId].every(id => /^[A-Z0-9]{10}$/.test(id))) throw new TypeError("invalid_apns_identity");
  const key = await crypto.subtle.importKey("pkcs8", parseApnsPrivateKeyDer(options.privateKeyPem),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const encode = (value: object) => base64UrlEncode(utf8Encode(JSON.stringify(value)));
  const header = encode({ alg: "ES256", kid: keyId });
  return {
    teamId,
    keyId,
    async sign(nowMs = Date.now()) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      const iat = Math.floor(nowMs / 1000);
      const signingInput = header + "." + encode({ iss: teamId, iat });
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8Encode(signingInput));
      return signingInput + "." + base64UrlEncode(new Uint8Array(signature));
    },
  };
}

export async function createApnsJwtProvider(options: {
  teamId: string; keyId: string; privateKeyPem: string;
}): Promise<ApnsJwtProvider> {
  const signer = await createApnsJwtSigner(options);
  const { teamId, keyId } = signer;
  let entry: { issuedAt: number; promise: Promise<string>; token?: string } | undefined;
  return {
    getToken(nowMs = Date.now()) {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new RangeError("invalid_jwt_time");
      if (entry && nowMs >= entry.issuedAt && nowMs < entry.issuedAt + 50 * 60_000) return entry.promise;
      const promise = signer.sign(nowMs)
        .then(token => {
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
