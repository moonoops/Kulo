import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { backup, DatabaseSync } from "node:sqlite";
import {
  CONNECTOR_MAX_BATCH_BYTES, CONNECTOR_MAX_BATCH_EVENTS, CONNECTOR_MAX_TEXT_CHARS,
  isSensitiveNotificationPayload, type ConnectorBatchAck, type ConnectorEventBatch,
  type ConnectorPermissionState, type ConnectorSourceConfig, type ConnectorSourceStatus, type RawConnectorEvent,
} from "@kulo/protocol";
import { ensurePrivateDir, readPrivateJson, trySync, writePrivateJsonAtomic } from "../platform-fs.js";
import { extractNotificationPlist } from "./bplist.js";

interface StoredCursor { sourceEpoch: string; lastRecId: number; updatedAt: number }
interface CursorFile { version: 1; cursors: Record<string, StoredCursor> }
interface NotificationRow { recId: number; appIdentifier: string; deliveredDate: number | null; data: Uint8Array }
export interface MacOsNotificationSensorOptions {
  envId: string; envName: string; privateDir: string; platform?: NodeJS.Platform;
  databasePath?: string; pollIntervalMs?: number;
  onStatus: (status: ConnectorSourceStatus) => void; onBatch: (batch: ConnectorEventBatch) => void;
}

const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const KNOWN_APP_LABELS: Readonly<Record<string, string>> = {
  "com.tencent.xinWeChat": "微信", "com.tencent.qq": "QQ", "com.tencent.WeWorkMac": "企业微信",
  "com.alibaba.DingTalkMac": "钉钉", "com.electron.lark": "飞书", "com.bytedance.feishu": "飞书",
  "com.readdle.SparkDesktop": "Spark", "com.readdle.SparkDesktop.appstore": "Spark",
  "com.apple.mail": "邮件", "com.apple.MobileSMS": "信息", "com.apple.iCal": "日历",
  "com.apple.reminders": "提醒事项", "com.tinyspeck.slackmacgap": "Slack",
  "ru.keepcoder.Telegram": "Telegram", "com.hnc.Discord": "Discord",
  "com.google.antigravity": "Antigravity", "com.todesktop.230313mzl4w4u92": "Cursor",
};
export const friendlyAppLabel = (appId: string): string => KNOWN_APP_LABELS[appId] ?? appId.split(".").filter(Boolean).at(-1) ?? appId;

export function resolveMacOsNotificationDbPath(options: { homeDir?: string; tmpDir?: string } = {}): string {
  const sequoia = path.join(options.homeDir ?? os.homedir(), "Library", "Group Containers", "group.com.apple.usernoted", "db2", "db");
  if (fs.existsSync(sequoia)) return sequoia;
  const rawTmp = options.tmpDir ?? process.env.TMPDIR;
  if (rawTmp && path.basename(path.resolve(rawTmp)) === "T") {
    const legacy = path.join(path.dirname(path.resolve(rawTmp)), "0", "com.apple.notificationcenter", "db2", "db");
    if (fs.existsSync(legacy)) return legacy;
  }
  return sequoia;
}

const appleMs = (raw: unknown, fb: number): number => {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fb;
  const ms = Math.round(APPLE_EPOCH_MS + (raw > 1e11 ? raw / 1e9 : raw) * 1000);
  return Number.isSafeInteger(ms) && ms >= 946_684_800_000 && ms <= 4_102_444_800_000 ? ms : fb;
};
const classifyPerm = (err: unknown): ConnectorPermissionState => {
  const exp = err && typeof err === "object" && "kuloPermission" in err ? (err as { kuloPermission?: ConnectorPermissionState }).kuloPermission : undefined;
  if (exp) return exp;
  const code = err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  if (code === "ENOENT") return "database_missing";
  const m = err instanceof Error ? err.message.toLowerCase() : "";
  return code === "EACCES" || code === "EPERM" || m.includes("operation not permitted") || m.includes("permission denied") || m.includes("unable to open database")
    ? "full_disk_access_required" : "error";
};
const unsupportedErr = (msg: string) => Object.assign(new Error(msg), { kuloPermission: "unsupported_schema" as const });
const openRoDb = (dbPath: string, pragma = "PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;") => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec(pragma);
  return db;
};

