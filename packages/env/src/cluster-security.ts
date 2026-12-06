import fs from "node:fs";
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign as cryptoSign, timingSafeEqual,
  verify as cryptoVerify, type KeyObject,
} from "node:crypto";
import { isClusterHubEndpoint, type ClusterHubEndpoint, type ClusterRole } from "@kulo/protocol";
import { readPrivateJson, writePrivateJsonAtomic } from "./platform-fs.js";

export const CLUSTER_AUTH_HEADER = "x-kulo-cluster-auth" as const;

export const ID_RE = /^[a-zA-Z0-9_-]{1,100}$/, HEX64_RE = /^[a-f0-9]{64}$/;
const NONCE_RE = /^[a-f0-9]{32,64}$/;
const X25519_PFX = Buffer.from("302a300506032b656e032100", "hex"), ED25519_PFX = Buffer.from("302a300506032b6570032100", "hex");
const FS_ERRS = {
  dirErrorMessage: "集群目录不可用。", symlinkErrorMessage: "集群文件不能是符号链接。",
  fileErrorMessage: "集群文件须为普通文件。", modeErrorMessage: "集群文件权限须为 0600。",
};

export interface NodeIdentityFile { version: 1; nodeId: string; createdAt: number }
export interface ClusterMembershipSelfTokens { envToken: string; clientToken: string; syncToken: string }
export interface ClusterMembership {
  version: 1; hubId: string; nodeId: string; myRole: ClusterRole; epoch: number;
  primaryNodeId: string; preferredPrimaryNodeId: string; selfTokens?: ClusterMembershipSelfTokens; hubs: ClusterHubEndpoint[]; updatedAt: number;
}
export interface ClusterNodeKeyMaterial { version: 1; x25519PublicKey: string; x25519PrivateDerB64: string; ed25519PublicKey: string; ed25519PrivateDerB64: string }
interface EnvelopeMeta { version: 1; hubId: string; epoch: number; generation: number; senderNodeId: string; targetNodeId: string; requestNonce: string; resourceId: string }
export interface ClusterEncryptedEnvelopeHeader extends EnvelopeMeta { ephemeralPublicKey: string; iv: string; tag: string; signature: string }
export interface ClusterEncryptedEnvelope { header: ClusterEncryptedEnvelopeHeader; ciphertext: string }
export interface ParsedClusterAuthHeader { nodeId: string; timestampMs: number; nonce: string; hmacHex: string }

export const isLoopbackSocket = (a?: string): boolean => a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
export const generateClusterNodeId = (): string => `device-${randomBytes(8).toString("hex")}`;
export const isRfc1918Host = (h: string): boolean => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(h.replace(/^\[|\]$/g, ""));

