import fs from "node:fs";
import http from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { isIP, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { hasForbiddenPosixPermissions, isOwnerMismatch, writePrivateJsonAtomic } from "./platform-fs.js";

const H_CH = "x-kulo-instance-challenge", H_REQ = "x-kulo-instance-request", H_ST = "x-kulo-instance-status";
const H_INST = "x-kulo-instance-proof", H_CRED = "x-kulo-credential-proof", HEX64 = /^[a-f0-9]{64}$/;
const RETRY_ERRS = new Set(["ECONNREFUSED", "ECONNRESET", "ABORT_ERR", "EHOSTUNREACH"]);

export interface LocalInstanceFiles { directory: string; name: string; identity?: string }
export interface LocalInstanceStatus { pid: number; role?: "hub" | "joined"; hubUrl?: string; ready?: boolean; error?: string }
type Endpoint = { address: string; port: number; key: string };

export const localListenerOrigin = (b: Pick<AddressInfo, "address" | "port">): string => {
  const h = b.address === "0.0.0.0" ? "127.0.0.1" : b.address === "::" ? "::1" : b.address;
  return `http://${isIP(h) === 6 ? `[${h}]` : h}:${b.port}`;
};
export class LocalInstanceInUseError extends Error { constructor(readonly directory: string, message: string) { super(message); } }

const lockFile = (f: LocalInstanceFiles) => path.join(f.directory, `${f.name}-owner.sqlite`);
const epFile = (f: LocalInstanceFiles) => path.join(f.directory, `${f.name}-endpoint.json`);
export const localInstanceLockFiles = (n: string): readonly string[] => [`${n}-owner.sqlite`, `${n}-owner.sqlite-wal`, `${n}-owner.sqlite-shm`, `${n}-endpoint.json`];
export const KULO_RUNTIME_INSTANCE_FILES: readonly string[] = localInstanceLockFiles("kulo-runtime");
export const HUB_STATE_LOCK_FILES: readonly string[] = localInstanceLockFiles("hub");

function lockDir(f: LocalInstanceFiles) {
  const file = lockFile(f), st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error("Kulo 运行锁文件无效。");
  const db = new DatabaseSync(file);
  try { db.exec("BEGIN IMMEDIATE"); return db; }
  catch (e) { db.close(); if ((e as { errcode?: number }).errcode === 5) return; throw e; }
}
const mac = (key: string, parts: readonly unknown[]) => createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(parts)).digest("hex");
const isLocalIp = (a: string) => Boolean(isIP(a)) && (a.startsWith("127.") || a === "::1" || Object.values(os.networkInterfaces()).some((l) => l?.some((i) => i.address === a)));

export class LocalInstanceOwner {
  readonly #key = randomBytes(32).toString("hex");
  readonly #addrs = new Set<AddressInfo>();
  #closed = false;
  private constructor(private readonly files: LocalInstanceFiles, private readonly db: DatabaseSync) {}

