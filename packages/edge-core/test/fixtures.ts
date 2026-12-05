// SPDX-License-Identifier: Apache-2.0
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CfDurableObjectNamespace, CfDurableObjectState, CfDurableObjectStorage, CfDurableObjectTransaction,
} from "../src/core/state-do.js";

export const TEST_TEAM = "TESTTEAM42";

function sha256Buf(...parts: (Buffer | string)[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function word(value: number, len: number): Buffer {
  const b = Buffer.alloc(len);
  b.writeUIntBE(value, 0, len);
  return b;
}

export type CborInput = number | string | Buffer | CborInput[] | Map<number | string, CborInput>;

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  const w = value <= 0xff ? 1 : value <= 0xffff ? 2 : 4;
  return Buffer.concat([Buffer.from([(major << 5) | (w === 1 ? 24 : w === 2 ? 25 : 26)]), word(value, w)]);
}

export function encodeCbor(value: CborInput): Buffer {
  if (typeof value === "number") return value < 0 ? cborHead(1, -1 - value) : cborHead(0, value);
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    const b = Buffer.from(value);
    return Buffer.concat([cborHead(typeof value === "string" ? 3 : 2, b.length), b]);
  }
  if (Array.isArray(value)) return Buffer.concat([cborHead(4, value.length), ...value.map(encodeCbor)]);
  const entries = Array.from(value, ([k, v]) => [encodeCbor(k), encodeCbor(v)] as const);
  entries.sort(([a], [b]) => Buffer.compare(a, b));
  return Buffer.concat([cborHead(5, entries.length), ...entries.flat()]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const w = body.length <= 0xff ? 1 : 2;
  const len = body.length < 128 ? word(body.length, 1) : Buffer.concat([word(0x80 | w, 1), word(body.length, w)]);
  return Buffer.concat([word(tag, 1), len, body]);
}

function oid(value: string): Buffer {
  const [first, second, ...tail] = value.split(".").map(Number);
  const out = [first! * 40 + second!];
  for (let c of tail) {
    const groups = [c & 127];
    while ((c = Math.floor(c / 128)) > 0) groups.unshift((c & 127) | 128);
    out.push(...groups);
  }
  return der(0x06, Buffer.from(out));
}

const seq = (...v: Buffer[]) => der(0x30, ...v);
const int = (v: number) => der(0x02, word(v, 1));
const oct = (v: Buffer) => der(0x04, v);
const yes = der(0x01, Buffer.from([0xff]));
const utc = (t: string) => der(0x17, Buffer.from(t, "ascii"));
const sigAlg = (h: "sha256" | "sha384") => seq(oid(h === "sha256" ? "1.2.840.10045.4.3.2" : "1.2.840.10045.4.3.3"));

export type NameDefect = "deepValue" | "childExceedsSet" | "nonminimalLength" | "missingSet";

function distinguishedName(name: string, defect?: NameDefect): Buffer {
  const text = Buffer.from(name);
  let val = der(0x0c, text);
  if (defect === "deepValue") {
    for (let i = 0; i < 18; i++) val = seq(val);
  }
  if (defect === "nonminimalLength") val = Buffer.concat([Buffer.from([0x0c, 0x81, text.length]), text]);
  const attr = seq(oid("2.5.4.3"), val);
  if (defect === "missingSet") return seq(attr);
  return seq(der(0x31, defect === "childExceedsSet" ? attr.subarray(0, -1) : attr));
}

interface CertKey { name: string; publicKey: KeyObject; privateKey: KeyObject; hash: "sha256" | "sha384" }

function makeEcKey(name: string, curve: "prime256v1" | "secp384r1"): CertKey {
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

function makeCert(subject: CertKey, issuer: CertKey, serial: number, opts: CertificateOptions = {}): Buffer {
  const exts: Buffer[] = [];
  if (opts.basicConstraints !== "omit") {
    const bc = opts.basicConstraints === "ca" ? [yes] : [];
    if (opts.basicConstraints === "explicitFalse") bc.push(der(0x01, Buffer.from([0])));
    if (opts.pathLen !== undefined) bc.push(int(opts.pathLen));
    exts.push(seq(oid("2.5.29.19"), yes, oct(seq(...bc))));
  }
  if (opts.keyUsage !== "omit") {
    const bits = { digital: [7, 0x80], certificate: [2, 0x04], certificateWithPadding: [0, 0x04] }[opts.keyUsage ?? "digital"];
    exts.push(seq(oid("2.5.29.15"), yes, oct(der(0x03, Buffer.from(bits)))));
  }
  if (opts.nonce) exts.push(seq(oid("1.2.840.113635.100.8.2"), oct(seq(der(0xa1, oct(opts.nonce))))));
  const from = opts.validity === "future" ? "280101000000Z" : "200101000000Z";
  const to = opts.validity === "expired" ? "250101000000Z" : "400101000000Z";
  const outerAlg = sigAlg(issuer.hash);
  const tbsAlg = opts.mismatchedAlgorithm ? sigAlg(issuer.hash === "sha256" ? "sha384" : "sha256") : outerAlg;
  const tbs = seq(
    der(0xa0, int(2)), int(serial), tbsAlg, opts.issuerNameDer ?? distinguishedName(issuer.name),
    seq(utc(from), utc(to)), distinguishedName(subject.name, opts.subjectNameDefect),
    subject.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...exts)),
  );
  const signature = sign(issuer.hash, tbs, issuer.privateKey);
  if (opts.invalidSignature) signature[signature.length - 1] = signature[signature.length - 1]! ^ 1;
  return seq(tbs, outerAlg, der(0x03, Buffer.from([0]), signature));
}