export const isRec = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);
export const isTok = (v: unknown): v is string => typeof v === "string" && v.length > 0 && !/\s/.test(v);
const isInt = (v: unknown, min = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const u8 = (s: string) => Buffer.from(s, "utf8"), b64 = (b: Buffer) => b.toString("base64"), fromB64 = (s: string) => Buffer.from(s, "base64");
const b64u = (b: Buffer) => b.toString("base64url"), fromB64u = (s: string) => Buffer.from(s, "base64url");
const pkcs8 = (s: string) => createPrivateKey({ key: fromB64(s), format: "der", type: "pkcs8" });
const rawSpki = (k: KeyObject, pfx: Buffer) => k.export({ format: "der", type: "spki" }).subarray(pfx.length);
const checkKek = (k: Buffer) => { if (k.length !== 32) throw new Error("封装密钥长度无效。"); };
const gcmSeal = (k: Buffer, iv: Buffer, aad: Buffer, pt: Buffer) => {
  const c = createCipheriv("aes-256-gcm", k, iv).setAAD(aad);
  return { ct: Buffer.concat([c.update(pt), c.final()]), tag: c.getAuthTag() };
};
const gcmOpen = (k: Buffer, iv: Buffer, aad: Buffer, tag: Buffer, ct: Buffer) => {
  const d = createDecipheriv("aes-256-gcm", k, iv).setAAD(aad).setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
};

export function readNodeIdentity(file: string): string | undefined {
  const raw = readPrivateJson(file, FS_ERRS);
  if (raw === undefined) return;
  if (!isRec(raw) || raw.version !== 1 || !isId(raw.nodeId) || raw.nodeId === "local") throw new Error("节点身份无效。");
  return raw.nodeId;
}
export function readOrCreateNodeIdentity(file: string, fallback?: string): string {
  const cur = readNodeIdentity(file);
  if (cur) return cur;
  const nodeId = fallback && ID_RE.test(fallback) && fallback !== "local" ? fallback : generateClusterNodeId();
  writePrivateJsonAtomic(file, { version: 1, nodeId, createdAt: Date.now() } satisfies NodeIdentityFile, FS_ERRS);
  return nodeId;
}

export function validateClusterMembership(v: unknown): ClusterMembership {
  if (!isRec(v) || v.version !== 1 || !isId(v.hubId) || !isId(v.nodeId) || v.nodeId === "local" ||
      (v.myRole !== "primary" && v.myRole !== "standby" && v.myRole !== "peer") || !isInt(v.epoch, 1) ||
      !isId(v.primaryNodeId) || !isId(v.preferredPrimaryNodeId) || !isInt(v.updatedAt) ||
      !Array.isArray(v.hubs) || v.hubs.length > 32 || !v.hubs.every(isClusterHubEndpoint)) throw new Error("集群成员无效。");
  let selfTokens: ClusterMembershipSelfTokens | undefined;
  if (v.selfTokens !== undefined) {
    const t = v.selfTokens;
    if (!isRec(t) || !isTok(t.envToken) || !isTok(t.clientToken) || !isTok(t.syncToken) || t.envToken === t.clientToken) throw new Error("集群凭证无效。");
    selfTokens = { envToken: t.envToken, clientToken: t.clientToken, syncToken: t.syncToken };
  }
  return {
    version: 1, hubId: v.hubId, nodeId: v.nodeId, myRole: v.myRole, epoch: v.epoch,
    primaryNodeId: v.primaryNodeId, preferredPrimaryNodeId: v.preferredPrimaryNodeId,
    ...(selfTokens && { selfTokens }), hubs: v.hubs, updatedAt: v.updatedAt,
  };
}
export const readClusterMembership = (file: string): ClusterMembership | null => { const r = readPrivateJson(file, FS_ERRS); return r === undefined ? null : validateClusterMembership(r); };
export const saveClusterMembership = (file: string, m: ClusterMembership): void => writePrivateJsonAtomic(file, validateClusterMembership(m), FS_ERRS);
export function removeClusterMembership(file: string): void {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st?.isFile() && !st.isSymbolicLink()) fs.unlinkSync(file);
}

export function generateClusterNodeKeyMaterial(): ClusterNodeKeyMaterial {
  const x = generateKeyPairSync("x25519"), ed = generateKeyPairSync("ed25519");
  const der = (k: KeyObject) => b64(k.export({ format: "der", type: "pkcs8" }));
  return { version: 1, x25519PublicKey: b64u(rawSpki(x.publicKey, X25519_PFX)), x25519PrivateDerB64: der(x.privateKey), ed25519PublicKey: b64u(rawSpki(ed.publicKey, ED25519_PFX)), ed25519PrivateDerB64: der(ed.privateKey) };
}
function importRawPub(s: string, pfx: Buffer, label: string) {
  const raw = fromB64u(s);
  if (raw.length !== 32) throw new Error(`无效 ${label} 公钥。`);
  return createPublicKey({ key: Buffer.concat([pfx, raw]), format: "der", type: "spki" });
}
export const importRawX25519PublicKey = (raw: string) => importRawPub(raw, X25519_PFX, "X25519");
export const importRawEd25519PublicKey = (raw: string) => importRawPub(raw, ED25519_PFX, "Ed25519");

const keyAad = (c: string) => u8(`kulo-cluster-key-v1\0${c}`);
export function encryptKeyMaterialWithKek(mat: ClusterNodeKeyMaterial, kek: Buffer, aadCtx: string): string {
  checkKek(kek);
  const iv = randomBytes(12), pt = u8(JSON.stringify(mat));
  try {
    const { ct, tag } = gcmSeal(kek, iv, keyAad(aadCtx), pt);
    return JSON.stringify({ version: 1, iv: b64(iv), tag: b64(tag), data: b64(ct) });
  } finally { pt.fill(0); }
}
export function decryptKeyMaterialWithKek(raw: string, kek: Buffer, aadCtx: string): ClusterNodeKeyMaterial {
  checkKek(kek);
  const p = JSON.parse(raw) as { version?: number; iv?: string; tag?: string; data?: string };
  if (p?.version !== 1 || typeof p.iv !== "string" || typeof p.tag !== "string" || typeof p.data !== "string") throw new Error("密钥封装无效。");
  const pt = gcmOpen(kek, fromB64(p.iv), keyAad(aadCtx), fromB64(p.tag), fromB64(p.data));
  try {
    const m = JSON.parse(pt.toString("utf8")) as ClusterNodeKeyMaterial;
    if (m?.version !== 1 || ![m.x25519PublicKey, m.x25519PrivateDerB64, m.ed25519PublicKey, m.ed25519PrivateDerB64].every((s) => typeof s === "string")) throw new Error("密钥损坏。");
    return m;
  } finally { pt.fill(0); }
}

