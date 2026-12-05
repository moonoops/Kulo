import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import {
  CLUSTER_APNS_HEALTH_CAPABILITY,
  CLUSTER_BUILTIN_MEMORY_CAPABILITY,
  CLUSTER_CLOUD_P2P_FILE,
  CLUSTER_HEALTH_PROFILE_V2_CAPABILITY,
  CLUSTER_KULO_CLOUD_P2P_CAPABILITY,
  CLUSTER_PUSH_FILES, CLUSTER_PUSH_V2_CAPABILITY, CLUSTER_PUSH_V2_FILES,
  CLUSTER_SYNC_SQLITE_SET,
  SUPPORTED_STANDBY_SYNC_CAPABILITIES,
  readApnsDevicesVersion, shouldSkipTempFile, walkRegularFiles,
  type ClusterSyncSqliteDbName,
} from "./cluster-sync-paths.js";

export { readApnsDevicesVersion };

export interface AppleHealthClusterMeta {
  clearTargetEpoch: number;
  appliedClearEpoch: number;
  clearedAt: number;
  schemaVersion: number;
  sha256?: string;
}

interface SnapshotInventory {
  sqlite: ReadonlyArray<{ name: string; sha256: string }>;
  files: ReadonlyArray<{ path: string }>;
}

interface SnapshotRequirements {
  requiredCapabilities?: readonly string[];
  requiredDbs?: readonly string[];
  healthMeta?: AppleHealthClusterMeta;
}

type ExtraDatabaseName = Exclude<ClusterSyncSqliteDbName, "kulo.sqlite">;

interface BackupSources {
  stateDir: string;
  backupAssistantLedger?: (destPath: string) => Promise<boolean>;
  backupSqliteDb?: (name: ExtraDatabaseName, destPath: string) => Promise<boolean>;
}

export function collectSnapshotIdentityFiles(identityDir: string, stateDir: string, snapshotsDir: string) {
  // A custom identity directory can overlap Hub state. Never copy staging or live WAL
  // files under a second manifest name that bypasses the SQLite backup and capability checks.
  const root = fs.realpathSync(stateDir);
  const excludedPaths = new Set([
    path.join(root, "cache"), fs.realpathSync(snapshotsDir),
    ...["health.sqlite", "health.sqlite-wal", "health.sqlite-shm", "health.sqlite-journal", ...CLUSTER_PUSH_FILES, CLUSTER_CLOUD_P2P_FILE]
      .map(name => path.join(root, name)),
  ]);
  return walkRegularFiles(identityDir, "identity", { skipNames: shouldSkipTempFile, excludedPaths });
}

/** A missing source is the sole case where the replica should remove its previous DB. */
export async function backupSnapshotSqlite(sourcePath: string, destPath: string): Promise<boolean> {
  const stat = fs.lstatSync(sourcePath, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile()) throw new Error("数据库备份源必须为普通文件。");
  const db = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    fs.closeSync(fs.openSync(destPath, "wx", 0o600));
    db.exec("PRAGMA busy_timeout = 5000");
    await sqliteBackup(db, destPath, { rate: 256 });
    return true;
  } finally {
    db.close();
  }
}

export async function backupExtraSqlite(
  sources: BackupSources,
  name: ExtraDatabaseName,
  destPath: string,
): Promise<boolean> {
  if (sources.backupSqliteDb) return sources.backupSqliteDb(name, destPath);
  if (name === "assistant.sqlite" && sources.backupAssistantLedger) return sources.backupAssistantLedger(destPath);
  return backupSnapshotSqlite(path.join(sources.stateDir, name), destPath);
}

export function linkOrCopyFile(src: string, dst: string): void {
  try {
    fs.linkSync(src, dst);
  } catch {
    fs.copyFileSync(src, dst);
  }
}