export function createAttestAuthority(rootOpts: CertificateOptions = {}, interOpts: CertificateOptions = {}) {
  const rootKey = makeEcKey("Fixture Test Root", "secp384r1");
  const issuer = makeEcKey("Fixture Test Intermediate", "prime256v1");
  const ca = { basicConstraints: "ca", keyUsage: "certificate" } as const;
  return {
    root: makeCert(rootKey, rootKey, 1, { ...ca, ...rootOpts }),
    intermediate: makeCert(issuer, rootKey, 2, { ...ca, pathLen: 0, ...interOpts }),
    issuer,
  };
}
export type AttestAuthority = ReturnType<typeof createAttestAuthority>;

export function createAppleDevice() {
  const leaf = makeEcKey("Fixture Test Device", "prime256v1");
  const jwk = leaf.publicKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  const id = sha256Buf(Buffer.from([4]), x, y);
  return { leaf, x, y, id, keyId: id.toString("base64") };
}
export type AppleDevice = ReturnType<typeof createAppleDevice>;

export const productionGuid = Buffer.concat([Buffer.from("appattest"), Buffer.alloc(7)]);
export const sandboxGuid = Buffer.from("appattestdevelop");
export const appleExtensions = encodeCbor(new Map<string | number, CborInput>([
  ["apple_bundle_version_01", "1"],
  ["apple_validation_category_01", Buffer.from([1, 0, 0, 0])],
]));

export interface BuildAttestationOptions {
  env: "sandbox" | "production";
  bundleId: string;
  clientData: Uint8Array;
  teamId?: string;
  rp?: Buffer;
  count?: number;
  flags?: number;
  aaguid?: Buffer;
  credentialId?: Buffer;
  coseDevice?: AppleDevice;
  coseAlg?: number;
  leaf?: CertificateOptions;
  fmt?: string;
  includeRoot?: boolean;
  appendToAuthData?: Buffer;
}

export function buildAppleAttestation(
  authority: AttestAuthority,
  device: AppleDevice,
  opts: BuildAttestationOptions,
): string {
  const cose = opts.coseDevice ?? device;
  const coseKey = encodeCbor(new Map<number | string, CborInput>([
    [1, 2], [3, opts.coseAlg ?? -7], [-1, 1], [-2, cose.x], [-3, cose.y],
  ]));
  const cred = opts.credentialId ?? device.id;
  const guid = opts.aaguid ?? (opts.env === "sandbox" ? sandboxGuid : productionGuid);
  const rp = opts.rp ?? sha256Buf(`${opts.teamId ?? TEST_TEAM}.${opts.bundleId}`);
  const authData = Buffer.concat([
    rp, word(opts.flags ?? 0x40, 1), word(opts.count ?? 0, 4), guid,
    word(cred.length, 2), cred, coseKey, opts.appendToAuthData ?? Buffer.alloc(0),
  ]);
  const nonce = sha256Buf(authData, sha256Buf(Buffer.from(opts.clientData)));
  const leaf = makeCert(device.leaf, authority.issuer, 3, { nonce, ...opts.leaf });
  const chain = opts.includeRoot ? [leaf, authority.intermediate, authority.root] : [leaf, authority.intermediate];
  return encodeCbor(new Map<string | number, CborInput>([
    ["fmt", opts.fmt ?? "apple-appattest"],
    ["attStmt", new Map<string | number, CborInput>([["x5c", chain], ["receipt", Buffer.from("fixture receipt")]])],
    ["authData", authData],
  ])).toString("base64url");
}

export interface BuildAssertionOptions {
  bundleId: string;
  clientData: Uint8Array;
  count: number;
  teamId?: string;
  rp?: Buffer;
  flags?: number;
  appendToAuthData?: Buffer;
  signer?: AppleDevice;
  raw?: boolean;
  signConcatenation?: boolean;
}

