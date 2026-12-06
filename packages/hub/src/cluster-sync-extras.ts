import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import * as E from "@kulo/env";
import type { BuiltinMemoryClusterMeta, ClusterHubEndpoint } from "@kulo/protocol";
import { getOrCreateClusterKek, runWithClusterKeyLock, type ConnectionSecretFields, type ConnectionVaultKeyStore } from "./connection-vault.js";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeFileAtomic, writeJsonFileAtomic } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { isAllowedLegacyHubUrl } from "./device-helpers.js";

export const SYNC_META_FILE = "cluster-sync-meta.json";
export const CLUSTER_SYNC_EXTRA_SQLITE_DBS = ["assistant.sqlite", "memory.sqlite", "health.sqlite"] as const;
export const CLUSTER_SYNC_SQLITE_DBS = ["kulo.sqlite", ...CLUSTER_SYNC_EXTRA_SQLITE_DBS] as const;
export type ClusterSyncSqliteDbName = (typeof CLUSTER_SYNC_SQLITE_DBS)[number];
export const CLUSTER_APNS_FILES = ["apns-config.json", "apns-devices.json"] as const;
export const CLUSTER_PUSH_V2_FILES = ["push-relay.json", "push-channels.json", "push-privacy-state.json"] as const;
export const CLUSTER_CLOUD_P2P_FILE = "kulo-cloud-p2p.json" as const;
export const CLUSTER_PUSH_FILES = [...CLUSTER_APNS_FILES, ...CLUSTER_PUSH_V2_FILES] as const;
export const CLUSTER_SYNC_SQLITE_SET: ReadonlySet<string> = new Set(CLUSTER_SYNC_SQLITE_DBS);
export const CLUSTER_SYNC_SQLITE_WAL_SHM: readonly string[] = CLUSTER_SYNC_SQLITE_DBS.flatMap((n) => [`${n}-wal`, `${n}-shm`]);
export const CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS: readonly string[] = [
  ...CLUSTER_SYNC_SQLITE_DBS, ...CLUSTER_SYNC_SQLITE_WAL_SHM, ...CLUSTER_PUSH_FILES, CLUSTER_CLOUD_P2P_FILE,
  "kulo.sqlite.redaction-pending", "memory.sqlite.redaction-pending",
  "conversation-history.sqlite", "conversation-history.sqlite-wal", "conversation-history.sqlite-shm", "backups",
];
export const CLUSTER_CONFLICT_CORE_FILES: readonly string[] = [
  ...CLUSTER_SYNC_SQLITE_DBS, ...CLUSTER_SYNC_SQLITE_WAL_SHM, "devices.json", "connections.json", SYNC_META_FILE,
];
export const CLUSTER_BUILTIN_MEMORY_CAPABILITY = "builtin-memory-v1";
export const CLUSTER_APNS_HEALTH_CAPABILITY = "apns-health-v1";
export const CLUSTER_HEALTH_PROFILE_V2_CAPABILITY = "health-profile-v2";
export const CLUSTER_PUSH_V2_CAPABILITY = "push-v2";
export const CLUSTER_KULO_CLOUD_P2P_CAPABILITY = "kulo-cloud-p2p-v1";
export const BUILTIN_MEMORY_FAILOVER_PAUSE_FILE = "memory.sqlite.failover-paused";
export const APNS_HEALTH_MANIFEST_RESOURCE = `manifest:${CLUSTER_APNS_HEALTH_CAPABILITY}`;
export const SUPPORTED_STANDBY_SYNC_CAPABILITIES: ReadonlySet<string> = new Set([
  CLUSTER_BUILTIN_MEMORY_CAPABILITY, CLUSTER_APNS_HEALTH_CAPABILITY, CLUSTER_HEALTH_PROFILE_V2_CAPABILITY,
  CLUSTER_PUSH_V2_CAPABILITY, CLUSTER_KULO_CLOUD_P2P_CAPABILITY,
]);
export const TIER3_FIXED_FILES = [
  "devices.json", "connections.json", ...CLUSTER_PUSH_FILES, CLUSTER_CLOUD_P2P_FILE, "state-version.json",
  "models-cache.json", "model-metadata-cache.json", "android-notification-decisions.json", "device-ssh-known-hosts", SYNC_META_FILE,
] as const;
export const CONNECTION_KNOWN_HOSTS_PATH = /^connection-runtime\/connection-[a-f0-9-]{16,64}\.known-hosts$/;
export const MAX_SYNC_KNOWN_HOSTS_BYTES = 64 * 1024;
const KNOWN_HOSTS_FILE = /^(connection-[a-f0-9-]{16,64})\.known-hosts$/;
const PAGE_HASH_BYTES = 16;
const PAGE_HASH_CHUNK = 2 * 1024 * 1024;
const FLOOR_FILE = "health-clear-floor.json";
const HEALTH_DB = "health.sqlite";
const APNS_DEVS = "apns-devices.json";
const NO_CAP = "当前备用主机不支持同步能力：";
const BAD_FLOOR = "备用健康数据清除底线无效。";

