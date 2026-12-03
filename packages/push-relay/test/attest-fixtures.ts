import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import type { PushRelayAttestRequest } from "../src/core/schema.js";

export const TEAM = "TESTTEAM42";
export const NOW = Date.UTC(2026, 0, 15);
export type Registration = Omit<PushRelayAttestRequest, "attestationObject">;
type SignedFields = Record<Exclude<keyof Registration, "keyId">, string>;

function sha256(...parts: (Buffer | string)[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function word(value: number, length: number) {
  const bytes = Buffer.alloc(length);
  bytes.writeUIntBE(value, 0, length);
  return bytes;
}

type Cbor = number | string | Buffer | Cbor[] | Map<number | string, Cbor>;

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  const width = value <= 0xff ? 1 : value <= 0xffff ? 2 : 4;
  return Buffer.concat([Buffer.from([(major << 5) | (width === 1 ? 24 : width === 2 ? 25 : 26)]), word(value, width)]);
}

function cbor(value: Cbor): Buffer {
  if (typeof value === "number") return value < 0 ? cborHead(1, -1 - value) : cborHead(0, value);
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    const bytes = Buffer.from(value);
    return Buffer.concat([cborHead(typeof value === "string" ? 3 : 2, bytes.length), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(cbor)]);
  const entries = Array.from(value, ([key, item]) => [cbor(key), cbor(item)] as const);
  entries.sort(([a], [b]) => Buffer.compare(a, b));
  return Buffer.concat([cborHead(5, entries.length), ...entries.flat()]);
}

function fields(...entries: [string | number, Cbor][]) {
  return new Map(entries);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const width = body.length <= 0xff ? 1 : 2;
  const length = body.length < 128 ? word(body.length, 1) : Buffer.concat([word(0x80 | width, 1), word(body.length, width)]);
  return Buffer.concat([word(tag, 1), length, body]);
}

function oid(value: string): Buffer {
  const [first, second, ...tail] = value.split(".").map(Number);
  const bytes = [first! * 40 + second!];
  for (let component of tail) {
    const groups = [component & 127];
    while ((component = Math.floor(component / 128)) > 0) groups.unshift((component & 127) | 128);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

const sequence = (...values: Buffer[]) => der(0x30, ...values);
const integer = (value: number) => der(0x02, word(value, 1));
const octet = (value: Buffer) => der(0x04, value);
const yes = der(0x01, Buffer.from([0xff]));
const utc = (text: string) => der(0x17, Buffer.from(text, "ascii"));
const algorithm = (hash: "sha256" | "sha384") => sequence(oid(hash === "sha256" ? "1.2.840.10045.4.3.2" : "1.2.840.10045.4.3.3"));

type NameDefect = "deepValue" | "childExceedsSet" | "nonminimalLength" | "missingSet";

function distinguishedName(name: string, defect?: NameDefect): Buffer {
  const text = Buffer.from(name);
  let value = der(0x0c, text);
  if (defect === "deepValue") {
    for (let level = 0; level < 18; level++) value = sequence(value);
  }
  if (defect === "nonminimalLength") value = Buffer.concat([Buffer.from([0x0c, 0x81, text.length]), text]);
  const attribute = sequence(oid("2.5.4.3"), value);
  if (defect === "missingSet") return sequence(attribute);
  // Preserve the child's declared length but end its enclosing RDN one byte early.
  return sequence(der(0x31, defect === "childExceedsSet" ? attribute.subarray(0, -1) : attribute));
}

interface CertificateKey {
  name: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
  hash: "sha256" | "sha384";
}

function key(name: string, curve: "prime256v1" | "secp384r1"): CertificateKey {
  const keys = generateKeyPairSync("ec", { namedCurve: curve });
  return { name, ...keys, hash: curve === "secp384r1" ? "sha384" : "sha256" };
}

export interface CertificateOptions {
  validity?: "current" | "expired" | "future";
  basicConstraints?: "omit" | "ca" | "leaf" | "explicitFalse";
  pathLen?: number;
  keyUsage?: "omit" | "certificate" | "digital" | "certificateWithPadding";
  mismatchedAlgorithm?: boolean;
  invalidSignature?: boolean;
  subjectNameDefect?: NameDefect;
  issuerNameDer?: Buffer;
  nonce?: Buffer;
}

function certificate(subject: CertificateKey, issuer: CertificateKey, serial: number, options: CertificateOptions) {
  const extensions: Buffer[] = [];
  if (options.basicConstraints !== "omit") {
    const constraints = options.basicConstraints === "ca" ? [yes] : [];
    if (options.basicConstraints === "explicitFalse") constraints.push(der(0x01, Buffer.from([0])));
    if (options.pathLen !== undefined) constraints.push(integer(options.pathLen));
    extensions.push(sequence(oid("2.5.29.19"), yes, octet(sequence(...constraints))));
  }
  if (options.keyUsage !== "omit") {
    // 5 is keyCertSign and 0 is digitalSignature, counting from the high bit.
    const bits = { digital: [7, 0x80], certificate: [2, 0x04], certificateWithPadding: [0, 0x04] }[options.keyUsage ?? "digital"];
    extensions.push(sequence(oid("2.5.29.15"), yes, octet(der(0x03, Buffer.from(bits)))));
  }
  if (options.nonce) {
    extensions.push(sequence(oid("1.2.840.113635.100.8.2"), octet(sequence(der(0xa1, octet(options.nonce))))));
  }
  const from = options.validity === "future" ? "280101000000Z" : "200101000000Z";
  const to = options.validity === "expired" ? "250101000000Z" : "400101000000Z";
  const outerAlgorithm = algorithm(issuer.hash);
  const tbsAlgorithm = options.mismatchedAlgorithm ? algorithm(issuer.hash === "sha256" ? "sha384" : "sha256") : outerAlgorithm;
  const tbs = sequence(
    der(0xa0, integer(2)), integer(serial), tbsAlgorithm, options.issuerNameDer ?? distinguishedName(issuer.name),
    sequence(utc(from), utc(to)), distinguishedName(subject.name, options.subjectNameDefect),
    subject.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(...extensions)),
  );
  const signature = sign(issuer.hash, tbs, issuer.privateKey);
  if (options.invalidSignature) signature[signature.length - 1] = signature[signature.length - 1]! ^ 1;
  return sequence(tbs, outerAlgorithm, der(0x03, Buffer.from([0]), signature));
}

export function createAuthority(rootOptions: CertificateOptions = {}, intermediateOptions: CertificateOptions = {}) {
  const rootKey = key("Relay Fixture Root", "secp384r1");
  const issuer = key("Relay Fixture Intermediate", "prime256v1");
  const ca = { basicConstraints: "ca", keyUsage: "certificate" } as const;
  return {
    root: certificate(rootKey, rootKey, 1, { ...ca, ...rootOptions }),
    intermediate: certificate(issuer, rootKey, 2, { ...ca, pathLen: 0, ...intermediateOptions }),
    issuer,
  };
}
export type Authority = ReturnType<typeof createAuthority>;

export function createDevice() {
  const leaf = key("Relay Fixture Device", "prime256v1");
  const jwk = leaf.publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  const id = sha256(Buffer.from([4]), x, y);
  return { leaf, x, y, id, keyId: id.toString("base64") };
}
export type Device = ReturnType<typeof createDevice>;

export function registration(device: Device, challenge: string, patch: Partial<Registration> = {}): Registration {
  return { challenge, kind: "device", env: "production", platform: "ios", bundleId: "io.kulo.app",
    apnsToken: "a5".repeat(32), keyId: device.keyId, ...patch };
}

function clientDataHash(data: SignedFields) {
  return sha256(["kulo.app-attest.v1", data.challenge, data.kind, data.env, data.platform,
    data.bundleId, data.apnsToken].join("\0"));
}

export const productionGuid = Buffer.concat([Buffer.from("appattest"), Buffer.alloc(7)]);
export const sandboxGuid = Buffer.from("appattestdevelop");
// Extension dictionary in Apple's Attestation Object Validation Guide.
export const appleExtensions = cbor(fields(
  ["apple_bundle_version_01", "1"], ["apple_validation_category_01", Buffer.from([1, 0, 0, 0])],
));

function authenticatorHeader(data: Registration, flags: number, count: number, rp?: Buffer) {
  return Buffer.concat([rp ?? sha256(TEAM + "." + data.bundleId), word(flags, 1), word(count, 4)]);
}

export interface AttestationOptions {
  signedAs?: Partial<SignedFields>;
  rp?: Buffer;
  count?: number;
  flags?: number;
  aaguid?: Buffer;
  credentialId?: Buffer;
  coseDevice?: Device;
  coseAlg?: number;
  leaf?: CertificateOptions;
  fmt?: string;
  includeRoot?: boolean;
  appendToAuthData?: Buffer;
}

export function attestation(authority: Authority, device: Device, data: Registration, options: AttestationOptions = {}) {
  const cose = options.coseDevice ?? device;
  const coseKey = cbor(fields([1, 2], [3, options.coseAlg ?? -7], [-1, 1], [-2, cose.x], [-3, cose.y]));
  const credential = options.credentialId ?? device.id;
  const guid = options.aaguid ?? (data.env === "sandbox" ? sandboxGuid : productionGuid);
  const authData = Buffer.concat([
    authenticatorHeader(data, options.flags ?? 0x40, options.count ?? 0, options.rp),
    guid, word(credential.length, 2), credential, coseKey, options.appendToAuthData ?? Buffer.alloc(0),
  ]);
  const nonce = sha256(authData, clientDataHash({ ...data, ...options.signedAs }));
  const leaf = certificate(device.leaf, authority.issuer, 3, { nonce, ...options.leaf });
  const chain = [leaf, authority.intermediate];
  if (options.includeRoot) chain.push(authority.root);
  return cbor(fields(
    ["fmt", options.fmt ?? "apple-appattest"],
    ["attStmt", fields(["x5c", chain], ["receipt", Buffer.from("fixture receipt")])],
    ["authData", authData],
  )).toString("base64url");
}

export interface AssertionOptions {
  signedAs?: Partial<SignedFields>;
  rp?: Buffer;
  flags?: number;
  appendToAuthData?: Buffer;
  signer?: Device;
  raw?: boolean;
  signConcatenation?: boolean;
}

export function assertion(device: Device, data: Registration, count: number, options: AssertionOptions = {}) {
  const authData = Buffer.concat([
    authenticatorHeader(data, options.flags ?? 0x40, count, options.rp), options.appendToAuthData ?? Buffer.alloc(0),
  ]);
  const joined = Buffer.concat([authData, clientDataHash({ ...data, ...options.signedAs })]);
  const nonce = sha256(joined);
  // App Attest signs the 32-byte nonce as a message with ECDSA/SHA-256.
  const signature = sign("sha256", options.signConcatenation ? joined : nonce, {
    key: (options.signer ?? device).leaf.privateKey,
    dsaEncoding: options.raw ? "ieee-p1363" : "der",
  });
  return cbor(fields(["signature", signature], ["authenticatorData", authData])).toString("base64url");
}
