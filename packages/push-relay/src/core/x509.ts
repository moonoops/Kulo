// SPDX-License-Identifier: Apache-2.0
import { base64Decode, constantTimeEqual, hexEncode, toArrayBufferBytes, utf8Decode } from "./base64.js";
import { bitString, DerReader, derEcdsaToP1363, derOid, naturalInteger, singleDer, validateDerStructure } from "./der.js";

export { derEcdsaToP1363 } from "./der.js";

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
interface Extensions {
  ca: boolean;
  pathLen?: number;
  usage?: number;
  nonce?: Uint8Array;
}

function readDefaultFalse(reader: DerReader): boolean {
  if (reader.peek() !== 0x01) return false;
  const value = reader.read(0x01).value;
  if (value.length !== 1 || value[0] !== 255) throw new Error("Invalid explicitly encoded DEFAULT boolean");
  return true;
}

function readConstraints(bytes: Uint8Array, extensions: Extensions): void {
  const reader = new DerReader(singleDer(bytes, 0x30));
  extensions.ca = readDefaultFalse(reader);
  if (!reader.done) {
    if (!extensions.ca) throw new Error("Invalid X.509 path constraint");
    const integer = naturalInteger(reader.read(0x02).value, 4);
    extensions.pathLen = integer.reduce((n, b) => n * 256 + b, 0);
  }
  reader.finish();
}

function readExtensions(bytes: Uint8Array): Extensions {
  const reader = new DerReader(singleDer(bytes, 0x30));
  if (reader.done) throw new Error("Empty X.509 extension list");
  const seen = new Set<string>();
  const extensions: Extensions = { ca: false };
  while (!reader.done) {
    const entry = new DerReader(reader.read(0x30).value);
    const oid = derOid(entry.read(0x06).value);
    if (seen.has(oid) || seen.size >= 64) throw new Error("Invalid X.509 extension list");
    seen.add(oid);
    const critical = readDefaultFalse(entry);
    const value = entry.read(0x04).value;
    entry.finish();
    switch (oid) {
      case "2.5.29.19":
        readConstraints(value, extensions);
        break;
      case "2.5.29.15": {
        const bits = singleDer(value, 0x03);
        const flags = bitString(bits, false);
        // DER named bit lists omit trailing zero bits, up to the last defined flag (decipherOnly).
        if (!flags.length || flags.length > 2 || (flags.length === 2 && flags[1] !== 128)
          || !(flags[flags.length - 1]! & (1 << bits[0]!))) throw new Error("Invalid key usage");
        extensions.usage = flags[0]!;
        break;
      }
      case "1.2.840.113635.100.8.2": {
        // Apple's nonce is a single [1] EXPLICIT OCTET STRING inside a SEQUENCE.
        const nonce = singleDer(singleDer(singleDer(value, 0x30), 0xa1), 0x04);
        if (nonce.length !== 32) throw new Error("Invalid App Attest nonce length");
        extensions.nonce = nonce;
        break;
      }
      default:
        if (critical) throw new Error("Unsupported critical X.509 extension");
    }
  }
  return extensions;
}

function readTime(reader: DerReader): number {
  const { tag, value } = reader.read();
  const utc = tag === 0x17;
  if ((!utc && tag !== 0x18) || value.length !== (utc ? 13 : 15)) throw new Error("Invalid certificate time");
  const text = String.fromCharCode(...value);
  if (!/^\d+Z$/.test(text)) throw new Error("Invalid certificate time encoding");
  const yearDigits = utc ? 2 : 4;
  let year = Number(text.slice(0, yearDigits));
  if (utc) year += year < 50 ? 2000 : 1900;
  const part = (i: number) => Number(text.slice(yearDigits + i, yearDigits + i + 2));
  const date = new Date(0);
  date.setUTCFullYear(year, part(0) - 1, part(2));
  date.setUTCHours(part(4), part(6), part(8), 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== part(0) || date.getUTCDate() !== part(2)
    || date.getUTCHours() !== part(4) || date.getUTCMinutes() !== part(6) || date.getUTCSeconds() !== part(8)) {
    throw new Error("Invalid certificate calendar date");
  }
  return date.getTime();
}