export class ClusterSyncHttpError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "ClusterSyncHttpError"; }
}
export interface WalkedFile { relPath: string; absPath: string; size: number; mtimeMs: number }
export interface AppleHealthClusterMeta { clearTargetEpoch: number; appliedClearEpoch: number; clearedAt: number; schemaVersion: number; sha256?: string }
export interface ClusterSyncMeta { version: 1; generation: number; vaultRevision: number }
export interface ClusterSyncSqliteEntry { name: ClusterSyncSqliteDbName; size: number; sha256: string; pageSize: number; pageCount: number; pageHashesGzipBase64: string }
export interface ClusterSyncFileEntry { path: string; size: number; sha256: string; mtimeMs: number }
export interface ClusterSyncManifest {
  version: 1; hubId: string; primaryNodeId: string; clusterEpoch: number; generation: number; createdAt: number;
  vaultRevision: number; vaultCount: number; sqlite: ClusterSyncSqliteEntry[]; files: ClusterSyncFileEntry[]; uploads: ClusterSyncFileEntry[];
  requiredCapabilities?: string[]; requiredDbs?: ClusterSyncSqliteDbName[];
  builtinMemoryMeta?: BuiltinMemoryClusterMeta; healthMeta?: AppleHealthClusterMeta;
}
export interface ClusterSyncSqlitePagesResponse { generation: number; db: ClusterSyncSqliteDbName; pageSize: number; totalSize: number; chunks: Array<{ page: number; dataBase64: string }> }
export interface ClusterSyncFileChunkResponse { generation: number; path: string; offset: number; totalSize: number; sha256: string; dataBase64: string }
export interface ClusterSyncVaultPayload { version: 1; generation: number; vaultRevision: number; entries: Array<{ ref: string; fields: ConnectionSecretFields }> }
export interface StandbyReplicaState {
  version: 1; hubId: string; primaryNodeId: string; epoch: number; generation: number; vaultRevision: number; syncedAt: number;
  pendingVaultEnvelope: boolean; uploadsComplete: boolean; builtinMemoryMeta?: BuiltinMemoryClusterMeta; healthMeta?: AppleHealthClusterMeta;
}
export interface EnsureClusterKeysOptions { dataDir: string; hubStateDir: string; standbyDir: string; keyStore?: ConnectionVaultKeyStore }
export interface ClusterSyncTransportConfig {
  hubId: string; nodeId: string; syncToken: string; getPrimaryUrl: () => string;
  getPrimaryNodeId?: () => string; getPrimarySpkiSHA256?: () => string | undefined; getClusterEpoch: () => number;
}
export interface ClusterSyncRequestContext { config: ClusterSyncTransportConfig; stopSignal: AbortSignal; keys: E.ClusterNodeKeyMaterial; senderIdentityPub: string }
type HealthMeta = AppleHealthClusterMeta;
type HealthFloor = Pick<HealthMeta, "clearTargetEpoch" | "clearedAt"> & { unverified?: true };
type SnapInv = { sqlite: ReadonlyArray<{ name: string; sha256: string }>; files: ReadonlyArray<{ path: string }> };

function fail(msg: string): never { throw new Error(msg); }
export const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
export const mkdir700 = (d: string) => { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); };
export const rmrf = (p: string) => fs.rmSync(p, { recursive: true, force: true });
export const rmf = (p: string) => fs.rmSync(p, { force: true });
export const linkOrCopyFile = (s: string, d: string) => { try { fs.linkSync(s, d); } catch { fs.copyFileSync(s, d); } };
export const isTrustedSshKnownHostsPath = (rel: string) => CONNECTION_KNOWN_HOSTS_PATH.test(rel);
export const shouldSkipTempFile = (n: string) => n.endsWith(".tmp") || n.endsWith(".part") || n.endsWith(".lock") || n === ".DS_Store";
export const shouldSkipUploadEntry = (n: string) => shouldSkipTempFile(n) || n === "drafts" || n === ".incomplete";

export function withReadOnlySqlite<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return fn(db); } finally { try { db.close(); } catch {} }
}

export function clearStalePromotionFiles(stateDir: string) {
  const dir = join(stateDir, "cache"), st = lstat(dir);
  if (st) {
    if (!st.isDirectory()) fail("Unsafe Hub cache directory during promotion.");
    rmf(join(dir, "apns-runtime-state.json"));
    rmf(join(dir, "push-runtime-state.json"));
  }
  for (const s of CLUSTER_SYNC_STALE_SQLITE_ARTIFACTS) rmrf(join(stateDir, s));
}

