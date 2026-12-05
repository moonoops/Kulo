// SPDX-License-Identifier: Apache-2.0
import {
  base64Decode, bitString, constantTimeEqual, DerReader, derEcdsaToP1363, derOid, hexEncode,
  naturalInteger, singleDer, toArrayBufferBytes, utf8Decode, validateDerStructure, type WebCryptoKey,
} from "./codec.js";

// https://www.apple.com/certificateauthority/Apple_App_Attestation_Root_CA.pem
// SHA-256 1CB9823BA28BA6AD2D33A006941DE2AE4F513EF1D4E831B9F7E0FA7B6242C932
export const APPLE_APP_ATTEST_ROOT_PEM = `-----BEGIN CERTIFICATE-----
MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYw
JAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0YXRpb24gUm9vdCBDQTETMBEGA1UECgwK
QXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa
Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlv
biBSb290IENBMRMwEQYDVQQKDApBcHBsZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9y
bmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh
NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9au
Yen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9TgS41o0IwQDAPBgNVHRMBAf8EBTADAQH/
MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw
CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn
53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4xDgEgllF7En3VcE3iexZZtKeYnpqtijV
oyFraWVIyd/dganmrduC1bmTBGwD
-----END CERTIFICATE-----`;

const appleRootDer = base64Decode(APPLE_APP_ATTEST_ROOT_PEM.split("\n").slice(1, -1).join(""));

type Curve = "P-256" | "P-384";
interface Extensions { ca: boolean; pathLen?: number; usage?: number; nonce?: Uint8Array }

function readDefaultFalse(reader: DerReader): boolean {
  if (reader.peek() !== 0x01) return false;
  const val = reader.read(0x01).value;
  if (val.length !== 1 || val[0] !== 255) throw new Error("Invalid explicitly encoded DEFAULT boolean");
  return true;
}

function readExtensions(bytes: Uint8Array): Extensions {
  const reader = new DerReader(singleDer(bytes, 0x30));
  if (reader.done) throw new Error("Empty X.509 extension list");
  const seen = new Set<string>();
  const ext: Extensions = { ca: false };
  while (!reader.done) {
    const entry = new DerReader(reader.read(0x30).value);
    const oid = derOid(entry.read(0x06).value);
    if (seen.has(oid) || seen.size >= 64) throw new Error("Invalid X.509 extension list");
    seen.add(oid);
    const critical = readDefaultFalse(entry);
    const value = entry.read(0x04).value;
    entry.finish();
    if (oid === "2.5.29.19") {
      const bc = new DerReader(singleDer(value, 0x30));
      ext.ca = readDefaultFalse(bc);
      if (!bc.done) {
        if (!ext.ca) throw new Error("Invalid X.509 path constraint");
        ext.pathLen = naturalInteger(bc.read(0x02).value, 4).reduce((n, b) => n * 256 + b, 0);
      }
      bc.finish();
    } else if (oid === "2.5.29.15") {
      const bits = singleDer(value, 0x03);
      const flags = bitString(bits, false);
      if (!flags.length || flags.length > 2 || (flags.length === 2 && flags[1] !== 128)
        || !(flags[flags.length - 1]! & (1 << bits[0]!))) throw new Error("Invalid key usage");
      ext.usage = flags[0]!;
    } else if (oid === "1.2.840.113635.100.8.2") {
      const nonce = singleDer(singleDer(singleDer(value, 0x30), 0xa1), 0x04);
      if (nonce.length !== 32) throw new Error("Invalid App Attest nonce length");
      ext.nonce = nonce;
    } else if (critical) {
      throw new Error("Unsupported critical X.509 extension");
    }
  }
  return ext;
}

function readTime(reader: DerReader): number {
  const { tag, value } = reader.read();
  const utc = tag === 0x17;
  if ((!utc && tag !== 0x18) || value.length !== (utc ? 13 : 15)) throw new Error("Invalid certificate time");
  const text = String.fromCharCode(...value);
  if (!/^\d+Z$/.test(text)) throw new Error("Invalid certificate time encoding");
  const yLen = utc ? 2 : 4;
  let year = Number(text.slice(0, yLen));
  if (utc) year += year < 50 ? 2000 : 1900;
  const p = (i: number) => Number(text.slice(yLen + i, yLen + i + 2));
  const d = new Date(0);
  d.setUTCFullYear(year, p(0) - 1, p(2));
  d.setUTCHours(p(4), p(6), p(8), 0);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() + 1 !== p(0) || d.getUTCDate() !== p(2)
    || d.getUTCHours() !== p(4) || d.getUTCMinutes() !== p(6) || d.getUTCSeconds() !== p(8)) {
    throw new Error("Invalid certificate calendar date");
  }
  return d.getTime();
}