  static acquire(loc: LocalInstanceFiles, busyMsg: string): LocalInstanceOwner {
    fs.mkdirSync(loc.directory, { recursive: true, mode: 0o700 });
    const files = { ...loc, directory: fs.realpathSync(loc.directory) }, db = lockDir(files);
    if (!db) throw new LocalInstanceInUseError(files.directory, busyMsg);
    try { fs.rmSync(epFile(files), { force: true }); return new LocalInstanceOwner(files, db); }
    catch (e) { db.close(); throw e; }
  }
  publish(addr: AddressInfo): () => void {
    if (this.#closed) throw new Error("Kulo 已关闭。");
    this.#addrs.add(addr);
    try { this.#write(); } catch (e) { this.#addrs.delete(addr); throw e; }
    return () => { if (this.#addrs.delete(addr) && !this.#closed) this.#write(); };
  }
  #write() {
    const file = epFile(this.files), b = [...this.#addrs].at(-1);
    if (!b) { fs.rmSync(file, { force: true }); return; }
    writePrivateJsonAtomic(file, { address: b.address, port: b.port, key: this.#key }, { pretty: false, fsync: false });
  }
  proveLocalIdentity(req: http.IncomingMessage, res: http.ServerResponse, tok?: string, status?: Omit<LocalInstanceStatus, "pid">) {
    const ch = req.headers[H_CH], rem = req.socket.remoteAddress;
    if (this.#closed || typeof ch !== "string" || !HEX64.test(ch) || !rem ||
        !(rem === req.socket.localAddress || rem === "::ffff:127.0.0.1" || isLocalIp(rem))) return false;
    const id = [ch, req.socket.localPort, this.files.identity ?? null], m = (...a: unknown[]) => mac(this.#key, a);
    if (req.headers[H_REQ] !== m("request", ...id)) return false;
    const details = Buffer.from(JSON.stringify({ ...status, pid: process.pid })).toString("base64url");
    res.setHeader(H_ST, details);
    res.setHeader(H_INST, m("instance", ...id, details));
    res.setHeader(H_CRED, m("credential", ...id, tok ?? null));
    return true;
  }
  close() {
    if (this.#closed) return;
    this.#closed = true; this.#addrs.clear();
    try { fs.rmSync(epFile(this.files), { force: true }); } finally { this.db.close(); }
  }
}

function readEp(files: LocalInstanceFiles) {
  const bad = () => new Error("无法核对 Kulo 运行地址。");
  let fd: number;
  try { fd = fs.openSync(epFile(files), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  let item: Partial<Endpoint> | null;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4096 || hasForbiddenPosixPermissions(st) || isOwnerMismatch(st)) throw bad();
    try { item = JSON.parse(fs.readFileSync(fd, "utf8")) as Partial<Endpoint> | null; }
    catch (e) { if (e instanceof SyntaxError) throw bad(); throw e; }
  } finally { fs.closeSync(fd); }
  const { key, port, address: addr } = item ?? {};
  if (typeof key !== "string" || !HEX64.test(key) || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof addr !== "string" || (addr !== "0.0.0.0" && addr !== "::" && !isLocalIp(addr))) throw bad();
  return item as Endpoint;
}

async function probe(ep: Endpoint, files: LocalInstanceFiles, route: string, tok?: string) {
  const url = new URL(localListenerOrigin(ep)), ch = randomBytes(32).toString("hex");
  const id = [ch, ep.port, files.identity ?? null], m = (...a: unknown[]) => mac(ep.key, a);
  const hdrs = await new Promise<http.IncomingHttpHeaders | undefined>((resolve, reject) => {
    http.get(new URL(route, url), { agent: false, signal: AbortSignal.timeout(1000), headers: { [H_CH]: ch, [H_REQ]: m("request", ...id) } }, (res) => {
      resolve(res.statusCode === 200 ? res.headers : undefined); res.destroy();
    }).once("error", (e: NodeJS.ErrnoException) => { if (RETRY_ERRS.has(e.code ?? "")) resolve(undefined); else reject(e); });
  });
  const details = hdrs?.[H_ST];
  if (!hdrs || typeof details !== "string" || hdrs[H_INST] !== m("instance", ...id, details)) return;
  if (hdrs[H_CRED] !== m("credential", ...id, null)) {
    if (!tok || hdrs[H_CRED] !== m("credential", ...id, tok)) throw new Error("管理密钥与运行实例不匹配。");
    url.searchParams.set("token", tok);
  }
  return { url, status: JSON.parse(Buffer.from(details, "base64url").toString("utf8")) as LocalInstanceStatus };
}

export async function discoverLocalInstance(files: LocalInstanceFiles, route: string, token?: string, timeoutMs = 90_000): Promise<{ url: URL; status: LocalInstanceStatus } | undefined> {
  for (const end = Date.now() + timeoutMs;;) {
    if (!fs.lstatSync(lockFile(files), { throwIfNoEntry: false })) return;
    const db = lockDir(files);
    if (db) { db.close(); return; }
    const ep = readEp(files), found = ep && (await probe(ep, files, route, token));
    if (found) return found;
    const rem = end - Date.now();
    if (rem <= 0) break;
    await delay(Math.min(150, rem));
  }
  throw new Error("Kulo 已在运行，但界面暂未就绪。");
}

export const claimKuloRuntime = (directory: string) => LocalInstanceOwner.acquire({ directory, name: "kulo-runtime" }, "Kulo 数据已在运行，请使用 open 打开。");
export const discoverKuloRuntime = (directory: string, token?: string) => discoverLocalInstance({ directory, name: "kulo-runtime" }, "/_kulo/instance", token);