export function readApnsDevicesVersion(file: string): number | undefined {
  try {
    const v = readJsonFile<{ version?: unknown }>(file, { noFollow: true })?.version;
    return typeof v === "number" && Number.isInteger(v) ? v : undefined;
  } catch (e) {
    const c = (e as NodeJS.ErrnoException).code;
    if (e instanceof SyntaxError || c === "ELOOP" || (e instanceof Error && e.message.startsWith("Expected regular file:"))) return;
    throw e;
  }
}

export function parseReplicaBuiltinMemoryMeta(raw: unknown) {
  if (!isRecord(raw)) return;
  const { clearTargetEpoch, appliedClearEpoch, lastAppliedSeq } = raw;
  return typeof clearTargetEpoch === "number" && typeof appliedClearEpoch === "number" && typeof lastAppliedSeq === "number"
    ? { clearTargetEpoch, appliedClearEpoch, lastAppliedSeq } : undefined;
}

export function verifyReplicaBuiltinMemoryMeta(replicaDir: string, meta?: { clearTargetEpoch: number; appliedClearEpoch: number }): { ok: boolean; reason?: string } {
  if (!meta) return { ok: true };
  if (meta.appliedClearEpoch < meta.clearTargetEpoch) return { ok: false, reason: "primary_clear_incomplete" };
  const dbPath = join(replicaDir, "memory.sqlite");
  if (!fs.existsSync(dbPath)) return meta.clearTargetEpoch === 0 ? { ok: true } : { ok: false, reason: "memory_db_missing" };
  try {
    return withReadOnlySqlite(dbPath, (db) => {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'applied_clear_epoch'").get() as { value?: string } | undefined;
      const applied = Number(row?.value ?? 0);
      return Number.isSafeInteger(applied) && applied >= meta.clearTargetEpoch ? { ok: true } : { ok: false, reason: "replica_clear_epoch_behind" };
    });
  } catch { return { ok: false, reason: "memory_db_unreadable" }; }
}

const assertCaps = (caps: Iterable<string>, sup = SUPPORTED_STANDBY_SYNC_CAPABILITIES) => {
  for (const c of caps) if (!sup.has(c)) fail(`${NO_CAP}${c}`);
};

export function verifyStagedManifestBuiltinMemory(stageDir: string, m: { requiredCapabilities?: string[]; builtinMemoryMeta?: { clearTargetEpoch: number; appliedClearEpoch: number } }) {
  assertCaps(m.requiredCapabilities ?? []);
  if (!SUPPORTED_STANDBY_SYNC_CAPABILITIES.has(CLUSTER_PUSH_V2_CAPABILITY) &&
      (CLUSTER_PUSH_V2_FILES.some((n) => lstat(join(stageDir, n))) || readApnsDevicesVersion(join(stageDir, APNS_DEVS)) === 2)) {
    fail(`${NO_CAP}${CLUSTER_PUSH_V2_CAPABILITY}`);
  }
  if (!SUPPORTED_STANDBY_SYNC_CAPABILITIES.has(CLUSTER_KULO_CLOUD_P2P_CAPABILITY) && lstat(join(stageDir, CLUSTER_CLOUD_P2P_FILE))) {
    fail(`${NO_CAP}${CLUSTER_KULO_CLOUD_P2P_CAPABILITY}`);
  }
  const c = verifyReplicaBuiltinMemoryMeta(stageDir, m.builtinMemoryMeta);
  if (!c.ok) fail(`同步快照内置记忆校验失败（${c.reason ?? "unverified"}）。`);
}

export function isSafeSyncRelativePath(rel: string): boolean {
  if (!rel || rel.length > 512 || /[\0\\]/.test(rel) || rel.startsWith("/") || rel.endsWith("/")) return false;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  return (TIER3_FIXED_FILES as readonly string[]).includes(rel) || CONNECTION_KNOWN_HOSTS_PATH.test(rel) ||
    ((rel.startsWith("identity/") || rel.startsWith("skills/") || rel.startsWith("uploads/")) && parts.length >= 2);
}