interface AuthFields { secret: string; nodeId: string; method: string; pathWithQuery: string; body?: Buffer | string }
export function computeClusterAuthHmac(i: AuthFields & { timestampMs: number; nonce: string }): string {
  const buf = i.body ? (Buffer.isBuffer(i.body) ? i.body : u8(i.body)) : Buffer.alloc(0);
  const msg = ["kulo-cluster-auth-v1", i.nodeId, i.method.toUpperCase(), i.pathWithQuery, String(i.timestampMs), i.nonce, createHash("sha256").update(buf).digest("hex")].join("\n");
  return createHmac("sha256", i.secret).update(msg).digest("hex");
}
export function createClusterAuthHeader(i: AuthFields & { timestampMs?: number; nonce?: string }) {
  const timestampMs = i.timestampMs ?? Date.now(), nonce = i.nonce ?? randomBytes(16).toString("hex");
  return { header: `v1:${i.nodeId}:${timestampMs}:${nonce}:${computeClusterAuthHmac({ ...i, timestampMs, nonce })}`, nonce, timestampMs };
}
export function parseClusterAuthHeader(raw?: string): ParsedClusterAuthHeader | null {
  if (typeof raw !== "string" || raw.length > 512) return null;
  const p = raw.trim().split(":");
  if (p.length !== 5 || p[0] !== "v1") return null;
  const [, nodeId, ts, nonce, hmacHex] = p;
  if (!nodeId || !ID_RE.test(nodeId) || !ts || !/^\d{10,16}$/.test(ts) || !nonce || !NONCE_RE.test(nonce) || !hmacHex || !HEX64_RE.test(hmacHex)) return null;
  const timestampMs = Number(ts);
  return Number.isSafeInteger(timestampMs) ? { nodeId, timestampMs, nonce, hmacHex } : null;
}

