import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { BuiltinMemoryClusterMeta, ClusterSyncStatus } from "@kulo/protocol";
import { encryptClusterEnvelope, type ClusterEncryptedEnvelope, type ClusterNodeKeyMaterial } from "@kulo/env";
import { ConnectionVaultError, LocalConnectionVault, createStandbyVaultNamespace, type ConnectionSecretFields, type ConnectionVaultKeyStore } from "./connection-vault.js";
import { SerialQueue, writeFileAtomic, writeJsonFileAtomic } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { copyDataKey, registerDataKey } from "./core/protected-sqlite.js";
import type { DeviceState } from "./device-cluster-state.js";
import * as S from "./cluster-sync-extras.js";

export * from "./cluster-sync-extras.js";

export const CLUSTER_SYNC_PAGE_SIZE = 4096;
export const CLUSTER_SYNC_MAX_PAGES_PER_REQUEST = 512;
export const CLUSTER_SYNC_UPLOAD_CHUNK_BYTES = 1024 * 1024;
const PAGE_HASH_BYTES = 16;
const SNAPSHOT_TTL_MS = 120_000;
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;
const LOCKED_VAULT_MSG = "系统密钥库已锁定，凭据待解锁写入。";
const VAULT_FILE = "connection-vault.json";
const ENV_FILE = "vault-envelope.enc";
type DirtyKind = "sqlite" | "assistant" | "memory" | "vault" | "files" | "uploads";
const ALL_DIRTY: readonly DirtyKind[] = ["sqlite", "assistant", "memory", "vault", "files", "uploads"];
type VaultEntries = Array<{ ref: string; fields: ConnectionSecretFields }>;
type UpCache = Map<string, { size: number; mtimeMs: number; sha256: string }>;
type Manifest = S.ClusterSyncManifest;
type RepState = S.StandbyReplicaState;
type ReqCtx = S.ClusterSyncRequestContext;
type Env = ClusterEncryptedEnvelope;
interface RetainedSnap { generation: number; dir: string; manifest: Manifest; vaultEntries: VaultEntries; refCount: number; supersededAt?: number }

function fail(msg: string): never { throw new Error(msg); }
function syncErr(status: number, code: string, msg: string): never { throw new S.ClusterSyncHttpError(status, code, msg); }
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const dbDirty = (db: S.ClusterSyncSqliteDbName): DirtyKind => db === "kulo.sqlite" ? "sqlite" : db === "assistant.sqlite" ? "assistant" : "memory";
const sameHealth = (a?: S.AppleHealthClusterMeta, b?: S.AppleHealthClusterMeta) =>
  a?.sha256 === b?.sha256 && a?.clearTargetEpoch === b?.clearTargetEpoch && a?.clearedAt === b?.clearedAt && a?.schemaVersion === b?.schemaVersion;
const syncQs = (path: string, q: Record<string, string | number>) => `${path}?${new URLSearchParams(Object.entries(q).map(([k, v]): [string, string] => [k, String(v)]))}`;

// Rollback material belongs exclusively to the Hub doing the SSH cutover.
// Other standbys keep the relay binding, but cannot promote an unconfirmed host.
function replicaDevices(src: string) {
  const bytes = fs.readFileSync(src);
  let state: DeviceState;
  try { state = JSON.parse(bytes.toString("utf8")); } catch { fail("设备配置损坏，无法生成备用快照。"); }
  if (!state.devices?.some(d => d.sshStandbyUpgrade)) return bytes;
  for (const d of state.devices) if (d.sshStandbyUpgrade) {
    delete d.sshStandbyUpgrade;
    delete d.syncToken;
    delete d.standbyPriority;
    d.standby = false;
  }
  return JSON.stringify(state);
}

export interface ClusterSyncServiceOptions {
  stateDir: string; getHubId: () => string; getPrimaryNodeId: () => string; getClusterEpoch: () => number;
  hasRemoteStandbys: () => boolean; getEffectiveIdentityDir: () => string;
  backupAssistantLedger?: (destPath: string) => Promise<boolean>;
  backupSqliteDb?: (name: Exclude<S.ClusterSyncSqliteDbName, "kulo.sqlite">, destPath: string) => Promise<boolean>;
  getBuiltinMemoryMeta?: () => BuiltinMemoryClusterMeta | undefined;
  getHealthMeta?: () => S.AppleHealthClusterMeta | undefined;
  readVaultEntries: () => Promise<VaultEntries>; getSenderKeys: () => ClusterNodeKeyMaterial;
  resolveStandbyPublicKey: (nodeId: string) => string | undefined;
  notifySyncAvailable: (generation: number, vaultRevision: number) => void;
  debounceMs?: number; maxDelayMs?: number;
}

export class ClusterSyncService {
  readonly #o: ClusterSyncServiceOptions;
  readonly #root: string;
  readonly #debMs: number;
  readonly #maxMs: number;
  readonly #snaps = new Map<number, RetainedSnap>();
  readonly #upCache: UpCache = new Map();
  readonly #dk = new Set<DirtyKind>();
  readonly #q = new SerialQueue();
  readonly #ce = new Map<number, number>();
  #meta: S.ClusterSyncMeta;
  #dirty = false; #closed = false; #firstDirtyAt: number | null = null;
  #debT: ReturnType<typeof setTimeout> | null = null;
  #maxT: ReturnType<typeof setTimeout> | null = null;
  #evT: ReturnType<typeof setInterval> | null = null;