export function walkRegularFiles(rootDir: string, prefix: string, opts: { skipNames?: (n: string) => boolean; excludedPaths?: ReadonlySet<string> } = {}): WalkedFile[] {
  const out: WalkedFile[] = [], rootSt = lstat(rootDir);
  if (!rootSt?.isDirectory() || rootSt.isSymbolicLink()) return out;
  if (opts.excludedPaths) {
    rootDir = fs.realpathSync(rootDir);
    for (const ex of opts.excludedPaths) if (rootDir === ex || rootDir.startsWith(ex + sep)) return out;
  }
  const visit = (dir: string, base: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (opts.skipNames?.(e.name)) continue;
      const abs = join(dir, e.name);
      if (opts.excludedPaths?.has(abs)) continue;
      const st = lstat(abs);
      if (!st || st.isSymbolicLink()) continue;
      const rel = base ? `${base}/${e.name}` : e.name;
      if (st.isDirectory()) visit(abs, rel);
      else if (st.isFile()) out.push({ relPath: `${prefix}/${rel}`, absPath: abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
    }
  };
  visit(rootDir, "");
  return out;
}

export function collectTrustedSshConnectionIds(file: string): Set<string> {
  const ids = new Set<string>();
  const raw = readJsonFile<{ connections?: Record<string, { kind?: unknown; trustedHostFingerprint?: unknown }> } | undefined>(file, { onCorrupt: () => undefined });
  for (const [id, r] of Object.entries(raw?.connections ?? {})) {
    if (/^connection-[a-f0-9-]{16,64}$/.test(id) && r?.kind === "ssh" && typeof r.trustedHostFingerprint === "string" && r.trustedHostFingerprint) ids.add(id);
  }
  return ids;
}

function listKnownHosts(rootDir: string) {
  const dir = join(rootDir, "connection-runtime"), st = lstat(dir);
  if (!st?.isDirectory() || st.isSymbolicLink()) return null;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const files: Array<{ id: string; name: string; abs: string; st: fs.Stats }> = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const m = KNOWN_HOSTS_FILE.exec(e.name);
    if (!m) continue;
    const abs = join(dir, e.name), fst = lstat(abs);
    if (fst?.isFile() && !fst.isSymbolicLink()) files.push({ id: m[1]!, name: e.name, abs, st: fst });
  }
  return { dir, files };
}

export function collectTrustedSshKnownHostsFiles(stateDir: string, trustedIds: ReadonlySet<string>): WalkedFile[] {
  const listed = trustedIds.size ? listKnownHosts(stateDir) : null;
  return listed ? listed.files
    .filter((f) => trustedIds.has(f.id) && f.st.size > 0 && f.st.size <= MAX_SYNC_KNOWN_HOSTS_BYTES)
    .map((f) => ({ relPath: `connection-runtime/${f.name}`, absPath: f.abs, size: f.st.size, mtimeMs: Math.floor(f.st.mtimeMs) })) : [];
}

export function enforceConnectionRuntimePermissions(rootDir: string) {
  const listed = process.platform === "win32" ? null : listKnownHosts(rootDir);
  if (!listed) return;
  fs.chmodSync(listed.dir, 0o700);
  for (const f of listed.files) try { fs.chmodSync(f.abs, 0o600); } catch {}
}

export async function ensureLocalClusterKeys(o: EnsureClusterKeysOptions): Promise<E.ClusterNodeKeyMaterial> {
  const dataDir = resolve(o.dataDir), keyFile = join(resolve(o.standbyDir), "sync-key.enc"), aad = `sync-key:${dataDir}`;
  return runWithClusterKeyLock({ dataDir, hubStateDir: o.hubStateDir, keyStore: o.keyStore }, async () => {
    const exists = fs.existsSync(keyFile);
    const kek = await getOrCreateClusterKek({ dataDir, hubStateDir: o.hubStateDir, keyStore: o.keyStore, create: !exists });
    try {
      if (exists) {
        const st = fs.lstatSync(keyFile);
        if (!st.isFile() || st.isSymbolicLink()) fail("节点同步密钥文件类型无效。");
        return E.decryptKeyMaterialWithKek(fs.readFileSync(keyFile, "utf8"), kek, aad);
      }
      const gen = E.generateClusterNodeKeyMaterial();
      writeFileAtomic(keyFile, E.encryptKeyMaterialWithKek(gen, kek, aad), { mode: 0o600 });
      return gen;
    } finally { kek.fill(0); }
  });
}

export function readSyncMeta(stateDir: string): ClusterSyncMeta {
  const p = readJsonFile<Partial<ClusterSyncMeta> | undefined>(join(stateDir, SYNC_META_FILE), { noFollow: true, onCorrupt: () => undefined });
  return { version: 1, generation: isNonNegInt(p?.generation) ? p.generation : 0, vaultRevision: isNonNegInt(p?.vaultRevision) ? p.vaultRevision : 0 };
}
export const writeSyncMeta = (stateDir: string, meta: ClusterSyncMeta) =>
  writeJsonFileAtomic(join(stateDir, SYNC_META_FILE), meta, { mode: 0o600, pretty: true });

