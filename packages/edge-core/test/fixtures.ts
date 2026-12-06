// SPDX-License-Identifier: Apache-2.0
import { createHash, generateKeyPairSync, sign, verify, X509Certificate, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSerialQueue, type CfDurableObjectNamespace, type CfDurableObjectState,
  type CfDurableObjectStorage, type CfDurableObjectTransaction,
} from "../src/core/state-do.js";

export const TEST_TEAM = "TESTTEAM42";
export const APPLE_ROOT_SHA256 = "1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932";
export const certSha256 = (pem: string) => new X509Certificate(pem).fingerprint256.replaceAll(":", "").toLowerCase();
export const fillB64 = (byte: number, url = false) => Buffer.alloc(32, byte).toString(url ? "base64url" : "base64");
export function createP256Key() {
  const k = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { ...k, pem: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
export function verifyEs256Jwt(jwt: string, key: KeyObject): boolean {
  const [h, c, s] = jwt.split(".");
  return verify("sha256", Buffer.from(`${h}.${c}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"));
}
export function tempDir(prefix: string, onFinish: (fn: () => void) => void): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onFinish(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export function jsonClient(origin: string, fetchFn: (r: Request) => Promise<Response>) {
  return async (path: string, o: { method?: string; body?: unknown; headers?: Record<string, string>; ip?: string } = {}) => {
    const headers = new Headers(o.headers);
    if (o.ip) headers.set("cf-connecting-ip", o.ip);
    if (o.body !== undefined) headers.set("content-type", "application/json");
    const res = await fetchFn(new Request(origin + path, {
      method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers,
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
}

const cat = Buffer.concat;
const B = (x: Uint8Array | string | number[]) => Buffer.from(x as never);
const sha = (...p: (Buffer | Uint8Array | string)[]) => createHash("sha256").update(cat(p.map(B))).digest();
const word = (v: number, len: number) => {
  const b = Buffer.alloc(len);
  b.writeUIntBE(v, 0, len);
  return b;
};

export type CborInput = number | string | Buffer | CborInput[] | Map<number | string, CborInput>;
const cborHead = (m: number, v: number) => v < 24
  ? B([(m << 5) | v])
  : cat([B([(m << 5) | (v <= 0xff ? 24 : v <= 0xffff ? 25 : 26)]), word(v, v <= 0xff ? 1 : v <= 0xffff ? 2 : 4)]);
export function encodeCbor(v: CborInput): Buffer {
  if (typeof v === "number") return v < 0 ? cborHead(1, -1 - v) : cborHead(0, v);
  if (typeof v === "string" || Buffer.isBuffer(v)) {
    const b = B(v);
    return cat([cborHead(typeof v === "string" ? 3 : 2, b.length), b]);
  }
  if (Array.isArray(v)) return cat([cborHead(4, v.length), ...v.map(encodeCbor)]);
  const es = Array.from(v, ([k, x]) => [encodeCbor(k), encodeCbor(x)] as const).sort(([a], [b]) => Buffer.compare(a, b));
  return cat([cborHead(5, es.length), ...es.flat()]);
}
const cmap = (es: [number | string, CborInput][]) => encodeCbor(new Map(es));

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = cat(parts);
  const w = body.length <= 0xff ? 1 : 2;
  const len = body.length < 128 ? word(body.length, 1) : cat([word(0x80 | w, 1), word(body.length, w)]);
  return cat([word(tag, 1), len, body]);
}
function oid(v: string): Buffer {
  const [a, b, ...tail] = v.split(".").map(Number);
  const out = [a! * 40 + b!];
  for (let c of tail) {
    const g = [c & 127];
    while ((c = Math.floor(c / 128)) > 0) g.unshift((c & 127) | 128);
    out.push(...g);
  }
  return der(0x06, B(out));
}
const seq = (...v: Buffer[]) => der(0x30, ...v);
const int = (v: number) => der(0x02, word(v, 1));
const oct = (v: Buffer) => der(0x04, v);
const yes = der(0x01, B([0xff]));
const utc = (t: string) => der(0x17, Buffer.from(t, "ascii"));
const sigAlg = (h: "sha256" | "sha384") => seq(oid(h === "sha256" ? "1.2.840.10045.4.3.2" : "1.2.840.10045.4.3.3"));

export type NameDefect = "deepValue" | "childExceedsSet" | "nonminimalLength" | "missingSet";
function dn(name: string, defect?: NameDefect): Buffer {
  const t = B(name);
  let val = defect === "nonminimalLength" ? cat([B([0x0c, 0x81, t.length]), t]) : der(0x0c, t);
  if (defect === "deepValue") for (let i = 0; i < 18; i++) val = seq(val);
  const attr = seq(oid("2.5.4.3"), val);
  return defect === "missingSet" ? seq(attr) : seq(der(0x31, defect === "childExceedsSet" ? attr.subarray(0, -1) : attr));
}

interface CertKey { name: string; publicKey: KeyObject; privateKey: KeyObject; hash: "sha256" | "sha384" }
const ecKey = (name: string, curve: "prime256v1" | "secp384r1"): CertKey =>
  ({ name, ...generateKeyPairSync("ec", { namedCurve: curve }), hash: curve === "secp384r1" ? "sha384" : "sha256" });
export interface CertificateOptions {
  validity?: "current" | "expired" | "future"; basicConstraints?: "omit" | "ca" | "leaf" | "explicitFalse";
  pathLen?: number; keyUsage?: "omit" | "certificate" | "digital" | "certificateWithPadding";
  mismatchedAlgorithm?: boolean; invalidSignature?: boolean; subjectNameDefect?: NameDefect; issuerNameDer?: Buffer; nonce?: Buffer;
}
function makeCert(sub: CertKey, iss: CertKey, serial: number, o: CertificateOptions = {}): Buffer {
  const exts: Buffer[] = [];
  if (o.basicConstraints !== "omit") {
    const bc = o.basicConstraints === "ca" ? [yes] : o.basicConstraints === "explicitFalse" ? [der(0x01, B([0]))] : [];
    if (o.pathLen !== undefined) bc.push(int(o.pathLen));
    exts.push(seq(oid("2.5.29.19"), yes, oct(seq(...bc))));
  }
  if (o.keyUsage !== "omit") {
    const bits = { digital: [7, 0x80], certificate: [2, 0x04], certificateWithPadding: [0, 0x04] }[o.keyUsage ?? "digital"];
    exts.push(seq(oid("2.5.29.15"), yes, oct(der(0x03, B(bits)))));
  }
  if (o.nonce) exts.push(seq(oid("1.2.840.113635.100.8.2"), oct(seq(der(0xa1, oct(o.nonce))))));
  const outer = sigAlg(iss.hash);
  const tbsAlg = o.mismatchedAlgorithm ? sigAlg(iss.hash === "sha256" ? "sha384" : "sha256") : outer;
  const tbs = seq(
    der(0xa0, int(2)), int(serial), tbsAlg, o.issuerNameDer ?? dn(iss.name),
    seq(utc(o.validity === "future" ? "280101000000Z" : "200101000000Z"), utc(o.validity === "expired" ? "250101000000Z" : "400101000000Z")),
    dn(sub.name, o.subjectNameDefect), sub.publicKey.export({ type: "spki", format: "der" }), der(0xa3, seq(...exts)),
  );
  const sig = sign(iss.hash, tbs, iss.privateKey);
  if (o.invalidSignature) sig[sig.length - 1]! ^= 1;
  return seq(tbs, outer, der(0x03, B([0]), sig));
}

export function createAttestAuthority(rootOpts: CertificateOptions = {}, interOpts: CertificateOptions = {}) {
  const [rk, issuer] = [ecKey("Fixture Root", "secp384r1"), ecKey("Fixture Inter", "prime256v1")];
  const ca = { basicConstraints: "ca", keyUsage: "certificate" } as const;
  return { root: makeCert(rk, rk, 1, { ...ca, ...rootOpts }), intermediate: makeCert(issuer, rk, 2, { ...ca, pathLen: 0, ...interOpts }), issuer };
}
export type AttestAuthority = ReturnType<typeof createAttestAuthority>;
export function createAppleDevice() {
  const leaf = ecKey("Fixture Device", "prime256v1");
  const jwk = leaf.publicKey.export({ format: "jwk" });
  const [x, y] = [Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")];
  const id = sha(B([4]), x, y);
  return { leaf, x, y, id, keyId: id.toString("base64") };
}
export type AppleDevice = ReturnType<typeof createAppleDevice>;

export const productionGuid = cat([B("appattest"), Buffer.alloc(7)]);
export const sandboxGuid = B("appattestdevelop");
export const appleExtensions = cmap([["apple_bundle_version_01", "1"], ["apple_validation_category_01", B([1, 0, 0, 0])]]);
interface AuthBase { bundleId: string; clientData: Uint8Array; teamId?: string; rp?: Buffer; flags?: number; appendToAuthData?: Buffer }
export interface BuildAttestationOptions extends AuthBase {
  env: "sandbox" | "production"; count?: number; aaguid?: Buffer; credentialId?: Buffer;
  coseDevice?: AppleDevice; coseAlg?: number; leaf?: CertificateOptions; fmt?: string; includeRoot?: boolean;
}
export interface BuildAssertionOptions extends AuthBase { count: number; signer?: AppleDevice; raw?: boolean; signConcatenation?: boolean }
const authHead = (o: AuthBase, count: number) =>
  cat([o.rp ?? sha(`${o.teamId ?? TEST_TEAM}.${o.bundleId}`), word(o.flags ?? 0x40, 1), word(count, 4)]);
export function buildAppleAttestation(auth: AttestAuthority, dev: AppleDevice, o: BuildAttestationOptions): string {
  const cose = o.coseDevice ?? dev;
  const coseKey = cmap([[1, 2], [3, o.coseAlg ?? -7], [-1, 1], [-2, cose.x], [-3, cose.y]]);
  const cred = o.credentialId ?? dev.id;
  const authData = cat([
    authHead(o, o.count ?? 0), o.aaguid ?? (o.env === "sandbox" ? sandboxGuid : productionGuid),
    word(cred.length, 2), cred, coseKey, o.appendToAuthData ?? Buffer.alloc(0),
  ]);
  const leaf = makeCert(dev.leaf, auth.issuer, 3, { nonce: sha(authData, sha(o.clientData)), ...o.leaf });
  const chain = o.includeRoot ? [leaf, auth.intermediate, auth.root] : [leaf, auth.intermediate];
  return cmap([["fmt", o.fmt ?? "apple-appattest"], ["authData", authData], ["attStmt", new Map<string | number, CborInput>([["x5c", chain], ["receipt", B("fixture")]])]]).toString("base64url");
}
export function buildAppleAssertion(dev: AppleDevice, o: BuildAssertionOptions): string {
  const authData = cat([authHead(o, o.count), o.appendToAuthData ?? Buffer.alloc(0)]);
  const joined = cat([authData, sha(o.clientData)]);
  const sig = sign("sha256", o.signConcatenation ? joined : sha(joined), {
    key: (o.signer ?? dev).leaf.privateKey, dsaEncoding: o.raw ? "ieee-p1363" : "der",
  });
  return cmap([["signature", sig], ["authenticatorData", authData]]).toString("base64url");
}

const cl = structuredClone;
export class MockDurableStorage implements CfDurableObjectStorage {
  entries = new Map<string, unknown>();
  alarmAt: number | null = null;
  putCount = 0;
  deleteAllCount = 0;
  transactions = 0;
  readonly #enqueue = createSerialQueue();
  async get<T>(k: string) { return cl(this.entries.get(k)) as T | undefined; }
  async put<T>(k: string, v: T) { return void (this.putCount++, this.entries.set(k, cl(v))); }
  async delete(k: string) { return this.entries.delete(k); }
  async deleteAll() { return void (this.deleteAllCount++, this.entries.clear()); }
  async setAlarm(t: number) { this.alarmAt = Number(t); }
  async deleteAlarm() { this.alarmAt = null; }
  transaction<T>(op: (tx: CfDurableObjectTransaction) => Promise<T>): Promise<T> {
    return this.#enqueue(async () => {
      this.transactions++;
      const snap = cl(this.entries);
      let [snapAlarm, snapPuts] = [this.alarmAt, 0];
      const val = await op({
        get: async <U>(k: string) => cl(snap.get(k)) as U | undefined,
        put: async <U>(k: string, v: U) => void (snapPuts++, snap.set(k, cl(v))),
        setAlarm: async t => { snapAlarm = Number(t); },
      });
      return (this.entries = snap, this.alarmAt = snapAlarm, this.putCount += snapPuts, val);
    });
  }
}

export interface TestDurableActor { fetch(request: Request): Promise<Response> }
export function createTestDurableNamespace<A extends TestDurableActor>(
  createActor: (ctx: CfDurableObjectState, name: string) => A, opts: { freshActorPerCall?: boolean } = {},
) {
  const [shards, actors] = [new Map<string, MockDurableStorage>(), new Map<string, A>()];
  const visits: string[] = [];
  const rpcBodies: { shard: string; body: string }[] = [];
  const ns: CfDurableObjectNamespace & {
    shards: typeof shards; actors: typeof actors; visits: string[]; rpcBodies: typeof rpcBodies; evictActor(n: string): void;
  } = {
    shards, actors, visits, rpcBodies, evictActor: n => void actors.delete(n), idFromName: n => n,
    get(id: unknown) {
      const name = String(id);
      const storage = shards.get(name) ?? shards.set(name, new MockDurableStorage()).get(name)!;
      const ctx: CfDurableObjectState = { storage, blockConcurrencyWhile: op => op() };
      return {
        fetch: async (req: Request) => {
          visits.push(name);
          rpcBodies.push({ shard: name, body: await req.clone().text() });
          const actor = opts.freshActorPerCall ? createActor(ctx, name)
            : actors.get(name) ?? actors.set(name, createActor(ctx, name)).get(name)!;
          return actor.fetch(req);
        },
      };
    },
  };
  return ns;
}

export function checkEdgePackageIsolation(pkgDir: string, opts: { allowEdgeCore: boolean; minFiles: number }) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
  const violations: string[] = [];
  if (pkg.license !== "Apache-2.0") violations.push(`license:${String(pkg.license)}`);
  if (pkg.dependencies !== undefined) violations.push("has_runtime_dependencies");
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : [],
  );
  const files = walk(join(pkgDir, "src"));
  if (files.length < opts.minFiles) violations.push(`too_few_files:${files.length}`);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const n = src.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
    if (n > 900) violations.push(`over_900_lines:${f}:${n}`);
    const isNode = f.includes("/adapters/node-") || f.includes("/src/node/");
    if (!isNode && /node:|\bBuffer\b|\bprocess\b/.test(src)) violations.push(`node_api_in_worker:${f}`);
    for (const [, spec] of src.matchAll(/["'](@kulo\/[^"']+)["']/g)) {
      if (!opts.allowEdgeCore || (spec !== "@kulo/edge-core" && (!isNode || spec !== "@kulo/edge-core/node"))) {
        violations.push(`forbidden_kulo_import:${f}:${spec}`);
      }
    }
  }
  return { fileCount: files.length, violations };
}