export class ClusterNonceGuard {
  readonly #seen = new Map<string, number>();
  constructor(private readonly windowMs = 60_000, private readonly maxEntries = 10_000) {}
  verifyAndConsume(i: { headerValue?: string; method: string; pathWithQuery: string; body?: Buffer | string; resolveSecret: (id: string) => string | undefined; now?: number }):
    { ok: true; nodeId: string; nonce: string } | { ok: false; reason: string } {
    const fail = (reason: string) => ({ ok: false as const, reason });
    const p = parseClusterAuthHeader(i.headerValue);
    if (!p) return fail("invalid_auth_header");
    const now = i.now ?? Date.now();
    if (Math.abs(now - p.timestampMs) > this.windowMs) return fail("timestamp_out_of_window");
    const secret = i.resolveSecret(p.nodeId);
    if (!secret) return fail("unknown_node");
    const got = Buffer.from(p.hmacHex, "hex"), exp = Buffer.from(computeClusterAuthHmac({ ...i, secret, nodeId: p.nodeId, timestampMs: p.timestampMs, nonce: p.nonce }), "hex");
    if (got.length !== exp.length || !timingSafeEqual(got, exp)) return fail("invalid_hmac");
    for (const [k, t] of this.#seen) if (t <= now) this.#seen.delete(k);
    const key = `${p.nodeId}:${p.nonce}`;
    if (this.#seen.has(key)) return fail("replayed_nonce");
    if (this.#seen.size >= this.maxEntries) { const old = this.#seen.keys().next().value; if (old) this.#seen.delete(old); }
    this.#seen.set(key, now + this.windowMs * 2);
    return { ok: true, nodeId: p.nodeId, nonce: p.nonce };
  }
}

const envAad = (f: EnvelopeMeta) => u8(JSON.stringify([f.version, f.hubId, f.epoch, f.generation, f.senderNodeId, f.targetNodeId, f.requestNonce, f.resourceId]));
const envKey = (priv: KeyObject, pub: KeyObject, f: EnvelopeMeta) => {
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  const info = u8(`kulo-sync-e2e-v1|${f.hubId}|${f.epoch}|${f.senderNodeId}|${f.targetNodeId}|${f.resourceId}`);
  return { shared, aes: Buffer.from(hkdfSync("sha256", shared, u8(f.requestNonce), info, 32)) };
};
const sigBytes = (aad: Buffer, eph: Buffer, iv: Buffer, tag: Buffer, ct: Buffer) => Buffer.concat([aad, eph, iv, tag, createHash("sha256").update(ct).digest()]);

export function encryptClusterEnvelope(
  i: Omit<EnvelopeMeta, "version"> & { plaintext: Buffer; recipientX25519PublicKey: string; senderEd25519PrivateDerB64: string },
): ClusterEncryptedEnvelope {
  const eph = generateKeyPairSync("x25519"), ephRaw = rawSpki(eph.publicKey, X25519_PFX);
  const meta: EnvelopeMeta = { version: 1, hubId: i.hubId, epoch: i.epoch, generation: i.generation, senderNodeId: i.senderNodeId, targetNodeId: i.targetNodeId, requestNonce: i.requestNonce, resourceId: i.resourceId };
  const { shared, aes } = envKey(eph.privateKey, importRawX25519PublicKey(i.recipientX25519PublicKey), meta);
  const iv = randomBytes(12), aad = envAad(meta);
  let ct: Buffer, tag: Buffer;
  try { ({ ct, tag } = gcmSeal(aes, iv, aad, i.plaintext)); } finally { shared.fill(0); aes.fill(0); }
  const sig = cryptoSign(null, sigBytes(aad, ephRaw, iv, tag, ct), pkcs8(i.senderEd25519PrivateDerB64));
  return { header: { ...meta, ephemeralPublicKey: b64u(ephRaw), iv: b64(iv), tag: b64(tag), signature: b64u(sig) }, ciphertext: b64(ct) };
}

export function verifyAndDecryptClusterEnvelope(i: {
  envelope: ClusterEncryptedEnvelope; expectedHubId: string; expectedMinEpoch: number; expectedTargetNodeId: string;
  expectedRequestNonce?: string; expectedResourceId?: string; expectedSenderIdentityPublicKey: string; recipientX25519PrivateDerB64: string;
}): Buffer {
  const { header: h, ciphertext } = i.envelope;
  if (!h || h.version !== 1 || h.hubId !== i.expectedHubId || h.epoch < i.expectedMinEpoch || h.targetNodeId !== i.expectedTargetNodeId ||
      (i.expectedRequestNonce !== undefined && h.requestNonce !== i.expectedRequestNonce) || (i.expectedResourceId !== undefined && h.resourceId !== i.expectedResourceId)) {
    throw new Error("信封头校验失败。");
  }
  const ephRaw = fromB64u(h.ephemeralPublicKey);
  if (ephRaw.length !== 32) throw new Error("临时公钥无效。");
  const iv = fromB64(h.iv), tag = fromB64(h.tag), ct = fromB64(ciphertext);
  if (iv.length !== 12 || tag.length !== 16) throw new Error("加密参数无效。");
  const aad = envAad(h);
  if (!cryptoVerify(null, sigBytes(aad, ephRaw, iv, tag, ct), importRawEd25519PublicKey(i.expectedSenderIdentityPublicKey), fromB64u(h.signature))) {
    throw new Error("签名验证失败。");
  }
  const { shared, aes } = envKey(pkcs8(i.recipientX25519PrivateDerB64), importRawX25519PublicKey(h.ephemeralPublicKey), h);
  try { return gcmOpen(aes, iv, aad, tag, ct); } finally { shared.fill(0); aes.fill(0); }
}

export async function probeUrlsHappyEyeballs<T>(
  urls: readonly string[], probe: (url: string, signal: AbortSignal) => Promise<T>,
  o: { timeoutMs?: number; staggerMs?: number; signal?: AbortSignal } = {},
): Promise<{ url: string; value: T }> {
  const uniq = [...new Set(urls.filter(Boolean))];
  if (!uniq.length) throw new Error("没有可探测的主机地址。");
  const lan: string[] = [], rest: string[] = [];
  for (const u of uniq) { try { (isRfc1918Host(new URL(u).hostname) ? lan : rest).push(u); } catch { rest.push(u); } }
  const first = lan.length ? lan : rest, second = lan.length ? rest : [];
  const ac = new AbortController(), onAbort = () => ac.abort();
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const dl = setTimeout(onAbort, o.timeoutMs ?? 3_000).unref();
  let settled = false, rem = uniq.length, lastErr: unknown = new Error("所有候选地址均不可达。");
  return new Promise((resolve, reject) => {
    let st: NodeJS.Timeout | undefined;
    const done = () => { clearTimeout(st); clearTimeout(dl); o.signal?.removeEventListener("abort", onAbort); };
    const go = (url: string) => {
      if (settled) return;
      void probe(url, ac.signal).then((value) => { if (settled) return; settled = true; done(); ac.abort(); resolve({ url, value }); },
        (e) => { lastErr = e; if (!settled && --rem <= 0) { settled = true; done(); reject(lastErr); } });
    };
    first.forEach(go);
    if (second.length) st = setTimeout(() => second.forEach(go), o.staggerMs ?? 150).unref();
  });
}