export function readReplicaState(replicaDir: string): StandbyReplicaState | null {
  try {
    const p = readJsonFile<Partial<StandbyReplicaState>>(join(replicaDir, "replica-state.json"), { noFollow: true });
    if (!p || p.version !== 1 || typeof p.hubId !== "string" || typeof p.primaryNodeId !== "string" ||
        typeof p.epoch !== "number" || typeof p.generation !== "number" || typeof p.vaultRevision !== "number" || typeof p.syncedAt !== "number") return null;
    return compact({
      version: 1 as const, hubId: p.hubId, primaryNodeId: p.primaryNodeId, epoch: p.epoch, generation: p.generation,
      vaultRevision: p.vaultRevision, syncedAt: p.syncedAt, pendingVaultEnvelope: Boolean(p.pendingVaultEnvelope), uploadsComplete: Boolean(p.uploadsComplete),
      builtinMemoryMeta: parseReplicaBuiltinMemoryMeta(p.builtinMemoryMeta),
      healthMeta: p.healthMeta !== undefined ? parseHealthClusterMeta(p.healthMeta) : undefined,
    });
  } catch { return null; }
}

export function safeResolveUnder(rootDir: string, rel: string): string {
  const root = resolve(rootDir), target = resolve(root, rel);
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw new ClusterSyncHttpError(400, "invalid_sync_path", "同步文件路径越界。");
  return target;
}

export const clusterNodeUrls = (hub: Pick<ClusterHubEndpoint, "urls" | "endpoints">) =>
  [...new Set([...hub.urls, ...(hub.endpoints ?? []).map((e) => e.origin)].filter(isAllowedLegacyHubUrl))];

export function fetchClusterNode(url: string, init: RequestInit, spki?: string, nodeId?: string): Promise<Response> {
  return spki !== undefined && new URL(url).protocol === "https:"
    ? E.pinnedFetch(url, { ...init, redirect: "error" }, { expectedSpkiSHA256: spki, nodeId }) : fetch(url, init);
}

export async function fetchEncryptedJson<T>(ctx: ClusterSyncRequestContext, method: "GET" | "POST", pq: string, body: unknown, resId: string): Promise<T> {
  return JSON.parse((await fetchAndDecryptEnvelope(ctx, method, pq, body, resId)).plaintext.toString("utf8")) as T;
}

export async function fetchAndDecryptEnvelope(
  { config, stopSignal, keys, senderIdentityPub }: ClusterSyncRequestContext, method: "GET" | "POST", pq: string, body: unknown, resId: string,
): Promise<{ envelope: E.ClusterEncryptedEnvelope; plaintext: Buffer }> {
  const ser = body === undefined ? undefined : JSON.stringify(body);
  const { header, nonce } = E.createClusterAuthHeader({ secret: config.syncToken, nodeId: config.nodeId, method, pathWithQuery: pq, body: ser });
  const res = await fetchClusterNode(
    `${config.getPrimaryUrl().replace(/\/$/, "")}${pq}`,
    {
      method, headers: { [E.CLUSTER_AUTH_HEADER]: header, ...(ser !== undefined && { "content-type": "application/json" }) },
      ...(ser !== undefined && { body: ser }), signal: AbortSignal.any([stopSignal, AbortSignal.timeout(30_000)]),
    },
    config.getPrimarySpkiSHA256?.(), config.getPrimaryNodeId?.(),
  );
  const raw = await res.text();
  if (!res.ok) {
    let code = "sync_http_error", msg = `同步请求失败（HTTP ${res.status}）`;
    try { const p = JSON.parse(raw) as { code?: string; error?: string }; code = p.code || code; msg = p.error || msg; } catch {}
    throw new ClusterSyncHttpError(res.status, code, msg);
  }
  const envelope = JSON.parse(raw) as E.ClusterEncryptedEnvelope;
  const plaintext = E.verifyAndDecryptClusterEnvelope({
    envelope, expectedHubId: config.hubId, expectedMinEpoch: config.getClusterEpoch(), expectedTargetNodeId: config.nodeId, expectedRequestNonce: nonce,
    expectedResourceId: resId === "manifest" && envelope.header?.resourceId === APNS_HEALTH_MANIFEST_RESOURCE ? APNS_HEALTH_MANIFEST_RESOURCE : resId,
    expectedSenderIdentityPublicKey: senderIdentityPub, recipientX25519PrivateDerB64: keys.x25519PrivateDerB64,
  });
  return { envelope, plaintext };
}

export function verifySqliteQuickCheck(filePath: string, errorPrefix?: string) {
  withReadOnlySqlite(filePath, (db) => {
    const row = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
    if (row?.quick_check !== "ok") fail(errorPrefix ? `${errorPrefix}${basename(filePath)}` : `SQLite quick_check failed: ${String(row?.quick_check ?? "unknown")}`);
  });
}