export function reuseSnapshotTier3Files<T extends { path: string; size: number; sha256: string; mtimeMs: number }>(params: {
  prevFilesDir: string;
  filesSnapDir: string;
  prevFiles: readonly T[];
  syncMetaFile: string;
  resolveFile: (root: string, rel: string) => string;
  writeSyncMeta: () => void;
}): Array<{ path: string; size: number; sha256: string; mtimeMs: number }> {
  const entries: Array<{ path: string; size: number; sha256: string; mtimeMs: number }> = [];
  let wroteMeta = false;
  for (const prevFile of params.prevFiles) {
    const dst = params.resolveFile(params.filesSnapDir, prevFile.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
    if (prevFile.path === params.syncMetaFile) {
      params.writeSyncMeta();
      const info = sha256File(dst);
      entries.push({ path: params.syncMetaFile, size: info.size, sha256: info.sha256, mtimeMs: info.mtimeMs });
      wroteMeta = true;
    } else {
      linkOrCopyFile(params.resolveFile(params.prevFilesDir, prevFile.path), dst);
      entries.push({ ...prevFile });
    }
  }
  if (!wroteMeta) {
    const dst = params.resolveFile(params.filesSnapDir, params.syncMetaFile);
    params.writeSyncMeta();
    const info = sha256File(dst);
    entries.push({ path: params.syncMetaFile, size: info.size, sha256: info.sha256, mtimeMs: info.mtimeMs });
  }
  return entries;
}

const PAGE_HASH_TRUNCATED_BYTES = 16;
const PAGE_HASH_CHUNK_BYTES = 2 * 1024 * 1024;

export async function computeSqlitePageHashesAsync(
  filePath: string,
  pageSize = 4096,
): Promise<{ size: number; sha256: string; pageCount: number; pageHashes: Buffer }> {
  const stat = await fs.promises.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Invalid SQLite snapshot file: ${filePath}`);
  }
  const pageCount = Math.ceil(stat.size / pageSize);
  const pageHashes = Buffer.allocUnsafe(pageCount * PAGE_HASH_TRUNCATED_BYTES);
  const fullHash = createHash("sha256");
  if (stat.size === 0) {
    return { size: 0, sha256: fullHash.digest("hex"), pageCount: 0, pageHashes };
  }
  const pagesPerChunk = Math.max(1, Math.floor(PAGE_HASH_CHUNK_BYTES / pageSize));
  const chunkBuf = Buffer.allocUnsafe(Math.min(stat.size, pagesPerChunk * pageSize));
  const fh = await fs.promises.open(filePath, "r");
  try {
    let offset = 0;
    let page = 0;
    while (offset < stat.size) {
      const target = Math.min(chunkBuf.length, stat.size - offset);
      let filled = 0;
      while (filled < target) {
        const { bytesRead } = await fh.read(chunkBuf, filled, target - filled, offset + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled === 0) break;
      const chunk = chunkBuf.subarray(0, filled);
      fullHash.update(chunk);
      for (let pos = 0; pos < filled; pos += pageSize, page++) {
        const slice = chunk.subarray(pos, Math.min(pos + pageSize, filled));
        createHash("sha256").update(slice).digest().copy(pageHashes, page * PAGE_HASH_TRUNCATED_BYTES, 0, PAGE_HASH_TRUNCATED_BYTES);
      }
      offset += filled;
    }
  } finally {
    await fh.close();
  }
  return { size: stat.size, sha256: fullHash.digest("hex"), pageCount, pageHashes };
}

export function sha256File(filePath: string): { size: number; sha256: string; mtimeMs: number } {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) throw new Error(`Invalid regular file: ${filePath}`);
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { size: stat.size, sha256: hash.digest("hex"), mtimeMs: Math.floor(stat.mtimeMs) };
}

// Wave 0B requires exactly "manifest" before decryption and checks capabilities only after staging.
export const APNS_HEALTH_MANIFEST_RESOURCE = `manifest:${CLUSTER_APNS_HEALTH_CAPABILITY}`;

export function manifestEnvelopeResource(inventory: SnapshotInventory): string {
  const hasHealth = inventory.sqlite.some((db) => db.name === "health.sqlite");
  const hasPush = inventory.files.some((file) => CLUSTER_PUSH_FILES.some((name) => name === file.path));
  return hasHealth || hasPush ? APNS_HEALTH_MANIFEST_RESOURCE : "manifest";
}

export function requiredSnapshotCapabilities(
  inventory: SnapshotInventory & {
    healthMeta?: Pick<AppleHealthClusterMeta, "schemaVersion">;
    apnsDevicesVersion?: number;
    readApnsDevicesVersion?: () => number | undefined;
    filesDir?: string;
  },
): string[] {
  const capabilities: string[] = [];
  if (inventory.sqlite.some((db) => db.name === "memory.sqlite")) capabilities.push(CLUSTER_BUILTIN_MEMORY_CAPABILITY);
  if (manifestEnvelopeResource(inventory) === APNS_HEALTH_MANIFEST_RESOURCE) {
    capabilities.push(CLUSTER_APNS_HEALTH_CAPABILITY);
  }
  if (inventory.healthMeta?.schemaVersion === 2 && inventory.sqlite.some((db) => db.name === "health.sqlite")) {
    capabilities.push(CLUSTER_HEALTH_PROFILE_V2_CAPABILITY);
  }
  const hasPushV2File = inventory.files.some(file => CLUSTER_PUSH_V2_FILES.some(name => name === file.path));
  const devicesVersion = () => inventory.apnsDevicesVersion ?? inventory.readApnsDevicesVersion?.() ??
    (inventory.filesDir === undefined ? undefined : readApnsDevicesVersion(path.join(inventory.filesDir, "apns-devices.json")));
  if (hasPushV2File || (inventory.files.some(file => file.path === "apns-devices.json") && devicesVersion() === 2)) {
    capabilities.push(CLUSTER_PUSH_V2_CAPABILITY);
  }
  if (inventory.files.some(file => file.path === CLUSTER_CLOUD_P2P_FILE)) {
    capabilities.push(CLUSTER_KULO_CLOUD_P2P_CAPABILITY);
  }
  return capabilities;
}

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseHealthClusterMeta(value: unknown): AppleHealthClusterMeta & { sha256: string } {
  const meta = value as Partial<AppleHealthClusterMeta> | null;
  if (!meta || (meta.schemaVersion !== 1 && meta.schemaVersion !== 2) || !isEpoch(meta.clearTargetEpoch) ||
      meta.appliedClearEpoch !== meta.clearTargetEpoch || !isEpoch(meta.clearedAt) ||
      typeof meta.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(meta.sha256)) {
    throw new Error("同步快照的健康数据清除状态、版本或摘要无效。");
  }
  return {
    clearTargetEpoch: meta.clearTargetEpoch,
    appliedClearEpoch: meta.appliedClearEpoch,
    clearedAt: meta.clearedAt,
    schemaVersion: meta.schemaVersion,
    sha256: meta.sha256,
  };
}

function readHealthBackupMeta(dbPath: string, sha256: string): AppleHealthClusterMeta {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema = OFF");
    const row = db.prepare(`SELECT clear_epoch AS clearTargetEpoch, applied_clear_epoch AS appliedClearEpoch,
      cleared_at AS clearedAt, schema_version AS schemaVersion FROM sync_meta WHERE id = 1`).get();
    return parseHealthClusterMeta({ ...row, sha256 });
  } finally {
    db.close();
  }
}

function assertSameHealthGeneration(left: AppleHealthClusterMeta, right: AppleHealthClusterMeta): void {
  if (left.clearTargetEpoch !== right.clearTargetEpoch || left.appliedClearEpoch !== right.appliedClearEpoch ||
      left.clearedAt !== right.clearedAt || left.schemaVersion !== right.schemaVersion) {
    throw new Error("健康数据库与同步快照的清除状态或版本不一致。");
  }
}

/** A pristine Hub may omit health.sqlite. Omitting a known clear would lose the cutoff on promotion. */
export function assertHealthClearFloor(
  previous: AppleHealthClusterMeta | undefined,
  incoming: AppleHealthClusterMeta | undefined,
): void {
  if (!previous || (previous.clearTargetEpoch === 0 && previous.clearedAt === 0)) return;
  if (!incoming || incoming.clearTargetEpoch < previous.clearTargetEpoch || incoming.clearedAt < previous.clearedAt) {
    throw new Error("同步快照缺失或回退了已应用的健康数据清除记录。");
  }
}

export function buildSnapshotExtras(
  snapshotDir: string,
  sqlite: ReadonlyArray<{ name: ClusterSyncSqliteDbName; sha256: string }>,
  files: SnapshotInventory["files"],
  getHealthMeta?: () => AppleHealthClusterMeta | undefined,
): { requiredCapabilities?: string[]; requiredDbs?: ClusterSyncSqliteDbName[]; healthMeta?: AppleHealthClusterMeta } {
  const health = sqlite.find((db) => db.name === "health.sqlite");
  const healthMeta = health ? readHealthBackupMeta(path.join(snapshotDir, health.name), health.sha256) : undefined;
  const liveMeta = getHealthMeta?.();
  // A concurrent clear invalidates the backup. The digest always describes the online backup's bytes.
  if (!healthMeta) assertHealthClearFloor(liveMeta, undefined);
  else if (liveMeta) assertSameHealthGeneration(healthMeta, liveMeta);
  const requiredCapabilities = requiredSnapshotCapabilities({ sqlite, files, healthMeta, filesDir: path.join(snapshotDir, "files") });
  if (!requiredCapabilities.length) return {};
  const requiredDbs = sqlite.map((db) => db.name);
  return { requiredCapabilities, requiredDbs, ...(healthMeta && { healthMeta }) };
}

export function validateSnapshotForStaging(
  manifest: SnapshotInventory & SnapshotRequirements,
  supported = SUPPORTED_STANDBY_SYNC_CAPABILITIES,
): void {
  const { sqlite, files, healthMeta } = manifest;
  const required = new Set([...requiredSnapshotCapabilities({ sqlite, files, healthMeta }), ...(manifest.requiredCapabilities ?? [])]);
  for (const capability of required) {
    if (!supported.has(capability)) throw new Error(`当前备用主机不支持同步能力：${capability}`);
  }
  const databases = new Set<string>();
  for (const db of manifest.sqlite) {
    if (!CLUSTER_SYNC_SQLITE_SET.has(db.name) || databases.has(db.name)) throw new Error("同步清单包含未知或重复的数据库。");
    databases.add(db.name);
  }
  for (const name of manifest.requiredDbs ?? []) {
    if (!databases.has(name)) throw new Error(`同步快照缺少必需数据库：${name}`);
  }
  const health = manifest.sqlite.find((db) => db.name === "health.sqlite");
  if (health && parseHealthClusterMeta(manifest.healthMeta).sha256 !== health.sha256) {
    throw new Error("健康数据库和同步清单的摘要不匹配。");
  }
  if (!health && manifest.healthMeta !== undefined) throw new Error("同步快照缺少健康数据库。");
}

export function verifyStagedHealthMeta(stageDir: string, expected: AppleHealthClusterMeta | undefined): void {
  const dbPath = path.join(stageDir, "health.sqlite");
  if (!expected) {
    if (fs.lstatSync(dbPath, { throwIfNoEntry: false })) throw new Error("备用健康数据库缺少同步校验信息。");
    return;
  }
  const { sha256 } = sha256File(dbPath);
  if (sha256 !== expected.sha256) throw new Error("备用健康数据库的文件摘要校验失败。");
  assertSameHealthGeneration(readHealthBackupMeta(dbPath, sha256), expected);
}