function readSignatureAlgorithm(bytes: Uint8Array): "SHA-256" | "SHA-384" {
  // RFC 5758 requires absent parameters for these two ECDSA AlgorithmIdentifiers.
  const oid = derOid(singleDer(bytes, 0x06));
  if (oid === "1.2.840.10045.4.3.2") return "SHA-256";
  if (oid === "1.2.840.10045.4.3.3") return "SHA-384";
  throw new Error("Unsupported certificate signature algorithm");
}

function readPublicKey(bytes: Uint8Array): { curve: Curve; point: Uint8Array } {
  const spki = new DerReader(bytes);
  const algorithm = new DerReader(spki.read(0x30).value);
  if (derOid(algorithm.read(0x06).value) !== "1.2.840.10045.2.1") throw new Error("Expected an EC public key");
  const oid = derOid(algorithm.read(0x06).value);
  algorithm.finish();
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
    const attributes = new DerReader(rdns.read(0x31).value);
    if (attributes.done) throw new Error("Empty relative distinguished name");
    let previous = "";
    while (!attributes.done) {
      const pair = attributes.read(0x30);
      // RelativeDistinguishedName is a SET OF AttributeTypeAndValue, sorted by its complete DER.
      const ordering = hexEncode(pair.encoded);
      if (ordering < previous) throw new Error("Unordered relative distinguished name");
      previous = ordering;
      const attribute = new DerReader(pair.value);
      derOid(attribute.read(0x06).value);
      const value = attribute.read();
      if (value.tag === 0x0c) utf8Decode(value.value);
      attribute.finish();
    }
  }
  return name.encoded;
}

function parseCertificate(bytes: Uint8Array) {
  if (bytes.length > 16_384) throw new Error("Oversized certificate");
  const der = Uint8Array.from(bytes);
  validateDerStructure(der);
  const certificate = new DerReader(singleDer(der, 0x30));
  const signed = certificate.read(0x30);
  const algorithm = certificate.read(0x30);
  const hash = readSignatureAlgorithm(algorithm.value);
  const signature = bitString(certificate.read(0x03).value, true);
  certificate.finish();

  const tbs = new DerReader(signed.value);
  const version = singleDer(tbs.read(0xa0).value, 0x02);
  if (version.length !== 1 || version[0] !== 2) throw new Error("Expected an X.509 v3 certificate");
  const serial = naturalInteger(tbs.read(0x02).value, 20);
  if (serial.length === 1 && serial[0] === 0) throw new Error("Invalid certificate serial number");
  if (!constantTimeEqual(algorithm.encoded, tbs.read(0x30).encoded)) throw new Error("Mismatched signature algorithms");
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
  const extensions: Extensions = tbs.done ? { ca: false } : readExtensions(tbs.read(0xa3).value);
  tbs.finish();
  return {
    der, tbs: signed.encoded, issuer, subject, selfIssued: constantTimeEqual(issuer, subject), notBefore, notAfter,
    spki: spki.encoded, curve, point, hash, signature, ...extensions,
  };
}

type Certificate = ReturnType<typeof parseCertificate>;

function canIssue(cert: Certificate, subordinateCAs: number): boolean {
  return cert.ca && (cert.usage === undefined || (cert.usage & 0x04) !== 0)
    && (cert.pathLen === undefined || cert.pathLen >= subordinateCAs);
}

type ImportedVerifyKey = Awaited<ReturnType<typeof importPublicKey>>;

function importPublicKey(cert: Certificate) {
  return crypto.subtle.importKey("spki", toArrayBufferBytes(cert.spki), { name: "ECDSA", namedCurve: cert.curve }, false, ["verify"]);
}