export function collectSnapshotIdentityFiles(identityDir: string, stateDir: string, snapshotsDir: string) {
  const root = fs.realpathSync(stateDir);
  const excludedPaths = new Set([
    join(root, "cache"), fs.realpathSync(snapshotsDir),
    ...[HEALTH_DB, `${HEALTH_DB}-wal`, `${HEALTH_DB}-shm`, `${HEALTH_DB}-journal`, ...CLUSTER_PUSH_FILES, CLUSTER_CLOUD_P2P_FILE].map((n) => join(root, n)),
  ]);
  return walkRegularFiles(identityDir, "identity", { skipNames: shouldSkipTempFile, excludedPaths });
}

export async function backupSnapshotSqlite(src: string, dst: string): Promise<boolean> {
  const st = lstat(src);
  if (!st) return false;
  if (!st.isFile()) fail("数据库备份源必须为普通文件。");
  return withReadOnlySqlite(src, async (db) => {
    fs.closeSync(fs.openSync(dst, "wx", 0o600));
    db.exec("PRAGMA busy_timeout = 5000");
    await sqliteBackup(db, dst, { rate: 256 });
    return true;
  });
}

export async function backupExtraSqlite(
  sources: { stateDir: string; backupAssistantLedger?: (d: string) => Promise<boolean>; backupSqliteDb?: (n: Exclude<ClusterSyncSqliteDbName, "kulo.sqlite">, d: string) => Promise<boolean> },
  name: Exclude<ClusterSyncSqliteDbName, "kulo.sqlite">, dst: string,
): Promise<boolean> {
  if (sources.backupSqliteDb) return sources.backupSqliteDb(name, dst);
  if (name === "assistant.sqlite" && sources.backupAssistantLedger) return sources.backupAssistantLedger(dst);
  return backupSnapshotSqlite(join(sources.stateDir, name), dst);
}

export function reuseSnapshotTier3Files<T extends ClusterSyncFileEntry>(p: {
  prevFilesDir: string; filesSnapDir: string; prevFiles: readonly T[]; syncMetaFile: string;
  resolveFile: (root: string, rel: string) => string; writeSyncMeta: () => void;
}): ClusterSyncFileEntry[] {
  const out: ClusterSyncFileEntry[] = [];
  const pushMeta = (dst: string) => { p.writeSyncMeta(); out.push({ path: p.syncMetaFile, ...sha256File(dst) }); };
  let wrote = false;
  for (const prev of p.prevFiles) {
    const dst = p.resolveFile(p.filesSnapDir, prev.path);
    mkdir700(dirname(dst));
    if (prev.path === p.syncMetaFile) { pushMeta(dst); wrote = true; }
    else { linkOrCopyFile(p.resolveFile(p.prevFilesDir, prev.path), dst); out.push({ ...prev }); }
  }
  if (!wrote) pushMeta(p.resolveFile(p.filesSnapDir, p.syncMetaFile));
  return out;
}

export async function computeSqlitePageHashesAsync(filePath: string, pageSize = 4096) {
  const st = await fs.promises.lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink()) fail(`Invalid SQLite snapshot file: ${filePath}`);
  const pageCount = Math.ceil(st.size / pageSize), pageHashes = Buffer.allocUnsafe(pageCount * PAGE_HASH_BYTES), full = createHash("sha256");
  if (!st.size) return { size: 0, sha256: full.digest("hex"), pageCount: 0, pageHashes };
  const buf = Buffer.allocUnsafe(Math.min(st.size, Math.max(1, Math.floor(PAGE_HASH_CHUNK / pageSize)) * pageSize));
  const fh = await fs.promises.open(filePath, "r");
  try {
    for (let off = 0, page = 0; off < st.size;) {
      const target = Math.min(buf.length, st.size - off);
      let filled = 0;
      while (filled < target) {
        const { bytesRead } = await fh.read(buf, filled, target - filled, off + filled);
        if (!bytesRead) break;
        filled += bytesRead;
      }
      if (!filled) break;
      const chunk = buf.subarray(0, filled);
      full.update(chunk);
      for (let pos = 0; pos < filled; pos += pageSize, page++) {
        createHash("sha256").update(chunk.subarray(pos, Math.min(pos + pageSize, filled))).digest().copy(pageHashes, page * PAGE_HASH_BYTES, 0, PAGE_HASH_BYTES);
      }
      off += filled;
    }
  } finally { await fh.close(); }
  return { size: st.size, sha256: full.digest("hex"), pageCount, pageHashes };
}