export class MacOsNotificationSensor {
  readonly #options: MacOsNotificationSensorOptions;
  readonly #platform: NodeJS.Platform;
  readonly #connectorsDir: string;
  readonly #cursorFilePath: string;
  readonly #explicitPollMs?: number;
  readonly #pollIntervalMs: number;
  #s: {
    sourceId?: string; hubId: string; enabled: boolean; mutedApps: Map<string, string>; permission: ConnectorPermissionState;
    lastEventAt?: number; lastError?: string; cursors: Record<string, StoredCursor>;
    inFlight: { batchId: string; streamId: string; sourceEpoch: string; cursorAfter: number } | null;
    watcher: fs.FSWatcher | null; pollTimer: NodeJS.Timeout | null; debounceTimer: NodeJS.Timeout | null;
    lastCleanStamp: string | null; schemaCache: { dev: bigint; ino: bigint; hasDeliveredDate: boolean } | null;
    backoffUntil: number; scanning: boolean; closed: boolean;
  } = {
    hubId: "default", enabled: false, mutedApps: new Map(), permission: "unavailable", cursors: {},
    inFlight: null, watcher: null, pollTimer: null, debounceTimer: null, lastCleanStamp: null,
    schemaCache: null, backoffUntil: 0, scanning: false, closed: false,
  };

  constructor(options: MacOsNotificationSensorOptions) {
    this.#options = { ...options };
    this.#platform = options.platform ?? process.platform;
    this.#connectorsDir = path.join(options.privateDir, "connectors");
    this.#cursorFilePath = path.join(this.#connectorsDir, "cursors.json");
    this.#explicitPollMs = options.pollIntervalMs !== undefined ? Math.max(250, options.pollIntervalMs) : undefined;
    this.#pollIntervalMs = this.#explicitPollMs ?? 4_000;
    const parsed = trySync(() => readPrivateJson<Partial<CursorFile>>(this.#cursorFilePath, { checkPermissions: false }));
    if (parsed?.version === 1 && parsed.cursors && typeof parsed.cursors === "object") this.#s.cursors = parsed.cursors;
  }

  get status(): ConnectorSourceStatus {
    return {
      driverId: "macos-notifications", envId: this.#options.envId, envName: this.#options.envName,
      platform: this.#platform, enabled: this.#s.enabled, permission: this.#s.permission, mutedApps: [...this.#s.mutedApps.values()].sort(),
      ...(this.#s.lastEventAt !== undefined && { lastEventAt: this.#s.lastEventAt }),
      ...(this.#s.lastError && { error: this.#s.lastError }),
    };
  }
  setEnvId(envId: string, config: ConnectorSourceConfig): void {
    if (this.#s.closed || !envId || envId === this.#options.envId) return;
    this.#options.envId = envId;
    this.#s.inFlight = null;
    this.#s.lastEventAt = undefined;
    this.configure(config);
  }
  setHubIdentity(hubId: string): void {
    const norm = hubId.trim();
    if (!norm || norm === this.#s.hubId) return;
    this.#s.hubId = norm;
    this.#s.inFlight = null;
    this.#s.lastCleanStamp = null;
  }
  configure(config: ConnectorSourceConfig): void {
    if (this.#s.closed || config.driverId !== "macos-notifications") return;
    const s = this.#s;
    const wasEnabled = s.enabled && s.sourceId === config.sourceId;
    s.sourceId = config.sourceId;
    s.mutedApps = new Map();
    for (const raw of config.mutedApps) {
      const trimmed = raw.trim();
      if (trimmed && !s.mutedApps.has(trimmed.toLowerCase())) s.mutedApps.set(trimmed.toLowerCase(), trimmed);
    }
    s.enabled = config.enabled && this.#platform === "darwin";
    s.backoffUntil = 0;
    s.lastCleanStamp = null;
    if (!s.enabled) {
      this.#stopLoop();
      s.inFlight = null;
      s.lastError = undefined;
      s.permission = "unavailable";
      return this.#options.onStatus(this.status);
    }
    if (!wasEnabled) { s.inFlight = null; s.permission = this.#probePermissionOnly(); }
    this.#startLoop();
    this.#options.onStatus(this.status);
    void this.scanNow();
  }
  handleAck(ack: ConnectorBatchAck): void {
    const s = this.#s;
    if (s.closed || ack.driverId !== "macos-notifications" || s.inFlight?.batchId !== ack.batchId) return;
    const inflight = s.inFlight;
    s.inFlight = null;
    if (ack.status === "accepted") {
      if (ack.streamId !== inflight.streamId || ack.sourceEpoch !== inflight.sourceEpoch) return;
      this.#saveCursor(inflight.sourceEpoch, inflight.cursorAfter);
      s.backoffUntil = 0;
      return void this.scanNow();
    }
    s.backoffUntil = Date.now() + 15_000;
    s.lastError = ack.code ? `批次被拒 (${ack.code})` : "批次被中枢拒绝";
    this.#options.onStatus(this.status);
  }
  async scanNow(): Promise<void> {
    const s = this.#s;
    if (s.closed || !s.enabled || s.scanning || s.inFlight || Date.now() < s.backoffUntil) return;
    s.scanning = true;
    try {
      await this.#runScan();
    } finally {
      s.scanning = false;
    }
  }
  close(): void {
    this.#s.closed = true;
    this.#stopLoop();
    this.#s.inFlight = null;
  }

  #cursorKey = () => `${this.#s.hubId}\0${this.#options.envId}\0macos-notifications`;
  #dbPath = () => this.#options.databasePath ?? resolveMacOsNotificationDbPath();
  #saveCursor(sourceEpoch: string, lastRecId: number): void {
    this.#s.cursors[this.#cursorKey()] = { sourceEpoch, lastRecId, updatedAt: Date.now() };
    trySync(() => writePrivateJsonAtomic(this.#cursorFilePath, { version: 1, cursors: this.#s.cursors } satisfies CursorFile, { fsync: false }));
  }
  #ensureSchema(db: DatabaseSync, stat: fs.BigIntStats): { hasDeliveredDate: boolean } {
    if (this.#s.schemaCache?.dev === stat.dev && this.#s.schemaCache.ino === stat.ino) return this.#s.schemaCache;
    const cols = (t: string) => new Set((db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name?: unknown }>).map((r) => String(r.name ?? "")));
    const rec = cols("record");
    const app = cols("app");
    if (!rec.has("rec_id") || !rec.has("app_id") || !rec.has("data") || !app.has("app_id") || !app.has("identifier")) {
      throw unsupportedErr("Unsupported macOS notification database schema");
    }
    this.#s.schemaCache = { dev: stat.dev, ino: stat.ino, hasDeliveredDate: rec.has("delivered_date") };
    return this.#s.schemaCache;
  }
  #probePermissionOnly(): ConnectorPermissionState {
    if (this.#platform !== "darwin") return "unavailable";
    let db: DatabaseSync | null = null;
    try {
      const stat = fs.statSync(this.#dbPath(), { bigint: true });
      if (!stat.isFile()) return "unsupported_schema";
      db = openRoDb(this.#dbPath());
      this.#ensureSchema(db, stat);
      return "granted";
    } catch (err) {
      return classifyPerm(err);
    } finally { trySync(() => db?.close()); }
  }
  async #withReadableDb<T>(dbPath: string, stat: fs.BigIntStats, fn: (db: DatabaseSync) => T): Promise<T> {
    if (!stat.isFile()) throw unsupportedErr("Notification database path is not a regular file");
    let direct: DatabaseSync | null = null;
    try {
      direct = openRoDb(dbPath, "PRAGMA query_only = ON; PRAGMA busy_timeout = 1000; BEGIN;");
      try {
        const res = fn(direct);
        direct.exec("COMMIT");
        return res;
      } catch (inner) {
        trySync(() => direct!.exec("ROLLBACK"));
        throw inner;
      }
    } catch (err) {
      trySync(() => direct?.close());
      direct = null;
      const m = err instanceof Error ? err.message.toLowerCase() : "";
      if (!m.includes("readonly") && !m.includes("shm") && !m.includes("disk i/o")) throw err;
      ensurePrivateDir(this.#connectorsDir);
      const snapPath = path.join(this.#connectorsDir, `usernoted-snap-${randomUUID()}.db`);
      let src: DatabaseSync | null = null;
      let snap: DatabaseSync | null = null;
      try {
        src = new DatabaseSync(dbPath, { readOnly: true });
        await backup(src, snapPath);
        snap = openRoDb(snapPath, "PRAGMA query_only = ON;");
        return fn(snap);
      } finally {
        trySync(() => snap?.close());
        trySync(() => src?.close());
        for (const sfx of ["", "-wal", "-shm"]) fs.rmSync(`${snapPath}${sfx}`, { force: true });
      }
    } finally { trySync(() => direct?.close()); }
  }

  async #runScan(): Promise<void> {
    const s = this.#s;
    const prevPerm = s.permission;
    const prevErr = s.lastError;
    const dbPath = this.#dbPath();
    const cursorKey = this.#cursorKey();
    const sourceId = s.sourceId;
    let stamp: string | null = null;
    let scan: { sourceEpoch: string; maxRecId: number; rows: NotificationRow[]; resetBaseline: boolean; gapDetected: boolean };
    try {
      const stat = fs.statSync(dbPath, { bigint: true });
      if (stat.isFile()) {
        const w = trySync(() => fs.statSync(`${dbPath}-wal`, { bigint: true }));
        stamp = `${dbPath}\0${cursorKey}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}\0${w ? `${w.ino}:${w.size}:${w.mtimeNs}` : "-1:-1:-1"}`;
        if (s.lastCleanStamp === stamp && s.permission === "granted" && !s.lastError && s.cursors[cursorKey]) return;
      }
      scan = await this.#withReadableDb(dbPath, stat, (db) => {
        const schema = this.#ensureSchema(db, stat);
        const bounds = db.prepare("SELECT COALESCE(MIN(rec_id), 0) AS minId, COALESCE(MAX(rec_id), 0) AS maxId FROM record").get() as { minId?: number; maxId?: number };
        const maxRecId = Number(bounds.maxId ?? 0);
        const sourceEpoch = (sourceId ? sourceId + ":" : "") + `${stat.dev}:${stat.ino}:${Number(bounds.minId ?? 0)}`;
        const saved = s.cursors[cursorKey];
        if (!saved || (sourceId && !saved.sourceEpoch.startsWith(sourceId + ":"))) return { sourceEpoch, maxRecId, rows: [], resetBaseline: true, gapDetected: false };
        const rotated = saved.sourceEpoch !== sourceEpoch || maxRecId < saved.lastRecId;
        const afterRecId = rotated ? Math.max(0, maxRecId - 20) : saved.lastRecId;
        if (maxRecId <= afterRecId) return { sourceEpoch, maxRecId, rows: [], resetBaseline: false, gapDetected: false };
        const rawRows = db.prepare(
          `SELECT r.rec_id AS recId, a.identifier AS appIdentifier, ${schema.hasDeliveredDate ? "r.delivered_date" : "NULL"} AS deliveredDate, r.data AS data FROM record r JOIN app a ON r.app_id = a.app_id WHERE r.rec_id > ? ORDER BY r.rec_id ASC LIMIT ?`,
        ).all(afterRecId, CONNECTOR_MAX_BATCH_EVENTS) as Array<{ recId: unknown; appIdentifier: unknown; deliveredDate: unknown; data: unknown }>;
        const rows = rawRows.flatMap((r) => {
          const recId = Number(r.recId);
          const appIdentifier = typeof r.appIdentifier === "string" ? r.appIdentifier.trim() : "";
          const data = r.data instanceof Uint8Array ? r.data : Buffer.isBuffer(r.data) ? new Uint8Array(r.data) : null;
          return Number.isSafeInteger(recId) && recId > 0 && appIdentifier && data
            ? [{ recId, appIdentifier, deliveredDate: typeof r.deliveredDate === "number" ? r.deliveredDate : null, data }] : [];
        });
        return { sourceEpoch, maxRecId, rows, resetBaseline: false, gapDetected: rotated };
      });
      if (!s.enabled || s.closed || s.sourceId !== sourceId || cursorKey !== this.#cursorKey()) return;
      s.permission = "granted";
      s.lastError = undefined;
    } catch (err) {
      if (!s.enabled || s.closed || s.sourceId !== sourceId || cursorKey !== this.#cursorKey()) return;
      s.lastCleanStamp = null;
      s.permission = classifyPerm(err);
      s.lastError = err instanceof Error ? err.message.slice(0, 300) : "通知库读取失败";
      if (s.permission !== prevPerm || s.lastError !== prevErr) this.#options.onStatus(this.status);
      return;
    }
    if (s.permission !== prevPerm || s.lastError !== prevErr) this.#options.onStatus(this.status);
    if (scan.resetBaseline || !scan.rows.length) {
      if (scan.resetBaseline) this.#saveCursor(scan.sourceEpoch, scan.maxRecId);
      s.lastCleanStamp = stamp;
      return;
    }
    const now = Date.now();
    const events: RawConnectorEvent[] = [];
    let cursorAfter = scan.rows[0]!.recId;
    let estimatedBytes = 512;
    for (const row of scan.rows) {
      const parsed = extractNotificationPlist(row.data);
      const appId = (parsed?.appId?.includes(".") ? parsed.appId : row.appIdentifier).slice(0, 255);
      const title = parsed?.title ?? "";
      const subtitle = parsed?.subtitle ?? "";
      const body = parsed?.body ?? "";
      if (!parsed || (!title && !subtitle && !body) || s.mutedApps.has(appId.trim().toLowerCase()) || isSensitiveNotificationPayload({ appId, title, subtitle, body })) {
        cursorAfter = row.recId;
        continue;
      }
      const event: RawConnectorEvent = {
        nativeEventId: String(row.recId), eventVersion: "1", appId, appLabel: friendlyAppLabel(appId),
        ...(parsed.threadId && { threadHint: parsed.threadId }), ...(title && { sender: title.slice(0, 256) }),
        title: title.slice(0, 1_000), ...(subtitle && { subtitle: subtitle.slice(0, 1_000) }),
        body: body.slice(0, CONNECTOR_MAX_TEXT_CHARS), occurredAt: appleMs(row.deliveredDate, now), fidelity: "notification",
      };
      const bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 16;
      if (events.length && estimatedBytes + bytes > CONNECTOR_MAX_BATCH_BYTES - 4_096) break;
      events.push(event);
      estimatedBytes += bytes;
      cursorAfter = row.recId;
    }
    if (!events.length) {
      this.#saveCursor(scan.sourceEpoch, scan.rows.at(-1)!.recId);
      s.lastCleanStamp = scan.rows.length < CONNECTOR_MAX_BATCH_EVENTS ? stamp : null;
      return;
    }
    s.lastCleanStamp = null;
    const batchId = `nb-${randomUUID()}`;
    const streamId = `macos-notifications:${this.#options.envId}`;
    s.inFlight = { batchId, streamId, sourceEpoch: scan.sourceEpoch, cursorAfter };
    s.lastEventAt = now;
    this.#options.onBatch({
      batchId, driverId: "macos-notifications", streamId, sourceEpoch: scan.sourceEpoch,
      cursorAfter: String(cursorAfter), events, ...(scan.gapDetected && { gapDetected: true }),
    });
  }

  #resetPollTimer(ms: number): void {
    if (this.#s.pollTimer) clearInterval(this.#s.pollTimer);
    this.#s.pollTimer = setInterval(() => void this.scanNow(), ms).unref();
  }
  #startLoop(): void {
    const s = this.#s;
    if (!s.watcher) {
      const dir = path.dirname(this.#dbPath());
      s.watcher = trySync(() => !fs.existsSync(dir) ? null : fs.watch(dir, () => {
        if (s.debounceTimer) clearTimeout(s.debounceTimer);
        s.debounceTimer = setTimeout(() => {
          s.debounceTimer = null;
          void this.scanNow();
        }, 400).unref();
      }).on("error", () => {
        trySync(() => s.watcher?.close());
        s.watcher = null;
        if (this.#explicitPollMs === undefined && s.enabled && !s.closed) this.#resetPollTimer(this.#pollIntervalMs);
      }), null);
    }
    if (!s.pollTimer) this.#resetPollTimer(this.#explicitPollMs ?? (s.watcher ? 30_000 : this.#pollIntervalMs));
  }
  #stopLoop(): void {
    const s = this.#s;
    if (s.pollTimer) clearInterval(s.pollTimer);
    if (s.debounceTimer) clearTimeout(s.debounceTimer);
    trySync(() => s.watcher?.close());
    s.pollTimer = null;
    s.debounceTimer = null;
    s.watcher = null;
  }
}
