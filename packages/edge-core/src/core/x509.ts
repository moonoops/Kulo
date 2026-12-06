// SPDX-License-Identifier: Apache-2.0
import * as C from "./codec.js";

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

const appleRootDer = C.base64Decode(APPLE_APP_ATTEST_ROOT_PEM.split("\n").slice(1, -1).join(""));
const SIG_ALGS = { "1.2.840.10045.4.3.2": "SHA-256", "1.2.840.10045.4.3.3": "SHA-384" } as const;
const CURVES = { "1.2.840.10045.3.1.7": "P-256", "1.3.132.0.34": "P-384" } as const;
interface Extensions { ca: boolean; pathLen?: number; usage?: number; nonce?: Uint8Array }

function readDefaultFalse(r: C.DerReader): boolean {
  if (r.peek() !== 0x01) return false;
  const v = r.read(0x01).value;
  if (v.length !== 1 || v[0] !== 255) throw new Error("Invalid DEFAULT bool");
  return true;
}
function readExtensions(bytes: Uint8Array): Extensions {
  const r = new C.DerReader(C.singleDer(bytes, 0x30));
  if (r.done) throw new Error("Empty X.509 extensions");
  const seen = new Set<string>();
  const ext: Extensions = { ca: false };
  while (!r.done) {
    const e = new C.DerReader(r.read(0x30).value);
    const oid = C.derOid(e.read(0x06).value);
    if (seen.has(oid) || seen.size >= 64) throw new Error("Invalid X.509 extensions");
    seen.add(oid);
    const critical = readDefaultFalse(e);
    const val = e.read(0x04).value;
    e.finish();
    if (oid === "2.5.29.19") {
      const bc = new C.DerReader(C.singleDer(val, 0x30));
      ext.ca = readDefaultFalse(bc);
      if (!bc.done) {
        if (!ext.ca) throw new Error("Invalid path constraint");
        ext.pathLen = C.naturalInteger(bc.read(0x02).value, 4).reduce((n, b) => n * 256 + b, 0);
      }
      bc.finish();
    } else if (oid === "2.5.29.15") {
      const bits = C.singleDer(val, 0x03);
      const flags = C.bitString(bits, false);
      if (!flags.length || flags.length > 2 || (flags.length === 2 && flags[1] !== 128)
        || !(flags[flags.length - 1]! & (1 << bits[0]!))) throw new Error("Invalid key usage");
      ext.usage = flags[0]!;
    } else if (oid === "1.2.840.113635.100.8.2") {
      const nonce = C.singleDer(C.singleDer(C.singleDer(val, 0x30), 0xa1), 0x04);
      if (nonce.length !== 32) throw new Error("Invalid App Attest nonce");
      ext.nonce = nonce;
    } else if (critical) throw new Error("Unsupported critical extension");
  }
  return ext;
}
function readTime(r: C.DerReader): number {
  const { tag, value } = r.read();
  const utc = tag === 0x17;
  const m = (utc ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/ : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/)
    .exec(String.fromCharCode(...value));
  if ((!utc && tag !== 0x18) || !m) throw new Error("Invalid cert time");
  const [y0, mo, da, hh, mm, ss] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const y = utc ? y0 + (y0 < 50 ? 2000 : 1900) : y0;
  const d = new Date(0);
  d.setUTCFullYear(y, mo - 1, da);
  d.setUTCHours(hh, mm, ss, 0);
  const got = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()];
  if (got.some((v, i) => v !== [y, mo, da, hh, mm, ss][i])) throw new Error("Invalid cert date");
  return d.getTime();
}
function readPublicKey(bytes: Uint8Array) {
  const spki = new C.DerReader(bytes);
  const alg = new C.DerReader(spki.read(0x30).value);
  if (C.derOid(alg.read(0x06).value) !== "1.2.840.10045.2.1") throw new Error("Expected EC key");
  const curve = CURVES[C.derOid(alg.read(0x06).value) as keyof typeof CURVES];
  alg.finish();
  if (!curve) throw new Error("Unsupported curve");
  const point = C.bitString(spki.read(0x03).value, true);
  spki.finish();
  if (point[0] !== 4 || point.length !== (curve === "P-256" ? 65 : 97)) throw new Error("Invalid EC point");
  return { curve, point };
}
function readName(r: C.DerReader): Uint8Array {
  const name = r.read(0x30);
  const rdns = new C.DerReader(name.value);
  if (rdns.done) throw new Error("Empty cert name");
  while (!rdns.done) {
    const attrs = new C.DerReader(rdns.read(0x31).value);
    if (attrs.done) throw new Error("Empty RDN");
    let prev = "";
    while (!attrs.done) {
      const pair = attrs.read(0x30);
      const ord = C.hexEncode(pair.encoded);
      if (ord < prev) throw new Error("Unordered RDN");
      prev = ord;
      const attr = new C.DerReader(pair.value);
      C.derOid(attr.read(0x06).value);
      const val = attr.read();
      if (val.tag === 0x0c) C.utf8Decode(val.value);
      attr.finish();
    }
  }
  return name.encoded;
}
function parseCertificate(bytes: Uint8Array) {
  if (bytes.length > 16_384) throw new Error("Oversized cert");
  const der = C.toArrayBufferBytes(bytes);
  C.validateDerStructure(der);
  const cert = new C.DerReader(C.singleDer(der, 0x30));
  const [signed, alg] = [cert.read(0x30), cert.read(0x30)];
  const hash = SIG_ALGS[C.derOid(C.singleDer(alg.value, 0x06)) as keyof typeof SIG_ALGS];
  if (!hash) throw new Error("Unsupported sig alg");
  const signature = C.bitString(cert.read(0x03).value, true);
  cert.finish();
  const tbs = new C.DerReader(signed.value);
  const ver = C.singleDer(tbs.read(0xa0).value, 0x02);
  if (ver.length !== 1 || ver[0] !== 2) throw new Error("Expected X.509 v3");
  const serial = C.naturalInteger(tbs.read(0x02).value, 20);
  if (serial.length === 1 && serial[0] === 0) throw new Error("Invalid serial");
  if (!C.constantTimeEqual(alg.encoded, tbs.read(0x30).encoded)) throw new Error("Mismatched sig alg");
  const issuer = readName(tbs);
  const validity = new C.DerReader(tbs.read(0x30).value);
  const [notBefore, notAfter] = [readTime(validity), readTime(validity)];
  validity.finish();
  const subject = readName(tbs);
  const spki = tbs.read(0x30);
  const { curve, point } = readPublicKey(spki.value);
  for (const tag of [0x81, 0x82]) if (tbs.peek() === tag) C.bitString(tbs.read(tag).value, false);
  const ext: Extensions = tbs.done ? { ca: false } : readExtensions(tbs.read(0xa3).value);
  tbs.finish();
  return {
    der, tbs: signed.encoded, issuer, subject, selfIssued: C.constantTimeEqual(issuer, subject),
    notBefore, notAfter, spki: spki.encoded, curve, point, hash, signature, ...ext,
  };
}
type Certificate = ReturnType<typeof parseCertificate>;
const canIssue = (c: Certificate, subCAs: number) =>
  c.ca && (c.usage === undefined || (c.usage & 0x04) !== 0) && (c.pathLen === undefined || c.pathLen >= subCAs);