function readSigAlg(bytes: Uint8Array): "SHA-256" | "SHA-384" {
  const oid = derOid(singleDer(bytes, 0x06));
  if (oid === "1.2.840.10045.4.3.2") return "SHA-256";
  if (oid === "1.2.840.10045.4.3.3") return "SHA-384";
  throw new Error("Unsupported certificate signature algorithm");
}

function readPublicKey(bytes: Uint8Array): { curve: Curve; point: Uint8Array } {
  const spki = new DerReader(bytes);
  const alg = new DerReader(spki.read(0x30).value);
  if (derOid(alg.read(0x06).value) !== "1.2.840.10045.2.1") throw new Error("Expected an EC public key");
  const oid = derOid(alg.read(0x06).value);
  alg.finish();
  const curve = oid === "1.2.840.10045.3.1.7" ? "P-256" : oid === "1.3.132.0.34" ? "P-384" : undefined;
  if (!curve) throw new Error("Unsupported certificate curve");
  const point = bitString(spki.read(0x03).value, true);
  spki.finish();
  if (point[0] !== 4 || point.length !== (curve === "P-256" ? 65 : 97)) throw new Error("Invalid EC point");
  return { curve, point };
}

function readName(reader: DerReader): Uint8Array {
  const name = reader.read(0x30);
  const rdns = new DerReader(name.value);
  if (rdns.done) throw new Error("Empty certificate name");
  while (!rdns.done) {
    const attrs = new DerReader(rdns.read(0x31).value);
    if (attrs.done) throw new Error("Empty relative distinguished name");
    let prev = "";
    while (!attrs.done) {
      const pair = attrs.read(0x30);
      const ord = hexEncode(pair.encoded);
      if (ord < prev) throw new Error("Unordered relative distinguished name");
      prev = ord;
      const attr = new DerReader(pair.value);
      derOid(attr.read(0x06).value);
      const val = attr.read();
      if (val.tag === 0x0c) utf8Decode(val.value);
      attr.finish();
    }
  }
  return name.encoded;
}

function parseCertificate(bytes: Uint8Array) {
  if (bytes.length > 16_384) throw new Error("Oversized certificate");
  const der = Uint8Array.from(bytes);
  validateDerStructure(der);
  const cert = new DerReader(singleDer(der, 0x30));
  const signed = cert.read(0x30);
  const alg = cert.read(0x30);
  const hash = readSigAlg(alg.value);
  const signature = bitString(cert.read(0x03).value, true);
  cert.finish();

  const tbs = new DerReader(signed.value);
  const version = singleDer(tbs.read(0xa0).value, 0x02);
  if (version.length !== 1 || version[0] !== 2) throw new Error("Expected an X.509 v3 certificate");
  const serial = naturalInteger(tbs.read(0x02).value, 20);
  if (serial.length === 1 && serial[0] === 0) throw new Error("Invalid certificate serial number");
  if (!constantTimeEqual(alg.encoded, tbs.read(0x30).encoded)) throw new Error("Mismatched signature algorithms");
  const issuer = readName(tbs);
  const validity = new DerReader(tbs.read(0x30).value);
  const notBefore = readTime(validity);
  const notAfter = readTime(validity);
  validity.finish();
  const subject = readName(tbs);
  const spki = tbs.read(0x30);
  const { curve, point } = readPublicKey(spki.value);
  if (tbs.peek() === 0x81) bitString(tbs.read(0x81).value, false);
  if (tbs.peek() === 0x82) bitString(tbs.read(0x82).value, false);
  const ext: Extensions = tbs.done ? { ca: false } : readExtensions(tbs.read(0xa3).value);
  tbs.finish();
  return {
    der, tbs: signed.encoded, issuer, subject, selfIssued: constantTimeEqual(issuer, subject),
    notBefore, notAfter, spki: spki.encoded, curve, point, hash, signature, ...ext,
  };
}

