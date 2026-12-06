import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { LocalConnectionVault } from "./connection-vault.js";
import { ConnectionVaultError, type ConnectionVaultErrorCode } from "./connection-vault-errors.js";

export type PushVault = Pick<LocalConnectionVault, "get" | "set" | "delete" | "ready"> &
  Partial<Pick<LocalConnectionVault, "entries" | "storedRefs">>;

const VAULT_CODES: readonly ConnectionVaultErrorCode[] = [
  "connection_vault_unavailable", "connection_vault_locked", "connection_vault_key_missing",
  "connection_vault_corrupt", "connection_vault_io", "connection_vault_invalid_input", "connection_vault_busy",
];
export const VAULT_DEFERRED_CODES = new Set<string>(VAULT_CODES.slice(0, 3));

export function resolveVaultErrorCode(error?: unknown): ConnectionVaultErrorCode {
  if (error instanceof ConnectionVaultError) return error.code;
  const msg = error instanceof Error ? error.message : error;
  return VAULT_CODES.find((c) => c === msg || new ConnectionVaultError(c).message === msg) ?? "connection_vault_unavailable";
}

export function vaultUnavailableError<E>(Ctor: new (s: number, c: string, m: string) => E, error?: unknown) {
  const code = resolveVaultErrorCode(error);
  return { code, error: new Ctor(503, code, new ConnectionVaultError(code).message) };
}

export async function requireReadyVault<V extends PushVault>(vault: V | undefined): Promise<V> {
  if (!vault) throw new ConnectionVaultError("connection_vault_unavailable");
  const st = await vault.ready();
  if (!st.available) throw new ConnectionVaultError(resolveVaultErrorCode(st.error));
  return vault;
}

export const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const optNonNegInt = (v: unknown): v is number | undefined => v === undefined || isNonNegInt(v);
export const bumpAt = (now: () => number, prev?: number): number => Math.max(now(), (prev ?? -1) + 1);
export const nullDict = <T>(values?: Record<string, T>): Record<string, T> =>
  Object.assign(Object.create(null) as Record<string, T>, values);
export const jsonEqual = (a: unknown, b: unknown): boolean =>
  isDeepStrictEqual(JSON.parse(JSON.stringify(a) ?? "null"), JSON.parse(JSON.stringify(b) ?? "null"));
export const stripBrackets = (host: string): string => host.replace(/^\[|\]$/g, "");

export function proxyBasicAuth(proxy: URL): string | undefined {
  if (!proxy.username && !proxy.password) return undefined;
  return `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
}

export async function raceAbort<T>(work: () => Promise<T>, signal: AbortSignal, onAbort?: () => T): Promise<T> {
  if (signal.aborted) return onAbort ? onAbort() : Promise.reject(signal.reason);
  let abort!: () => void;
  const canceled = new Promise<T>((resolve, reject) => {
    abort = () => (onAbort ? resolve(onAbort()) : reject(signal.reason));
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work(), canceled]); }
  finally { signal.removeEventListener("abort", abort); }
}

export function readPushJson(filePath: string, onInvalid: () => Error, checkStat = false): unknown {
  try {
    const before = checkStat ? fs.lstatSync(filePath) : undefined;
    if (before && !before.isFile()) throw onInvalid();
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (before && (stat.dev !== before.dev || stat.ino !== before.ino))) throw onInvalid();
      return JSON.parse(fs.readFileSync(fd, "utf8")) as unknown;
    } finally { fs.closeSync(fd); }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw onInvalid();
  }
}

export function writePushJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(value) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, filePath);
  } finally { fs.rmSync(temp, { force: true }); }
}

export class RecentDedupeCache {
  readonly #entries = new Map<string, number>();
  constructor(readonly ttlMs: number, readonly maxSize?: number, readonly inclusive = false) {}

  #live = (until: number, now: number) => (this.inclusive ? until >= now : until > now);

  hasAny(keys: readonly string[], now: number, refresh = false): boolean {
    for (const k of keys) {
      const u = this.#entries.get(k);
      if (u !== undefined && this.#live(u, now)) {
        if (refresh) { this.#entries.delete(k); this.#entries.set(k, u); }
        return true;
      }
    }
    return false;
  }

  record(keys: readonly string[], now: number, keepExisting = false): void {
    const until = now + this.ttlMs;
    for (const k of keys) {
      if (keepExisting && this.#entries.has(k)) continue;
      this.#entries.delete(k); this.#entries.set(k, until);
    }
    if (this.maxSize !== undefined) {
      while (this.#entries.size > this.maxSize) this.#entries.delete(this.#entries.keys().next().value!);
    }
  }

  pruneExpired(now: number): void {
    for (const [k, u] of this.#entries) { if (this.#live(u, now)) break; this.#entries.delete(k); }
  }
  deleteByPrefix(prefix: string): void {
    for (const k of this.#entries.keys()) if (k.startsWith(prefix)) this.#entries.delete(k);
  }
  clear(): void { this.#entries.clear(); }
}