export function sha256File(filePath: string) {
  const st = fs.lstatSync(filePath);
  if (!st.isFile()) fail(`Invalid regular file: ${filePath}`);
  const hash = createHash("sha256"), fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (let n: number; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return { size: st.size, sha256: hash.digest("hex"), mtimeMs: Math.floor(st.mtimeMs) };
}

export function cachedSha256(cache: Map<string, { size: number; mtimeMs: number; sha256: string }>, key: string, abs: string, size: number, mtimeMs: number) {
  const hit = cache.get(key);
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit;
  const info = sha256File(abs);
  cache.set(key, info);
  return info;
}

export const manifestEnvelopeResource = (inv: SnapInv) =>
  inv.sqlite.some((d) => d.name === HEALTH_DB) || inv.files.some((f) => (CLUSTER_PUSH_FILES as readonly string[]).includes(f.path))
    ? APNS_HEALTH_MANIFEST_RESOURCE : "manifest";

export function requiredSnapshotCapabilities(
  inv: SnapInv & { healthMeta?: Pick<HealthMeta, "schemaVersion">; apnsDevicesVersion?: number; readApnsDevicesVersion?: () => number | undefined; filesDir?: string },
): string[] {
  const caps: string[] = [], dbs = new Set(inv.sqlite.map((d) => d.name)), files = new Set(inv.files.map((f) => f.path));
  if (dbs.has("memory.sqlite")) caps.push(CLUSTER_BUILTIN_MEMORY_CAPABILITY);
  if (manifestEnvelopeResource(inv) === APNS_HEALTH_MANIFEST_RESOURCE) caps.push(CLUSTER_APNS_HEALTH_CAPABILITY);
  if (inv.healthMeta?.schemaVersion === 2 && dbs.has(HEALTH_DB)) caps.push(CLUSTER_HEALTH_PROFILE_V2_CAPABILITY);
  const devVer = () => inv.apnsDevicesVersion ?? inv.readApnsDevicesVersion?.() ?? (inv.filesDir === undefined ? undefined : readApnsDevicesVersion(join(inv.filesDir, APNS_DEVS)));
  if (CLUSTER_PUSH_V2_FILES.some((f) => files.has(f)) || (files.has(APNS_DEVS) && devVer() === 2)) caps.push(CLUSTER_PUSH_V2_CAPABILITY);
  if (files.has(CLUSTER_CLOUD_P2P_FILE)) caps.push(CLUSTER_KULO_CLOUD_P2P_CAPABILITY);
  return caps;
}

export function parseHealthClusterMeta(value: unknown): HealthMeta & { sha256: string } {
  const m = value as Partial<HealthMeta> | null;
  const ct = m?.clearTargetEpoch, ca = m?.clearedAt, sv = m?.schemaVersion, sha = m?.sha256;
  if (!m || (sv !== 1 && sv !== 2) || !isNonNegInt(ct) || m.appliedClearEpoch !== ct || !isNonNegInt(ca) || typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) {
    fail("同步快照的健康数据清除状态、版本或摘要无效。");
  }
  return { clearTargetEpoch: ct, appliedClearEpoch: ct, clearedAt: ca, schemaVersion: sv, sha256: sha };
}

const readHealthBackupMeta = (dbPath: string, sha256: string) => withReadOnlySqlite(dbPath, (db) => {
  db.exec("PRAGMA trusted_schema = OFF");
  const row = db.prepare("SELECT clear_epoch AS clearTargetEpoch, applied_clear_epoch AS appliedClearEpoch, cleared_at AS clearedAt, schema_version AS schemaVersion FROM sync_meta WHERE id = 1").get();
  return parseHealthClusterMeta({ ...row, sha256 });
});

function assertSameHealthGen(l: HealthMeta, r: HealthMeta) {
  if (l.clearTargetEpoch !== r.clearTargetEpoch || l.appliedClearEpoch !== r.appliedClearEpoch || l.clearedAt !== r.clearedAt || l.schemaVersion !== r.schemaVersion) {
    fail("健康数据库与同步快照的清除状态或版本不一致。");
  }
}

export function assertHealthClearFloor(prev?: HealthMeta, inc?: HealthMeta) {
  if (!prev || (!prev.clearTargetEpoch && !prev.clearedAt)) return;
  if (!inc || inc.clearTargetEpoch < prev.clearTargetEpoch || inc.clearedAt < prev.clearedAt) fail("同步快照缺失或回退了已应用的健康数据清除记录。");
}

export function readHealthClearFloor(standbyDir: string, hubId: string): (HealthFloor & { hubId: string }) | undefined {
  let s: Record<string, unknown> | undefined;
  try { s = readJsonFile<Record<string, unknown>>(join(standbyDir, FLOOR_FILE), { noFollow: true }); }
  catch { fail("备用健康数据清除底线文件无效。"); }
  if (s === undefined) return;
  if (typeof s?.hubId !== "string") fail(BAD_FLOOR);
  if (s.hubId !== hubId) return;
  const ct = s.clearTargetEpoch, ca = s.clearedAt, uv = s.unverified;
  if (!isNonNegInt(ct) || !isNonNegInt(ca) || (uv !== undefined && uv !== true)) fail(BAD_FLOOR);
  return compact({ hubId, clearTargetEpoch: ct, clearedAt: ca, unverified: uv ? (true as const) : undefined });
}

export function advanceHealthClearFloor(standbyDir: string, hubId: string, ...obsList: (HealthFloor | undefined)[]) {
  const saved = readHealthClearFloor(standbyDir, hubId);
  let fl = saved;
  for (const obs of obsList) {
    if (!obs) continue;
    if (!isNonNegInt(obs.clearTargetEpoch) || !isNonNegInt(obs.clearedAt)) fail("健康数据清除底线无效。");
    fl = compact({
      hubId, clearTargetEpoch: Math.max(fl?.clearTargetEpoch ?? 0, obs.clearTargetEpoch),
      clearedAt: Math.max(fl?.clearedAt ?? 0, obs.clearedAt), unverified: fl?.unverified || obs.unverified ? (true as const) : undefined,
    });
  }
  if (fl && (fl.clearTargetEpoch !== saved?.clearTargetEpoch || fl.clearedAt !== saved?.clearedAt || fl.unverified !== saved?.unverified)) {
    writeJsonFileAtomic(join(standbyDir, FLOOR_FILE), fl);
    if (process.platform !== "win32") { const fd = fs.openSync(standbyDir, "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
  }
  return fl;
}

export function assertRecordedHealthFloor(floor?: HealthFloor, incoming?: HealthMeta) {
  if (floor?.unverified) fail("备用健康数据清除底线尚未验证。");
  if (floor) assertHealthClearFloor({ ...floor, appliedClearEpoch: floor.clearTargetEpoch, schemaVersion: incoming?.schemaVersion ?? 1 }, incoming);
}

export function buildSnapshotExtras(
  snapshotDir: string, sqlite: ReadonlyArray<{ name: ClusterSyncSqliteDbName; sha256: string }>,
  files: SnapInv["files"], getHealthMeta?: () => HealthMeta | undefined,
) {
  const health = sqlite.find((d) => d.name === HEALTH_DB);
  const healthMeta = health ? readHealthBackupMeta(join(snapshotDir, health.name), health.sha256) : undefined;
  const live = getHealthMeta?.();
  if (!healthMeta) assertHealthClearFloor(live, undefined); else if (live) assertSameHealthGen(healthMeta, live);
  const requiredCapabilities = requiredSnapshotCapabilities({ sqlite, files, healthMeta, filesDir: join(snapshotDir, "files") });
  return requiredCapabilities.length ? compact({ requiredCapabilities, requiredDbs: sqlite.map((d) => d.name), healthMeta }) : {};
}

export function validateSnapshotForStaging(
  m: SnapInv & { requiredCapabilities?: readonly string[]; requiredDbs?: readonly string[]; healthMeta?: HealthMeta },
  supported = SUPPORTED_STANDBY_SYNC_CAPABILITIES,
) {
  assertCaps(new Set([...requiredSnapshotCapabilities(m), ...(m.requiredCapabilities ?? [])]), supported);
  const dbs = new Set<string>();
  for (const d of m.sqlite) {
    if (!CLUSTER_SYNC_SQLITE_SET.has(d.name) || dbs.has(d.name)) fail("同步清单包含未知或重复的数据库。");
    dbs.add(d.name);
  }
  for (const n of m.requiredDbs ?? []) if (!dbs.has(n)) fail(`同步快照缺少必需数据库：${n}`);
  const health = m.sqlite.find((d) => d.name === HEALTH_DB);
  if (health && parseHealthClusterMeta(m.healthMeta).sha256 !== health.sha256) fail("健康数据库和同步清单的摘要不匹配。");
  if (!health && m.healthMeta !== undefined) fail("同步快照缺少健康数据库。");
}

export function verifyStagedHealthMeta(stageDir: string, expected?: HealthMeta) {
  const dbPath = join(stageDir, HEALTH_DB);
  if (!expected) { if (lstat(dbPath)) fail("备用健康数据库缺少同步校验信息。"); return; }
  const { sha256 } = sha256File(dbPath);
  if (sha256 !== expected.sha256) fail("备用健康数据库的文件摘要校验失败。");
  assertSameHealthGen(readHealthBackupMeta(dbPath, sha256), expected);
}