type Certificate = ReturnType<typeof parseCertificate>;
const canIssue = (cert: Certificate, subCAs: number) =>
  cert.ca && (cert.usage === undefined || (cert.usage & 0x04) !== 0) && (cert.pathLen === undefined || cert.pathLen >= subCAs);
const importPubKey = (cert: Certificate) =>
  crypto.subtle.importKey("spki", toArrayBufferBytes(cert.spki), { name: "ECDSA", namedCurve: cert.curve }, false, ["verify"]);

// Lazily cache only resolved root cert and CryptoKey (never a pending Promise).
let cachedAppleRoot: { readonly cert: Certificate; readonly publicKey: WebCryptoKey } | undefined;
async function getBuiltInAppleRoot() {
  if (cachedAppleRoot) return cachedAppleRoot;
  const cert = parseCertificate(appleRootDer);
  cachedAppleRoot = { cert, publicKey: await importPubKey(cert) };
  return cachedAppleRoot;
}

async function signedBy(cert: Certificate, issuer: Certificate, issuerKey?: WebCryptoKey): Promise<boolean> {
  if (!constantTimeEqual(cert.issuer, issuer.subject)) return false;
  let sig: Uint8Array<ArrayBuffer>;
  try { sig = derEcdsaToP1363(cert.signature, issuer.curve === "P-256" ? 32 : 48); } catch { return false; }
  return crypto.subtle.verify({ name: "ECDSA", hash: cert.hash }, issuerKey ?? await importPubKey(issuer), sig, toArrayBufferBytes(cert.tbs));
}

export interface CertificateChainOptions { now: number; trustedRoots?: readonly Uint8Array[] }

export async function verifyCertificateChain(
  chain: readonly Uint8Array[],
  { now, trustedRoots }: CertificateChainOptions,
): Promise<{ spki: Uint8Array; publicKey65: Uint8Array; nonce: Uint8Array }> {
  if (!Number.isFinite(now) || chain.length < 2 || chain.length > 5) throw new Error("Invalid certificate chain");
  const anchors: { cert: Certificate; publicKey?: WebCryptoKey; builtIn: boolean }[] = trustedRoots === undefined
    ? [{ ...(await getBuiltInAppleRoot()), builtIn: true }]
    : (() => {
        if (!trustedRoots.length || trustedRoots.length > 32) throw new Error("Invalid trust anchors");
        return trustedRoots.map(root => ({ cert: parseCertificate(root), builtIn: false }));
      })();
  const path = chain.map(parseCertificate);
  const validNow = (c: Certificate) => c.notBefore <= now && now <= c.notAfter;
  if (!path.every(validNow)) throw new Error("Certificate outside its validity period");
  const leaf = path[0]!;
  if (leaf.curve !== "P-256" || leaf.ca || !leaf.nonce) throw new Error("Invalid App Attest credential certificate");
  let subCAs = 0;
  for (let i = 1; i < path.length; i++) {
    const issuer = path[i]!;
    if (path.slice(0, i).some(c => constantTimeEqual(c.der, issuer.der))) throw new Error("Duplicate certificate");
    if (!canIssue(issuer, subCAs) || !await signedBy(path[i - 1]!, issuer)) throw new Error("Invalid issuing certificate");
    if (!issuer.selfIssued) subCAs++;
  }
  const tip = path[path.length - 1]!;
  const selfSigned = tip.selfIssued && await signedBy(tip, tip);
  for (const anchor of anchors) {
    const root = anchor.cert;
    if (!root.selfIssued || !validNow(root) || !canIssue(root, subCAs)) continue;
    if (selfSigned) { if (!constantTimeEqual(tip.der, root.der)) continue; }
    else if (!await signedBy(tip, root, anchor.publicKey) || (!anchor.builtIn && !await signedBy(root, root))) continue;
    await importPubKey(leaf);
    return { spki: leaf.spki, publicKey65: leaf.point, nonce: leaf.nonce };
  }
  throw new Error("Untrusted App Attest certificate chain");
}