export function buildAppleAssertion(device: AppleDevice, opts: BuildAssertionOptions): string {
  const rp = opts.rp ?? sha256Buf(`${opts.teamId ?? TEST_TEAM}.${opts.bundleId}`);
  const authData = Buffer.concat([
    rp, word(opts.flags ?? 0x40, 1), word(opts.count, 4), opts.appendToAuthData ?? Buffer.alloc(0),
  ]);
  const joined = Buffer.concat([authData, sha256Buf(Buffer.from(opts.clientData))]);
  const signature = sign("sha256", opts.signConcatenation ? joined : sha256Buf(joined), {
    key: (opts.signer ?? device).leaf.privateKey,
    dsaEncoding: opts.raw ? "ieee-p1363" : "der",
  });
  return encodeCbor(new Map<string | number, CborInput>([
    ["signature", signature], ["authenticatorData", authData],
  ])).toString("base64url");
}

/** Transactional in-memory Durable Object storage tracking put/deleteAll/transaction counts. */
export class MockDurableStorage implements CfDurableObjectStorage {
  entries = new Map<string, unknown>();
  alarmAt: number | null = null;
  putCount = 0;
  deleteAllCount = 0;
  transactions = 0;
  #tail = Promise.resolve();

  async get<T>(key: string): Promise<T | undefined> {
    return structuredClone(this.entries.get(key)) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.putCount++;
    this.entries.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.entries.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.deleteAllCount++;
    this.entries.clear();
  }
  async setAlarm(time: number): Promise<void> {
    this.alarmAt = Number(time);
  }
  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
  transaction<T>(operation: (tx: CfDurableObjectTransaction) => Promise<T>): Promise<T> {
    const work = this.#tail.then(async () => {
      this.transactions++;
      const snap = structuredClone(this.entries);
      let snapAlarm = this.alarmAt;
      let snapPuts = 0;
      const tx: CfDurableObjectTransaction = {
        get: async <U>(key: string) => structuredClone(snap.get(key)) as U | undefined,
        put: async <U>(key: string, value: U) => { snapPuts++; snap.set(key, structuredClone(value)); },
        setAlarm: async (time: number) => { snapAlarm = Number(time); },
      };
      const value = await operation(tx);
      this.entries = snap;
      this.alarmAt = snapAlarm;
      this.putCount += snapPuts;
      return value;
    });
    this.#tail = work.then(() => {}, () => {});
    return work;
  }
}

export interface TestDurableActor { fetch(request: Request): Promise<Response> }

export function createTestDurableNamespace<A extends TestDurableActor>(
  createActor: (ctx: CfDurableObjectState, name: string) => A,
  opts: { freshActorPerCall?: boolean } = {},
) {
  const shards = new Map<string, MockDurableStorage>();
  const actors = new Map<string, A>();
  const visits: string[] = [];
  const rpcBodies: { shard: string; body: string }[] = [];
  const namespace: CfDurableObjectNamespace & {
    shards: Map<string, MockDurableStorage>; actors: Map<string, A>;
    visits: string[]; rpcBodies: { shard: string; body: string }[];
    evictActor(name: string): void;
  } = {
    shards, actors, visits, rpcBodies,
    evictActor(name: string) { actors.delete(name); },
    idFromName(name: string) { return name; },
    get(id: unknown) {
      const name = String(id);
      const storage = shards.get(name) ?? new MockDurableStorage();
      shards.set(name, storage);
      const getActor = () => {
        if (opts.freshActorPerCall) return createActor({ storage, blockConcurrencyWhile: op => op() }, name);
        let actor = actors.get(name);
        if (!actor) { actor = createActor({ storage, blockConcurrencyWhile: op => op() }, name); actors.set(name, actor); }
        return actor;
      };
      return {
        fetch: async (request: Request) => {
          visits.push(name);
          rpcBodies.push({ shard: name, body: await request.clone().text() });
          return getActor().fetch(request);
        },
      };
    },
  };
  return namespace;
}

export function checkEdgePackageIsolation(pkgDir: string, opts: { allowEdgeCore: boolean; minFiles: number }) {
  const pkgJson = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
  const violations: string[] = [];
  if (pkgJson.license !== "Apache-2.0") violations.push(`license:${String(pkgJson.license)}`);
  if (pkgJson.dependencies !== undefined) violations.push("has_runtime_dependencies");
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.name.endsWith(".ts") ? [p] : [];
  });
  const files = walk(join(pkgDir, "src"));
  if (files.length < opts.minFiles) violations.push(`too_few_files:${files.length}`);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const lines = src.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    if (lines > 900) violations.push(`over_900_lines:${file}:${lines}`);
    const isNode = file.includes("/adapters/node-") || file.includes("/src/node/");
    if (!isNode && /node:|\bBuffer\b|\bprocess\b/.test(src)) violations.push(`node_api_in_worker:${file}`);
    for (const m of src.matchAll(/["'](@kulo\/[^"']+)["']/g)) {
      const spec = m[1]!;
      const allowed = opts.allowEdgeCore && (spec === "@kulo/edge-core" || (isNode && spec === "@kulo/edge-core/node"));
      if (!allowed) violations.push(`forbidden_kulo_import:${file}:${spec}`);
    }
  }
  return { fileCount: files.length, violations };
}