  constructor(opts: ClusterSyncServiceOptions) {
    this.#o = opts;
    this.#root = join(resolve(opts.stateDir), ".cluster-sync-snapshots");
    this.#debMs = opts.debounceMs ?? 15_000;
    this.#maxMs = opts.maxDelayMs ?? 30_000;
    this.#meta = S.readSyncMeta(opts.stateDir);
    try { S.rmrf(this.#root); } catch {}
  }

  getClearEpochForGeneration(gen: number) { return this.#ce.get(gen) ?? -1; }
  get currentGeneration() { return this.#meta.generation; }
  get currentVaultRevision() { return this.#meta.vaultRevision; }

  start() {
    if (this.#closed) return;
    if (!this.#evT) { this.#evT = setInterval(() => this.#evict(), 30_000); this.#evT.unref?.(); }
    if (this.#o.hasRemoteStandbys() && !this.#snaps.size) void this.triggerBaseline().catch((e) => console.error("[ClusterSync] baseline snapshot failed:", errMsg(e)));
  }

  markDirty(kind: DirtyKind, opts?: { immediate?: boolean }) {
    if (this.#closed) return;
    if (kind === "vault") {
      this.#meta = { ...this.#meta, vaultRevision: this.#meta.vaultRevision + 1 };
      try { S.writeSyncMeta(this.#o.stateDir, this.#meta); } catch {}
    }
    this.#dk.add(kind); this.#dirty = true;
    if (!this.#o.hasRemoteStandbys()) return;
    if (opts?.immediate) { void this.#flush(false).catch((e) => console.error("[ClusterSync] immediate flush failed:", errMsg(e))); return; }
    const now = Date.now();
    this.#firstDirtyAt ??= now;
    if (this.#debT) clearTimeout(this.#debT);
    this.#debT = setTimeout(() => { this.#debT = null; void this.#runScheduled(); }, this.#debMs);
    this.#debT.unref?.();
    if (!this.#maxT) {
      this.#maxT = setTimeout(() => { this.#maxT = null; void this.#runScheduled(); }, Math.max(0, this.#maxMs - (now - this.#firstDirtyAt)));
      this.#maxT.unref?.();
    }
  }

  async triggerBaseline(): Promise<Manifest | null> {
    if (this.#closed || !this.#o.hasRemoteStandbys()) return null;
    const latest = !this.#dirty ? this.#latestSnap() : undefined;
    if (latest) { this.#o.notifySyncAvailable(latest.generation, latest.manifest.vaultRevision); return latest.manifest; }
    return this.flushNow();
  }

  flushNow() { return this.#flush(true); }

  #flush(allDirty: boolean) {
    if (this.#closed) return Promise.reject(new S.ClusterSyncHttpError(503, "sync_service_closed", "同步服务正在关闭。"));
    this.#clearTimers();
    return this.#q.run(() => this.#buildSnapshot(allDirty));
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true; this.#clearTimers();
    if (this.#evT) { clearInterval(this.#evT); this.#evT = null; }
    await this.#q.drain();
    for (const s of this.#snaps.values()) { s.vaultEntries.length = 0; S.rmrf(s.dir); }
    this.#snaps.clear(); S.rmrf(this.#root);
  }

  async serveManifest(nodeId: string, nonce: string): Promise<Env> {
    const pub = this.#pubKey(nodeId);
    let snap = this.#latestSnap();
    if (!snap) { await this.flushNow(); snap = this.#latestSnap(); }
    if (!snap) syncErr(503, "sync_snapshot_unavailable", "同步快照尚未就绪。");
    const { generation, manifest } = snap;
    const key = copyDataKey(this.#o.stateDir);
    if (!!key !== !!manifest.requiredCapabilities?.includes(S.CLUSTER_ENCRYPTED_SQLITE_CAPABILITY)) {
      key?.fill(0);
      syncErr(503, "sync_key_unavailable", "同步快照的数据库密钥不可用。");
    }
    const payload = key ? { ...manifest, dataKeyEnvelope: this.#seal(generation, nodeId, nonce, "sqlite-key", pub, key, true) } : manifest;
    return this.#seal(generation, nodeId, nonce, S.manifestEnvelopeResource(manifest), pub, payload);
  }

  async serveSqlitePages(nodeId: string, nonce: string, body: { generation?: unknown; db?: unknown; pages?: unknown }): Promise<Env> {
    const pub = this.#pubKey(nodeId);
    const gen = typeof body.generation === "number" && Number.isSafeInteger(body.generation) ? body.generation : -1;
    const db = typeof body.db === "string" && S.CLUSTER_SYNC_SQLITE_SET.has(body.db) ? (body.db as S.ClusterSyncSqliteDbName) : null;
    if (!db || !Array.isArray(body.pages) || !body.pages.length || body.pages.length > CLUSTER_SYNC_MAX_PAGES_PER_REQUEST) {
      syncErr(400, "invalid_sqlite_pages_request", "无效的数据库增量页请求。");
    }
    const pages = body.pages.map((r) => (S.isNonNegInt(r) ? r : syncErr(400, "invalid_sqlite_page_index", "无效的数据库页编号。")));
    return this.#withSnap(gen, async (snap) => {
      const e = snap.manifest.sqlite.find((i) => i.name === db);
      if (!e) syncErr(404, "sqlite_db_not_found", "指定数据库不存在于当前快照中。");
      const chunks: Array<{ page: number; dataBase64: string }> = [], fd = fs.openSync(join(snap.dir, db), "r");
      try {
        const buf = Buffer.allocUnsafe(e.pageSize);
        for (const page of pages) {
          if (page >= e.pageCount) syncErr(400, "sqlite_page_out_of_range", "请求的数据库页超出范围。");
          const off = page * e.pageSize, n = fs.readSync(fd, buf, 0, Math.min(e.pageSize, e.size - off), off);
          chunks.push({ page, dataBase64: buf.subarray(0, n).toString("base64") });
        }
      } finally { fs.closeSync(fd); }
      return this.#seal(snap.generation, nodeId, nonce, `sqlite-pages:${db}`, pub, {
        generation: snap.generation, db, pageSize: e.pageSize, totalSize: e.size, chunks,
      } satisfies S.ClusterSyncSqlitePagesResponse);
    });
  }

  async serveFile(nodeId: string, nonce: string, q: { generation: number; relPath: string; offset?: number; length?: number }): Promise<Env> {
    const pub = this.#pubKey(nodeId);
    if (!S.isSafeSyncRelativePath(q.relPath)) syncErr(400, "invalid_sync_path", "同步文件路径无效。");
    return this.#withSnap(q.generation, async (snap) => {
      const isUp = q.relPath.startsWith("uploads/");
      const entry = (isUp ? snap.manifest.uploads : snap.manifest.files).find((f) => f.path === q.relPath);
      if (!entry) syncErr(404, "sync_file_not_found", "同步文件不存在于当前快照中。");
      const abs = S.safeResolveUnder(isUp ? this.#o.stateDir : join(snap.dir, "files"), q.relPath), st = S.lstat(abs);
      if (!st) syncErr(404, "sync_file_not_found", "同步文件已不存在。");
      if (!st.isFile() || st.isSymbolicLink()) syncErr(403, "invalid_sync_file", "不允许同步符号链接或非普通文件。");
      if (q.relPath === "devices.json" && S.readNoFollow<DeviceState>(abs)?.devices?.some(d => d.id === nodeId && d.kind === "ssh")) {
        syncErr(410, "generation_expired", "该同步快照生成于 SSH 交接前，请重新获取清单。");
      }
      const off = q.offset ?? 0;
      if (!S.isNonNegInt(off) || off > st.size) syncErr(416, "invalid_range", "文件偏移超出范围。");
      const len = Math.max(0, Math.min(q.length ?? st.size - off, CLUSTER_SYNC_UPLOAD_CHUNK_BYTES, st.size - off));
      const data = Buffer.allocUnsafe(len);
      if (len > 0) {
        const fd = fs.openSync(abs, "r");
        try { if (fs.readSync(fd, data, 0, len, off) < len) syncErr(409, "file_changed_during_read", "同步文件读取期间发生变更。"); }
        finally { fs.closeSync(fd); }
      }
      return this.#seal(snap.generation, nodeId, nonce, `file:${q.relPath}:${off}`, pub, {
        generation: snap.generation, path: q.relPath, offset: off, totalSize: st.size, sha256: entry.sha256, dataBase64: data.toString("base64"),
      } satisfies S.ClusterSyncFileChunkResponse);
    });
  }

  async serveVault(nodeId: string, nonce: string, gen: number): Promise<Env> {
    const pub = this.#pubKey(nodeId);
    return this.#withSnap(gen, async (snap) => this.#seal(snap.generation, nodeId, nonce, "vault", pub, {
      version: 1, generation: snap.generation, vaultRevision: snap.manifest.vaultRevision, entries: snap.vaultEntries,
    } satisfies S.ClusterSyncVaultPayload, true));
  }

  #pubKey(id: string) { return this.#o.resolveStandbyPublicKey(id) ?? syncErr(409, "standby_key_missing", "备用主机尚未上报加密公钥，请稍后重试。"); }

  #seal(generation: number, targetNodeId: string, requestNonce: string, resourceId: string, recipientX25519PublicKey: string, payload: unknown, zero = false) {
    const plaintext = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), "utf8");
    try {
      return encryptClusterEnvelope({
        plaintext, hubId: this.#o.getHubId(), epoch: this.#o.getClusterEpoch(), generation,
        senderNodeId: this.#o.getPrimaryNodeId(), targetNodeId, requestNonce, resourceId,
        recipientX25519PublicKey, senderEd25519PrivateDerB64: this.#o.getSenderKeys().ed25519PrivateDerB64,
      });
    } finally { if (zero) plaintext.fill(0); }
  }

  #clearTimers() {
    if (this.#debT) { clearTimeout(this.#debT); this.#debT = null; }
    if (this.#maxT) { clearTimeout(this.#maxT); this.#maxT = null; }
    this.#firstDirtyAt = null;
  }

  async #runScheduled() {
    if (this.#closed || !this.#dirty || !this.#o.hasRemoteStandbys()) return;
    this.#clearTimers();
    await this.#q.run(async () => {
      if (!this.#closed && this.#dirty && this.#o.hasRemoteStandbys()) await this.#buildSnapshot(false);
    }).catch((e) => console.error("[ClusterSync] snapshot build failed:", errMsg(e)));
  }

  async #buildSnapshot(allDirty = true): Promise<Manifest> {
    if (this.#closed) syncErr(503, "sync_service_closed", "同步服务正在关闭。");
    const o = this.#o, prev = this.#latestSnap(), consumed = new Set(this.#dk);
    this.#dk.clear(); this.#dirty = false;
    if (!allDirty && prev && !consumed.size) return prev.manifest;
    const dirty = allDirty || !prev ? null : consumed;
    const gen = this.#meta.generation + 1, nextMeta: S.ClusterSyncMeta = { version: 1, generation: gen, vaultRevision: this.#meta.vaultRevision };
    const snapDir = join(this.#root, `gen-${gen}-${randomBytes(4).toString("hex")}`), filesDir = join(snapDir, "files");
    S.mkdir700(filesDir);
    const key = copyDataKey(o.stateDir);
    const release = key && registerDataKey(snapDir, key);
    key?.fill(0);
    try {
      const vaultEntries = !dirty || dirty.has("vault") ? await o.readVaultEntries() : [...prev!.vaultEntries];
      const sqlite: S.ClusterSyncSqliteEntry[] = [];
      for (const db of S.CLUSTER_SYNC_SQLITE_DBS) {
        const dst = join(snapDir, db);
        if (dirty && !dirty.has(dbDirty(db))) {
          const p = prev!.manifest.sqlite.find((i) => i.name === db);
          if (p) {
            const source = join(prev!.dir, db);
            if (release && db === "health.sqlite") fs.copyFileSync(source, dst, fs.constants.COPYFILE_FICLONE);
            else S.linkOrCopyFile(source, dst);
            sqlite.push({ ...p });
          }
          continue;
        }
        const ok = db === "kulo.sqlite" ? await S.backupSnapshotSqlite(join(o.stateDir, db), dst) : await S.backupExtraSqlite(o, db, dst);
        if (!ok) continue;
        const h = await S.computeSqlitePageHashesAsync(dst, CLUSTER_SYNC_PAGE_SIZE);
        sqlite.push({ name: db, size: h.size, sha256: h.sha256, pageSize: CLUSTER_SYNC_PAGE_SIZE, pageCount: h.pageCount, pageHashesGzipBase64: gzipSync(h.pageHashes).toString("base64") });
      }
      const files = dirty && !dirty.has("files") && !dirty.has("vault")
        ? S.reuseSnapshotTier3Files({ prevFilesDir: join(prev!.dir, "files"), filesSnapDir: filesDir, prevFiles: prev!.manifest.files, syncMetaFile: S.SYNC_META_FILE, resolveFile: S.safeResolveUnder, writeSyncMeta: () => S.writeSyncMeta(filesDir, nextMeta) })
        : this.#collectTier3(filesDir, nextMeta);
      const uploads = dirty && !dirty.has("uploads") ? prev!.manifest.uploads.map((u) => ({ ...u })) : this.#collectUploads();
      const manifest: Manifest = compact({
        version: 1 as const, hubId: o.getHubId(), primaryNodeId: o.getPrimaryNodeId(),
        clusterEpoch: o.getClusterEpoch(), generation: gen, createdAt: Date.now(),
        vaultRevision: nextMeta.vaultRevision, vaultCount: vaultEntries.length, sqlite, files, uploads,
        ...S.buildSnapshotExtras(snapDir, sqlite, files, o.getHealthMeta),
        builtinMemoryMeta: o.getBuiltinMemoryMeta?.(),
      });
      S.writeSyncMeta(o.stateDir, (this.#meta = { ...this.#meta, generation: gen }));
      const now = Date.now();
      for (const s of this.#snaps.values()) s.supersededAt ??= now;
      this.#snaps.set(gen, { generation: gen, dir: snapDir, manifest, vaultEntries, refCount: 0 });
      this.#ce.set(gen, manifest.builtinMemoryMeta?.appliedClearEpoch ?? 0);
      if (this.#ce.size > 32) this.#ce.delete(this.#ce.keys().next().value!);
      this.#evict();
      o.notifySyncAvailable(gen, nextMeta.vaultRevision);
      return manifest;
    } catch (e) {
      this.#dirty = true;
      for (const k of allDirty || !prev ? ALL_DIRTY : consumed) this.#dk.add(k);
      S.rmrf(snapDir); throw e;
    } finally { release?.(); }
  }

  #collectTier3(filesDir: string, nextMeta: S.ClusterSyncMeta): S.ClusterSyncFileEntry[] {
    const out: S.ClusterSyncFileEntry[] = [], sd = this.#o.stateDir;
    const copy = (rel: string, src: string, mode?: number) => {
      const dst = S.safeResolveUnder(filesDir, rel);
      S.mkdir700(dirname(dst));
      if (rel === "devices.json") writeFileAtomic(dst, replicaDevices(src), { mode: 0o600 });
      else fs.copyFileSync(src, dst);
      if (mode !== undefined) fs.chmodSync(dst, mode);
      out.push({ path: rel, ...S.sha256File(dst) });
    };
    for (const n of S.TIER3_FIXED_FILES) {
      if (n === S.SYNC_META_FILE) { S.writeSyncMeta(filesDir, nextMeta); out.push({ path: n, ...S.sha256File(S.safeResolveUnder(filesDir, n)) }); continue; }
      const src = join(sd, n);
      if (S.lstat(src)?.isFile()) copy(n, src);
    }
    for (const i of S.collectSnapshotIdentityFiles(this.#o.getEffectiveIdentityDir(), sd, this.#root)) copy(i.relPath, i.absPath);
    for (const i of S.walkRegularFiles(join(sd, "skills"), "skills", { skipNames: S.shouldSkipTempFile })) copy(i.relPath, i.absPath);
    for (const i of S.collectTrustedSshKnownHostsFiles(sd, S.collectTrustedSshConnectionIds(S.safeResolveUnder(filesDir, "connections.json")))) copy(i.relPath, i.absPath, 0o600);
    return out;
  }

  #collectUploads(): S.ClusterSyncFileEntry[] {
    const active = new Set<string>(), out: S.ClusterSyncFileEntry[] = [];
    for (const i of S.walkRegularFiles(join(this.#o.stateDir, "uploads"), "uploads", { skipNames: S.shouldSkipUploadEntry })) {
      active.add(i.relPath);
      out.push({ path: i.relPath, size: i.size, sha256: S.cachedSha256(this.#upCache, i.relPath, i.absPath, i.size, i.mtimeMs).sha256, mtimeMs: i.mtimeMs });
    }
    for (const k of this.#upCache.keys()) if (!active.has(k)) this.#upCache.delete(k);
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  }

  #latestSnap() {
    let best: RetainedSnap | undefined;
    for (const s of this.#snaps.values()) if (!best || s.generation > best.generation) best = s;
    return best;
  }

  async #withSnap<T>(gen: number, fn: (snap: RetainedSnap) => Promise<T>): Promise<T> {
    const snap = this.#snaps.get(gen);
    if (!snap) syncErr(410, "generation_expired", "请求的同步快照已过期，请重新获取清单。");
    snap.refCount++;
    try { return await fn(snap); } finally { snap.refCount = Math.max(0, snap.refCount - 1); this.#evict(); }
  }

  #evict() {
    const now = Date.now();
    [...this.#snaps.values()].sort((a, b) => b.generation - a.generation).forEach((s, i) => {
      if (!s.refCount && (i >= 2 || (i >= 1 && s.supersededAt !== undefined && now - s.supersededAt > SNAPSHOT_TTL_MS))) {
        this.#snaps.delete(s.generation); s.vaultEntries.length = 0; S.rmrf(s.dir);
      }
    });
  }
}

export interface StandbyReplicatorConfig extends S.ClusterSyncTransportConfig {
  dataDir: string; hubStateDir: string; standbyDir: string;
  getPrimaryNodeId: () => string; getPrimaryIdentityPublicKey: () => string | undefined;
  getNodeKeys: () => Promise<ClusterNodeKeyMaterial>; keyStore?: ConnectionVaultKeyStore;
  onStatusChange?: (status: ClusterSyncStatus) => void; onRevoked?: () => void; pollIntervalMs?: number;
}

export class StandbyReplicator {
  readonly #c: StandbyReplicatorConfig;
  readonly #rep: string;
  readonly #stg: string;
  readonly #ac = new AbortController();
  readonly #upCache: UpCache = new Map();
  #running = false; #stopped = false; #pending = false; #handoverWaiting = 0;
  #pt: ReturnType<typeof setInterval> | null = null;
  #sf: Promise<RepState | null> | null = null;
  #uf: Promise<void> | null = null;
  #st: ClusterSyncStatus = { state: "pending", syncedGeneration: 0 };
  #upKey: string | null = null;

  constructor(cfg: StandbyReplicatorConfig) {
    this.#c = cfg;
    this.#rep = join(resolve(cfg.standbyDir), "replica");
    this.#stg = join(resolve(cfg.standbyDir), "staging");
    const ex = S.readReplicaState(this.#rep);
    if (ex) this.#st = this.#statusFrom(ex);
  }

  get replicaDir() { return this.#rep; }
  get status(): ClusterSyncStatus { return { ...this.#st }; }

  #statusFrom(s: RepState, latestGeneration?: number, pendingUploadFiles?: number): ClusterSyncStatus {
    return compact({
      state: (s.pendingVaultEnvelope ? "error" : "synced") as ClusterSyncStatus["state"],
      syncedGeneration: s.generation, latestGeneration, syncedAt: s.syncedAt, pendingUploadFiles,
      vaultPending: s.pendingVaultEnvelope ? true : undefined, error: s.pendingVaultEnvelope ? LOCKED_VAULT_MSG : undefined,
    });
  }

  #writeState(s: RepState) { writeJsonFileAtomic(join(this.#rep, "replica-state.json"), s, { mode: 0o600, pretty: true }); }
  #setStatus(s: ClusterSyncStatus) { this.#st = { ...s }; try { this.#c.onStatusChange?.({ ...s }); } catch {} }

  start() {
    if (this.#running || this.#stopped) return;
    this.#running = true;
    if (fs.existsSync(this.#stg)) {
      const now = Date.now();
      try {
        for (const e of fs.readdirSync(this.#stg)) {
          const full = join(this.#stg, e), st = S.lstat(full);
          if (!st || now - st.mtimeMs > STALE_STAGING_MS || e.startsWith("gen-")) S.rmrf(full);
        }
      } catch {}
    }
    this.#pt = setInterval(() => { void this.triggerSync(); }, this.#c.pollIntervalMs ?? 60_000);
    this.#pt.unref?.();
    void this.triggerSync();
  }

  stop() { return this.#stop(true); }

  async #stop(awaitSync: boolean) {
    this.#stopped = true; this.#running = false; this.#ac.abort();
    if (this.#pt) { clearInterval(this.#pt); this.#pt = null; }
    if (awaitSync) await this.#sf?.catch(() => undefined);
    await this.#uf?.catch(() => undefined);
  }

  triggerSync(): Promise<RepState | null> {
    if (this.#stopped) return Promise.resolve(null);
    if (this.#sf) { this.#pending = true; return this.#sf; }
    const run = this.#performSync({ flushUploads: false }).finally(() => {
      if (this.#sf === run) this.#sf = null;
      if (this.#pending && !this.#stopped && this.#handoverWaiting === 0) {
        this.#pending = false;
        void this.triggerSync();
      }
    });
    return (this.#sf = run);
  }

  async syncForHandover(minGen: number): Promise<RepState> {
    if (this.#stopped) fail("备用主机同步器已停止。");
    this.#handoverWaiting += 1;
    let s: RepState | null;
    try {
      while (this.#sf) await this.#sf.catch(() => undefined);
      if (this.#stopped) fail("备用主机同步器已停止。");
      this.#pending = false;
      const run = this.#performSync({ flushUploads: true, minGen });
      this.#sf = run;
      try {
        s = await run;
      } finally {
        if (this.#sf === run) this.#sf = null;
      }
    } finally {
      this.#handoverWaiting -= 1;
      if (this.#pending && !this.#stopped && !this.#sf && this.#handoverWaiting === 0) {
        this.#pending = false;
        void this.triggerSync();
      }
    }
    if (!s) fail("切回前同步未能完成，请重试。");
    if (s.generation < minGen) fail(`同步代次落后（本地 ${s.generation} < 目标 ${minGen}）。`);
    if (s.pendingVaultEnvelope) fail(LOCKED_VAULT_MSG);
    if (!s.uploadsComplete) fail("附件同步未完成，无法无损切回。");
    return s;
  }

  async wipeStandby(awaitSync = true) {
    await this.#stop(awaitSync);
    this.#upCache.clear(); this.#upKey = null;
    S.rmrf(resolve(this.#c.standbyDir));
    this.#setStatus({ state: "pending", syncedGeneration: 0 });
  }

  async #performSync(o: { flushUploads: boolean; minGen?: number }): Promise<RepState | null> {
    const prev = S.readReplicaState(this.#rep), prevGen = prev?.generation ?? 0;
    this.#setStatus(compact({ state: "syncing" as const, syncedGeneration: prevGen, syncedAt: prev?.syncedAt, pendingUploadFiles: this.#st.pendingUploadFiles }));
    try {
      const keys = await this.#c.getNodeKeys(), senderIdentityPub = this.#c.getPrimaryIdentityPublicKey();
      if (!senderIdentityPub) fail("缺少主机身份公钥，无法验证同步通道。");
      const ctx: ReqCtx = { config: this.#c, stopSignal: this.#ac.signal, keys, senderIdentityPub };
      for (let attempt = 1; attempt <= 2; attempt++) {
        const m = await S.fetchEncryptedJson<Manifest>(ctx, "GET", "/api/cluster/sync/manifest", undefined, "manifest");
        S.validateSnapshotForStaging(m);
        if (m.hubId !== this.#c.hubId) fail("同步清单集群标识不匹配。");
        if (prev?.hubId === m.hubId && prev.dataKeyEnvelope && !m.dataKeyEnvelope) fail("拒绝使用未加密的数据库覆盖加密副本。");
        S.assertRecordedHealthFloor(S.advanceHealthClearFloor(this.#c.standbyDir, m.hubId, prev?.hubId === m.hubId ? prev.healthMeta : undefined), m.healthMeta);
        if (m.clusterEpoch < this.#c.getClusterEpoch()) fail("拒绝低代次主机的过期同步清单。");
        if (prev?.hubId === m.hubId && (m.clusterEpoch < prev.epoch || (m.clusterEpoch === prev.epoch && m.generation < prev.generation))) fail("拒绝回退到旧代次的同步快照。");
        const synced = prev?.hubId === m.hubId && prev.epoch === m.clusterEpoch && prev.generation === m.generation &&
          sameHealth(prev.healthMeta, m.healthMeta) && !!prev.dataKeyEnvelope === !!m.dataKeyEnvelope &&
          !prev.pendingVaultEnvelope && (o.minGen === undefined || prev.generation >= o.minGen);
        let next: RepState;
        if (synced) next = { ...prev };
        else {
          try { next = await this.#stageAndCommit(m, prev, ctx); }
          catch (e) { if (e instanceof S.ClusterSyncHttpError && e.status === 410 && attempt < 2) continue; throw e; }
        }
        if (o.flushUploads) await this.#syncUploads(m, ctx);
        const rem = this.#missingUploads(m);
        this.#writeState((next = { ...next, uploadsComplete: rem === 0 }));
        this.#setStatus(this.#statusFrom(next, m.generation, rem));
        if (!o.flushUploads && rem > 0 && !this.#uf && !this.#stopped) {
          this.#uf = this.#syncUploads(m, ctx).then(() => {
            const left = this.#missingUploads(m), latest = S.readReplicaState(this.#rep);
            if (latest?.generation === m.generation) this.#writeState({ ...latest, uploadsComplete: left === 0 });
            this.#setStatus({ ...this.#st, pendingUploadFiles: left });
          }).catch(() => undefined).finally(() => { this.#uf = null; });
        }
        return next;
      }
      return null;
    } catch (e) {
      if (e instanceof S.ClusterSyncHttpError && e.status === 403 && e.code === "standby_revoked") {
        await this.wipeStandby(false); this.#c.onRevoked?.(); return null;
      }
      this.#setStatus(compact({ state: "error" as const, syncedGeneration: prevGen, syncedAt: prev?.syncedAt, error: errMsg(e) }));
      return null;
    }
  }

  async #stageAndCommit(m: Manifest, prev: RepState | null, ctx: ReqCtx): Promise<RepState> {
    const rep = this.#rep, c = this.#c, stage = join(this.#stg, `gen-${m.generation}-${randomBytes(4).toString("hex")}`);
    const release = S.registerReplicaKey(stage, m, c.nodeId, ctx.keys, ctx.senderIdentityPub);
    try {
      S.mkdir700(stage);
      for (const db of m.sqlite) await this.#syncDb(m.generation, db, join(rep, db.name), join(stage, db.name), ctx);
      for (const f of m.files) {
        if (!S.isSafeSyncRelativePath(f.path)) fail(`同步清单包含非法路径：${f.path}`);
        const dst = S.safeResolveUnder(stage, f.path), cur = S.safeResolveUnder(rep, f.path);
        S.mkdir700(dirname(dst));
        if (fs.existsSync(cur)) {
          try { const ex = S.sha256File(cur); if (ex.size === f.size && ex.sha256 === f.sha256) { fs.copyFileSync(cur, dst); continue; } } catch {}
        }
        const resp = await S.fetchEncryptedJson<S.ClusterSyncFileChunkResponse>(ctx, "GET", syncQs("/api/cluster/sync/file", { generation: m.generation, path: f.path }), undefined, `file:${f.path}:0`);
        const content = Buffer.from(resp.dataBase64, "base64");
        if (content.length !== f.size) fail(`文件 ${f.path} 长度校验失败。`);
        if (createHash("sha256").update(content).digest("hex") !== f.sha256) fail(`文件 ${f.path} 摘要校验失败。`);
        writeFileAtomic(dst, content, { mode: 0o600 });
      }
      const needVault = !prev || prev.vaultRevision !== m.vaultRevision || prev.pendingVaultEnvelope || (!fs.existsSync(join(rep, VAULT_FILE)) && m.vaultCount > 0);
      let pendingVaultEnvelope = false, vAct: "copy" | "vault" | "env" = "copy";
      if (needVault) {
        const { envelope, plaintext } = await S.fetchAndDecryptEnvelope(ctx, "GET", syncQs("/api/cluster/sync/vault", { generation: m.generation }), undefined, "vault");
        let p: S.ClusterSyncVaultPayload;
        try { p = JSON.parse(plaintext.toString("utf8")) as S.ClusterSyncVaultPayload; } finally { plaintext.fill(0); }
        if (p.version !== 1 || p.generation !== m.generation || !Array.isArray(p.entries)) fail("凭据同步数据格式无效。");
        const vault = new LocalConnectionVault({ stateDir: stage, helperStateDir: c.hubStateDir, namespaceOverride: createStandbyVaultNamespace(c.dataDir), keyStore: c.keyStore });
        try { await vault.replaceAllEntries(p.entries); vAct = "vault"; }
        catch (e) {
          if (e instanceof ConnectionVaultError && (e.code === "connection_vault_locked" || e.code === "connection_vault_unavailable")) {
            writeFileAtomic(join(stage, ENV_FILE), JSON.stringify(envelope), { mode: 0o600 });
            pendingVaultEnvelope = true; vAct = "env";
          } else throw e;
        }
      }
      S.verifyStagedManifestBuiltinMemory(stage, m);
      S.verifyStagedHealthMeta(stage, m.healthMeta);
      S.assertRecordedHealthFloor(S.readHealthClearFloor(c.standbyDir, m.hubId), m.healthMeta);
      S.advanceHealthClearFloor(c.standbyDir, m.hubId, m.healthMeta);
      S.mkdir700(rep);
      const dbs = new Set(m.sqlite.map((s) => s.name)), tier3 = new Set(m.files.map((f) => f.path));
      for (const db of S.CLUSTER_SYNC_SQLITE_DBS) {
        const dst = join(rep, db);
        if (dbs.has(db)) fs.renameSync(join(stage, db), dst); else S.rmf(dst);
      }
      for (const f of m.files) {
        const dst = S.safeResolveUnder(rep, f.path);
        S.mkdir700(dirname(dst)); fs.renameSync(S.safeResolveUnder(stage, f.path), dst);
        if (S.isTrustedSshKnownHostsPath(f.path)) fs.chmodSync(dst, 0o600);
      }
      for (const fixed of S.TIER3_FIXED_FILES) if (!tier3.has(fixed)) S.rmf(join(rep, fixed));
      for (const sub of ["identity", "skills", "connection-runtime"] as const) {
        for (const ex of S.walkRegularFiles(join(rep, sub), sub)) if (!tier3.has(ex.relPath)) S.rmf(ex.absPath);
      }
      S.enforceConnectionRuntimePermissions(rep);
      const repVault = join(rep, VAULT_FILE), repEnv = join(rep, ENV_FILE);
      if (vAct === "vault") {
        const staged = join(stage, VAULT_FILE);
        if (fs.existsSync(staged)) fs.renameSync(staged, repVault); else S.rmf(repVault);
        S.rmf(repEnv);
      } else if (vAct === "env") fs.renameSync(join(stage, ENV_FILE), repEnv);
      const next: RepState = compact({
        version: 1 as const, hubId: m.hubId, primaryNodeId: m.primaryNodeId, epoch: m.clusterEpoch,
        generation: m.generation, vaultRevision: m.vaultRevision, syncedAt: Date.now(),
        pendingVaultEnvelope, uploadsComplete: this.#missingUploads(m) === 0,
        builtinMemoryMeta: m.builtinMemoryMeta, healthMeta: m.healthMeta, dataKeyEnvelope: m.dataKeyEnvelope,
      });
      this.#writeState(next);
      return next;
    } finally { release?.(); S.rmrf(stage); }
  }

  async #syncDb(generation: number, entry: S.ClusterSyncSqliteEntry, existingPath: string, stagedPath: string, ctx: ReqCtx) {
    const { name, size, sha256, pageSize, pageCount } = entry;
    const remote = gunzipSync(Buffer.from(entry.pageHashesGzipBase64, "base64"));
    if (remote.length !== pageCount * PAGE_HASH_BYTES) fail(`数据库 ${name} 页哈希长度异常。`);
    let localHashes: Buffer | null = null, localCount = 0;
    if (fs.existsSync(existingPath)) {
      try {
        const loc = await S.computeSqlitePageHashesAsync(existingPath, pageSize);
        fs.copyFileSync(existingPath, stagedPath);
        if (loc.size === size && loc.sha256 === sha256) { S.verifySqliteQuickCheck(stagedPath); return; }
        localHashes = loc.pageHashes; localCount = loc.pageCount;
      } catch { S.rmf(stagedPath); }
    }
    const diff: number[] = [];
    for (let p = 0; p < pageCount; p++) {
      const s = p * PAGE_HASH_BYTES;
      if (!localHashes || p >= localCount || !remote.subarray(s, s + PAGE_HASH_BYTES).equals(localHashes.subarray(s, s + PAGE_HASH_BYTES))) diff.push(p);
    }
    const apply = async (pages: number[]) => {
      if (!fs.existsSync(stagedPath)) fs.closeSync(fs.openSync(stagedPath, "w", 0o600));
      const fd = fs.openSync(stagedPath, "r+");
      try {
        for (let i = 0; i < pages.length; i += CLUSTER_SYNC_MAX_PAGES_PER_REQUEST) {
          const resp = await S.fetchEncryptedJson<S.ClusterSyncSqlitePagesResponse>(ctx, "POST", "/api/cluster/sync/sqlite-pages", { generation, db: name, pages: pages.slice(i, i + CLUSTER_SYNC_MAX_PAGES_PER_REQUEST) }, `sqlite-pages:${name}`);
          for (const ch of resp.chunks) { const b = Buffer.from(ch.dataBase64, "base64"); fs.writeSync(fd, b, 0, b.length, ch.page * pageSize); }
        }
        fs.ftruncateSync(fd, size); fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    };
    await apply(diff);
    let actual = S.sha256File(stagedPath);
    if (actual.size !== size || actual.sha256 !== sha256) {
      S.rmf(stagedPath);
      await apply(Array.from({ length: pageCount }, (_, i) => i));
      actual = S.sha256File(stagedPath);
      if (actual.size !== size || actual.sha256 !== sha256) fail(`数据库 ${name} 全量校验失败。`);
    }
    S.verifySqliteQuickCheck(stagedPath);
  }

  #missingUploads(m: Manifest) {
    let n = 0;
    for (const i of m.uploads) { const st = S.lstat(S.safeResolveUnder(this.#rep, i.path)); if (!st?.isFile() || st.size !== i.size) n++; }
    return n;
  }

  async #syncUploads(m: Manifest, ctx: ReqCtx) {
    const key = m.uploads.map((u) => `${u.path}:${u.size}:${u.sha256}`).join("\n");
    if (this.#upKey === key && !this.#missingUploads(m)) return;
    const present = new Set(m.uploads.map((u) => u.path));
    for (const ex of S.walkRegularFiles(join(this.#rep, "uploads"), "uploads", { skipNames: S.shouldSkipUploadEntry })) {
      if (!present.has(ex.relPath)) { S.rmf(ex.absPath); this.#upCache.delete(ex.relPath); }
    }
    for (const k of this.#upCache.keys()) if (!present.has(k)) this.#upCache.delete(k);
    const queue = [...m.uploads];
    const worker = async () => {
      while (queue.length && !this.#stopped) {
        const item = queue.shift()!;
        if (!S.isSafeSyncRelativePath(item.path)) continue;
        const dst = S.safeResolveUnder(this.#rep, item.path), st = S.lstat(dst);
        if (st?.isFile()) {
          try {
            const info = S.cachedSha256(this.#upCache, item.path, dst, st.size, Math.floor(st.mtimeMs));
            if (info.size === item.size && info.sha256 === item.sha256) continue;
          } catch {}
        }
        S.mkdir700(dirname(dst));
        const part = `${dst}.part`, pst = S.lstat(part);
        let offset = pst?.isFile() && !pst.isSymbolicLink() && pst.size <= item.size ? pst.size : (pst && S.rmf(part), 0);
        while (offset < item.size || (item.size === 0 && offset === 0)) {
          if (this.#stopped) return;
          const url = syncQs("/api/cluster/sync/file", { generation: m.generation, path: item.path, offset, length: Math.min(CLUSTER_SYNC_UPLOAD_CHUNK_BYTES, item.size - offset) });
          const buf = Buffer.from((await S.fetchEncryptedJson<S.ClusterSyncFileChunkResponse>(ctx, "GET", url, undefined, `file:${item.path}:${offset}`)).dataBase64, "base64");
          const fd = fs.openSync(part, offset === 0 ? "w" : "a", 0o600);
          try { if (buf.length) fs.writeSync(fd, buf, 0, buf.length); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          offset += buf.length;
          if (item.size === 0) break;
          if (!buf.length) fail(`附件 ${item.path} 下载中断。`);
        }
        const verified = S.sha256File(part);
        if (verified.size !== item.size || verified.sha256 !== item.sha256) { S.rmf(part); fail(`附件 ${item.path} 校验失败。`); }
        fs.renameSync(part, dst); this.#upCache.set(item.path, verified);
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, Math.max(1, queue.length)) }, worker));
    if (!this.#stopped) this.#upKey = key;
  }
}