interface BuiltInRootAnchor {
  readonly cert: Certificate;
  readonly publicKey: ImportedVerifyKey;
}

// Lazily cache only resolved root cert and CryptoKey (never a pending Promise).
let cachedAppleRoot: BuiltInRootAnchor | undefined;

async function getBuiltInAppleRoot(): Promise<BuiltInRootAnchor> {
  if (cachedAppleRoot) return cachedAppleRoot;
  const cert = parseCertificate(appleRootDer);
  const publicKey = await importPublicKey(cert);
  cachedAppleRoot = { cert, publicKey };
  return cachedAppleRoot;
}

async function signedBy(cert: Certificate, issuer: Certificate, issuerKey?: ImportedVerifyKey): Promise<boolean> {
  if (!constantTimeEqual(cert.issuer, issuer.subject)) return false;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = derEcdsaToP1363(cert.signature, issuer.curve === "P-256" ? 32 : 48);
  } catch {
    // Candidate issuers can share a name but use curves with different scalar sizes.
    return false;
  }
  return crypto.subtle.verify(
    { name: "ECDSA", hash: cert.hash },
    issuerKey ?? await importPublicKey(issuer),
    signature,
    toArrayBufferBytes(cert.tbs),
  );
}

export interface CertificateChainOptions {
  now: number;
  trustedRoots?: readonly Uint8Array[];
}

export async function verifyCertificateChain(chain: readonly Uint8Array[], { now, trustedRoots }: CertificateChainOptions) {
  if (!Number.isFinite(now) || chain.length < 2 || chain.length > 5) throw new Error("Invalid certificate chain");
  let anchors: readonly { cert: Certificate; publicKey?: ImportedVerifyKey; builtIn: boolean }[];
  if (trustedRoots === undefined) {
    const builtIn = await getBuiltInAppleRoot();
    anchors = [{ cert: builtIn.cert, publicKey: builtIn.publicKey, builtIn: true }];
  } else {
    if (!trustedRoots.length || trustedRoots.length > 32) throw new Error("Invalid trust anchors");
    anchors = trustedRoots.map(root => ({ cert: parseCertificate(root), builtIn: false }));
  }
  const path = chain.map(parseCertificate);
  const current = (cert: Certificate) => cert.notBefore <= now && now <= cert.notAfter;
  if (!path.every(current)) throw new Error("Certificate outside its validity period");
  const leaf = path[0]!;
  if (leaf.curve !== "P-256" || leaf.ca || !leaf.nonce) {
    throw new Error("Invalid App Attest credential certificate");
  }
  let subordinateCAs = 0;
  for (let i = 1; i < path.length; i++) {
    const issuer = path[i]!;
    if (path.slice(0, i).some(cert => constantTimeEqual(cert.der, issuer.der))) throw new Error("Duplicate certificate");
    if (!canIssue(issuer, subordinateCAs) || !await signedBy(path[i - 1]!, issuer)) throw new Error("Invalid issuing certificate");
    if (!issuer.selfIssued) subordinateCAs++;
  }
  const tip = path[path.length - 1]!;
  const selfSignedTip = tip.selfIssued && await signedBy(tip, tip);
  for (const anchor of anchors) {
    const root = anchor.cert;
    if (!root.selfIssued || !current(root) || !canIssue(root, subordinateCAs)) continue;
    if (selfSignedTip) {
      if (!constantTimeEqual(tip.der, root.der)) continue;
    } else if (!await signedBy(tip, root, anchor.publicKey) || (!anchor.builtIn && !await signedBy(root, root))) {
      continue;
    }
    // This also rejects invalid SEC1 coordinates before the credential is persisted.
    await importPublicKey(leaf);
    return { spki: leaf.spki, publicKey65: leaf.point, nonce: leaf.nonce };
  }
  throw new Error("Untrusted App Attest certificate chain");
}