const importPubKey = (c: Certificate) =>
  crypto.subtle.importKey("spki", C.toArrayBufferBytes(c.spki), { name: "ECDSA", namedCurve: c.curve }, false, ["verify"]);
let cachedAppleRoot: { readonly cert: Certificate; readonly publicKey: C.WebCryptoKey } | undefined;
async function getBuiltInAppleRoot() {
  if (!cachedAppleRoot) {
    const cert = parseCertificate(appleRootDer);
    cachedAppleRoot = { cert, publicKey: await importPubKey(cert) };
  }
  return cachedAppleRoot;
}
async function signedBy(cert: Certificate, issuer: Certificate, key?: C.WebCryptoKey): Promise<boolean> {
  if (!C.constantTimeEqual(cert.issuer, issuer.subject)) return false;
  let sig: Uint8Array<ArrayBuffer>;
  try { sig = C.derEcdsaToP1363(cert.signature, issuer.curve === "P-256" ? 32 : 48); } catch { return false; }
  return crypto.subtle.verify({ name: "ECDSA", hash: cert.hash }, key ?? await importPubKey(issuer), sig, C.toArrayBufferBytes(cert.tbs));
}
export interface CertificateChainOptions { now: number; trustedRoots?: readonly Uint8Array[] }
export async function verifyCertificateChain(
  chain: readonly Uint8Array[], { now, trustedRoots }: CertificateChainOptions,
): Promise<{ spki: Uint8Array; publicKey65: Uint8Array; nonce: Uint8Array }> {
  if (!Number.isFinite(now) || chain.length < 2 || chain.length > 5) throw new Error("Invalid cert chain");
  if (trustedRoots !== undefined && (!trustedRoots.length || trustedRoots.length > 32)) throw new Error("Invalid trust anchors");
  const anchors: { cert: Certificate; publicKey?: C.WebCryptoKey; builtIn: boolean }[] = trustedRoots === undefined
    ? [{ ...(await getBuiltInAppleRoot()), builtIn: true }]
    : trustedRoots.map(r => ({ cert: parseCertificate(r), builtIn: false }));
  const path = chain.map(parseCertificate);
  const validNow = (c: Certificate) => c.notBefore <= now && now <= c.notAfter;
  if (!path.every(validNow)) throw new Error("Certificate outside validity");
  const leaf = path[0]!;
  if (leaf.curve !== "P-256" || leaf.ca || !leaf.nonce) throw new Error("Invalid leaf cert");
  let subCAs = 0;
  for (let i = 1; i < path.length; i++) {
    const issuer = path[i]!;
    if (path.slice(0, i).some(c => C.constantTimeEqual(c.der, issuer.der))) throw new Error("Duplicate cert");
    if (!canIssue(issuer, subCAs) || !await signedBy(path[i - 1]!, issuer)) throw new Error("Invalid issuer");
    if (!issuer.selfIssued) subCAs++;
  }
  const tip = path[path.length - 1]!;
  const selfSigned = tip.selfIssued && await signedBy(tip, tip);
  for (const a of anchors) {
    const root = a.cert;
    if (!root.selfIssued || !validNow(root) || !canIssue(root, subCAs)) continue;
    if (selfSigned ? !C.constantTimeEqual(tip.der, root.der)
      : !await signedBy(tip, root, a.publicKey) || (!a.builtIn && !await signedBy(root, root))) continue;
    await importPubKey(leaf);
    return { spki: leaf.spki, publicKey65: leaf.point, nonce: leaf.nonce };
  }
  throw new Error("Untrusted cert chain");
}
