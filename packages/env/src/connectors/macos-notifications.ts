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
import { ensurePrivateDir, readPrivateJson, writePrivateJsonAtomic } from "../platform-fs.js";
import { extractNotificationPlist } from "./bplist.js";

const APPLE_EPOCH_OFFSET_MS = 978_307_200_000;
const DEFAULT_POLL_MS = 4_000;
const WATCH_HEALTHY_POLL_MS = 30_000;
const REJECT_BACKOFF_MS = 15_000;
const WATCH_DEBOUNCE_MS = 400;

interface StoredCursor { sourceEpoch: string; lastRecId: number; updatedAt: number; }
interface CursorFile { version: 1; cursors: Record<string, StoredCursor>; }
interface NotificationRow { recId: number; appIdentifier: string; deliveredDate: number | null; data: Uint8Array; }
export interface MacOsNotificationSensorOptions {
  envId: string; envName: string; privateDir: string; platform?: NodeJS.Platform;
  databasePath?: string; pollIntervalMs?: number;
  onStatus: (status: ConnectorSourceStatus) => void; onBatch: (batch: ConnectorEventBatch) => void;
}

const KNOWN_APP_LABELS: Readonly<Record<string, string>> = {
  "com.tencent.xinWeChat": "微信", "com.tencent.qq": "QQ", "com.tencent.WeWorkMac": "企业微信",
  "com.alibaba.DingTalkMac": "钉钉", "com.electron.lark": "飞书", "com.bytedance.feishu": "飞书",
  "com.readdle.SparkDesktop": "Spark", "com.readdle.SparkDesktop.appstore": "Spark",
  "com.apple.mail": "邮件", "com.apple.MobileSMS": "信息", "com.apple.iCal": "日历",
  "com.apple.reminders": "提醒事项", "com.tinyspeck.slackmacgap": "Slack",
  "ru.keepcoder.Telegram": "Telegram", "com.hnc.Discord": "Discord",
  "com.google.antigravity": "Antigravity", "com.todesktop.230313mzl4w4u92": "Cursor",
};

export const friendlyAppLabel = (appId: string): string =>
  KNOWN_APP_LABELS[appId] ?? appId.split(".").filter(Boolean).at(-1) ?? appId;

export function resolveMacOsNotificationDbPath(options: { homeDir?: string; tmpDir?: string } = {}): string {
  const homeDir = options.homeDir ?? os.homedir();
  const sequoia = path.join(homeDir, "Library", "Group Containers", "group.com.apple.usernoted", "db2", "db");
  if (fs.existsSync(sequoia)) return sequoia;
  const rawTmp = options.tmpDir ?? process.env.TMPDIR;
  if (rawTmp) {
    const cleanTmp = path.resolve(rawTmp);
    if (path.basename(cleanTmp) === "T") {
      const legacy = path.join(path.dirname(cleanTmp), "0", "com.apple.notificationcenter", "db2", "db");
      if (fs.existsSync(legacy)) return legacy;
    }
  }
  return sequoia;
}

function appleTimestampToMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return fallbackMs;
  const ms = Math.round(APPLE_EPOCH_OFFSET_MS + (raw > 1e11 ? raw / 1e9 : raw) * 1000);
  return Number.isSafeInteger(ms) && ms >= 946_684_800_000 && ms <= 4_102_444_800_000 ? ms : fallbackMs;
}

const errnoCode = (err: unknown): string =>
  err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";

function isPermissionError(err: unknown): boolean {
  const code = errnoCode(err);
  if (code === "EACCES" || code === "EPERM") return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  return msg.includes("operation not permitted") || msg.includes("permission denied") || msg.includes("unable to open database");
}

function inspectSchema(db: DatabaseSync): { compatible: boolean; hasDeliveredDate: boolean } {
  const cols = (t: string) => new Set((db.prepare(`PRAGMA table_info('${t}')`).all() as Array<{ name?: unknown }>).map((r) => (typeof r.name === "string" ? r.name : "")));
  const rec = cols("record"), app = cols("app");
  return { compatible: rec.has("rec_id") && rec.has("app_id") && rec.has("data") && app.has("app_id") && app.has("identifier"), hasDeliveredDate: rec.has("delivered_date") };
}

function readDbStamp(dbPath: string, stat: fs.BigIntStats, cursorKey: string): string {
  let walKey = "-1:-1:-1";
  try { const w = fs.statSync(`${dbPath}-wal`, { bigint: true }); walKey = `${w.ino}:${w.size}:${w.mtimeNs}`; } catch { /* no WAL */ }
  return `${dbPath}\0${cursorKey}\0${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}\0${walKey}`;
}

export class MacOsNotificationSensor {
  readonly #options: MacOsNotificationSensorOptions;
  readonly #platform: NodeJS.Platform;
  readonly #connectorsDir: string;
  readonly #cursorFilePath: string;
  readonly #explicitPollMs?: number;
  readonly #pollIntervalMs: number;
  #hubId = "default";
  #enabled = false;
  #mutedApps = new Set<string>();
  #permission: ConnectorPermissionState = "unavailable";
  #lastEventAt?: number;
  #lastError?: string;
  #cursors: Record<string, StoredCursor> = {};
  #inFlight: { batchId: string; streamId: string; sourceEpoch: string; cursorAfter: number } | null = null;
  #watcher: fs.FSWatcher | null = null;
  #pollTimer: NodeJS.Timeout | null = null;
  #debounceTimer: NodeJS.Timeout | null = null;
  #lastCleanStamp: string | null = null;
  #schemaCache: { dev: bigint; ino: bigint; hasDeliveredDate: boolean } | null = null;
  #backoffUntil = 0;
  #scanning = false;
  #closed = false;

  constructor(options: MacOsNotificationSensorOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#connectorsDir = path.join(options.privateDir, "connectors");
    this.#cursorFilePath = path.join(this.#connectorsDir, "cursors.json");
    this.#explicitPollMs = options.pollIntervalMs !== undefined ? Math.max(250, options.pollIntervalMs) : undefined;
    this.#pollIntervalMs = this.#explicitPollMs ?? DEFAULT_POLL_MS;
    try {
      const parsed = readPrivateJson<Partial<CursorFile>>(this.#cursorFilePath, { checkPermissions: false });
      if (parsed?.version === 1 && parsed.cursors && typeof parsed.cursors === "object") this.#cursors = parsed.cursors;
    } catch { this.#cursors = {}; }
    if (this.#platform === "darwin") this.#permission = this.#probePermissionOnly();
  }

  get status(): ConnectorSourceStatus {
    return {
      driverId: "macos-notifications", envId: this.#options.envId, envName: this.#options.envName,
      platform: this.#platform, enabled: this.#enabled, permission: this.#permission, mutedApps: [...this.#mutedApps].sort(),
      ...(this.#lastEventAt !== undefined ? { lastEventAt: this.#lastEventAt } : {}),
      ...(this.#lastError ? { error: this.#lastError } : {}),
    };
  }

  setHubIdentity(hubId: string): void {
    const normalized = hubId.trim();
    if (!normalized || normalized === this.#hubId) return;
    this.#hubId = normalized;
    this.#inFlight = null;
    this.#lastCleanStamp = null;
  }

  configure(config: ConnectorSourceConfig): void {
    if (this.#closed || config.driverId !== "macos-notifications") return;
    this.#mutedApps = new Set(config.mutedApps.map((s) => s.trim()).filter(Boolean));
    const wasEnabled = this.#enabled;
    this.#enabled = config.enabled && this.#platform === "darwin";
    this.#backoffUntil = 0;
    this.#lastCleanStamp = null;
    if (!this.#enabled) {
      this.#stopLoop();
      this.#inFlight = null;
      this.#lastError = undefined;
      if (this.#platform === "darwin") this.#permission = this.#probePermissionOnly();
      return this.#options.onStatus(this.status);
    }
    if (!wasEnabled) this.#inFlight = null;
    this.#startLoop();
    void this.scanNow();
  }

  handleAck(ack: ConnectorBatchAck): void {
    if (this.#closed || ack.driverId !== "macos-notifications" || this.#inFlight?.batchId !== ack.batchId) return;
    const inflight = this.#inFlight;
    this.#inFlight = null;
    if (ack.status === "accepted") {
      if (ack.streamId === inflight.streamId && ack.sourceEpoch === inflight.sourceEpoch) {
        this.#saveCursor(inflight.sourceEpoch, inflight.cursorAfter);
        this.#backoffUntil = 0;
        void this.scanNow();
      }
      return;
    }
    this.#backoffUntil = Date.now() + REJECT_BACKOFF_MS;
    this.#lastError = ack.code ? `批次被拒 (${ack.code})` : "批次被中枢拒绝";
    this.#options.onStatus(this.status);
  }

  async scanNow(): Promise<void> {
    if (this.#closed || !this.#enabled || this.#scanning || this.#inFlight || Date.now() < this.#backoffUntil) return;
    this.#scanning = true;
    try { await this.#runScan(); } finally { this.#scanning = false; }
  }

  close(): void { this.#closed = true; this.#stopLoop(); this.#inFlight = null; }
  #cursorKey = () => `${this.#hubId}\0${this.#options.envId}\0macos-notifications`;
  #dbPath = () => this.#options.databasePath ?? resolveMacOsNotificationDbPath();

  #saveCursor(sourceEpoch: string, lastRecId: number): void {
    this.#cursors[this.#cursorKey()] = { sourceEpoch, lastRecId, updatedAt: Date.now() };
    try { writePrivateJsonAtomic(this.#cursorFilePath, { version: 1, cursors: this.#cursors } satisfies CursorFile, { fsync: false }); }
    catch { /* best-effort; next ack retries */ }
  }

  #probePermissionOnly(): ConnectorPermissionState {
    if (this.#platform !== "darwin") return "unavailable";
    let stat: fs.BigIntStats;
    try { stat = fs.statSync(this.#dbPath(), { bigint: true }); if (!stat.isFile()) return "unsupported_schema"; }
    catch (err) { return errnoCode(err) === "ENOENT" ? "database_missing" : "full_disk_access_required"; }
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.#dbPath(), { readOnly: true });
      db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;");
      const schema = inspectSchema(db);
      if (!schema.compatible) return "unsupported_schema";
      this.#schemaCache = { dev: stat.dev, ino: stat.ino, hasDeliveredDate: schema.hasDeliveredDate };
      return "granted";
    } catch (err) { return isPermissionError(err) ? "full_disk_access_required" : "error"; }
    finally { try { db?.close(); } catch { /* ignore */ } }
  }

  async #withReadableDb<T>(dbPath: string, stat: fs.BigIntStats, fn: (db: DatabaseSync, stat: fs.BigIntStats) => T): Promise<T> {
    if (!stat.isFile()) throw Object.assign(new Error("Notification database path is not a regular file"), { kuloPermission: "unsupported_schema" as const });
    let direct: DatabaseSync | null = null;
    try {
      direct = new DatabaseSync(dbPath, { readOnly: true });
      direct.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 1000; BEGIN;");
      try { const res = fn(direct, stat); direct.exec("COMMIT"); return res; }
      catch (inner) { try { direct.exec("ROLLBACK"); } catch { /* ignore */ } throw inner; }
    } catch (directError) {
      try { direct?.close(); } catch { /* ignore */ }
      direct = null;
      const msg = directError instanceof Error ? directError.message.toLowerCase() : "";
      if (!msg.includes("readonly") && !msg.includes("shm") && !msg.includes("disk i/o")) throw directError;
      ensurePrivateDir(this.#connectorsDir);
      const snapPath = path.join(this.#connectorsDir, `usernoted-snap-${randomUUID()}.db`);
      let source: DatabaseSync | null = null, snap: DatabaseSync | null = null;
      try {
        source = new DatabaseSync(dbPath, { readOnly: true });
        await backup(source, snapPath);
        snap = new DatabaseSync(snapPath, { readOnly: true });
        snap.exec("PRAGMA query_only = ON;");
        return fn(snap, stat);
      } finally {
        try { snap?.close(); } catch { /* ignore */ }
        try { source?.close(); } catch { /* ignore */ }
        for (const sfx of ["", "-wal", "-shm"]) fs.rmSync(`${snapPath}${sfx}`, { force: true });
      }
    } finally { try { direct?.close(); } catch { /* ignore */ } }
  }

  async #runScan(): Promise<void> {
    const prevPerm = this.#permission, prevErr = this.#lastError, dbPath = this.#dbPath(), cursorKey = this.#cursorKey();
    let stamp: string | null = null;
    let scan: { sourceEpoch: string; maxRecId: number; rows: NotificationRow[]; resetBaseline: boolean; gapDetected: boolean };
    try {
      const stat = fs.statSync(dbPath, { bigint: true });
      if (stat.isFile()) {
        stamp = readDbStamp(dbPath, stat, cursorKey);
        if (this.#lastCleanStamp === stamp && this.#permission === "granted" && !this.#lastError && this.#cursors[cursorKey]) return;
      }
      scan = await this.#withReadableDb(dbPath, stat, (db, dbStat) => {
        if (this.#schemaCache?.dev !== dbStat.dev || this.#schemaCache.ino !== dbStat.ino) {
          const schema = inspectSchema(db);
          if (!schema.compatible) throw Object.assign(new Error("Unsupported macOS notification database schema"), { kuloPermission: "unsupported_schema" as const });
          this.#schemaCache = { dev: dbStat.dev, ino: dbStat.ino, hasDeliveredDate: schema.hasDeliveredDate };
        }
        const bounds = db.prepare("SELECT COALESCE(MIN(rec_id), 0) AS minId, COALESCE(MAX(rec_id), 0) AS maxId FROM record").get() as { minId?: number; maxId?: number };
        const maxRecId = Number(bounds.maxId ?? 0), sourceEpoch = `${dbStat.dev}:${dbStat.ino}:${Number(bounds.minId ?? 0)}`;
        const saved = this.#cursors[cursorKey];
        if (!saved) return { sourceEpoch, maxRecId, rows: [], resetBaseline: true, gapDetected: false };
        const rotated = saved.sourceEpoch !== sourceEpoch || maxRecId < saved.lastRecId;
        const afterRecId = rotated ? Math.max(0, maxRecId - 20) : saved.lastRecId;
        if (maxRecId <= afterRecId) return { sourceEpoch, maxRecId, rows: [], resetBaseline: false, gapDetected: false };
        const deliv = this.#schemaCache.hasDeliveredDate ? "r.delivered_date" : "NULL";
        const rawRows = db.prepare(
          `SELECT r.rec_id AS recId, a.identifier AS appIdentifier, ${deliv} AS deliveredDate, r.data AS data FROM record r JOIN app a ON r.app_id = a.app_id WHERE r.rec_id > ? ORDER BY r.rec_id ASC LIMIT ?`,
        ).all(afterRecId, CONNECTOR_MAX_BATCH_EVENTS) as Array<{ recId: unknown; appIdentifier: unknown; deliveredDate: unknown; data: unknown }>;
        const rows: NotificationRow[] = [];
        for (const r of rawRows) {
          const recId = Number(r.recId), appIdentifier = typeof r.appIdentifier === "string" ? r.appIdentifier.trim() : "";
          const data = r.data instanceof Uint8Array ? r.data : Buffer.isBuffer(r.data) ? new Uint8Array(r.data) : null;
          if (Number.isSafeInteger(recId) && recId > 0 && appIdentifier && data) {
            rows.push({ recId, appIdentifier, deliveredDate: typeof r.deliveredDate === "number" ? r.deliveredDate : null, data });
          }
        }
        return { sourceEpoch, maxRecId, rows, resetBaseline: false, gapDetected: rotated };
      });
      this.#permission = "granted";
      this.#lastError = undefined;
    } catch (err) {
      this.#lastCleanStamp = null;
      const explicit = err && typeof err === "object" && "kuloPermission" in err ? (err as { kuloPermission?: ConnectorPermissionState }).kuloPermission : undefined;
      this.#permission = explicit ?? (errnoCode(err) === "ENOENT" ? "database_missing" : isPermissionError(err) ? "full_disk_access_required" : "error");
      this.#lastError = err instanceof Error ? err.message.slice(0, 300) : "通知库读取失败";
      if (this.#permission !== prevPerm || this.#lastError !== prevErr) this.#options.onStatus(this.status);
      return;
    }
    if (this.#permission !== prevPerm || this.#lastError !== prevErr) this.#options.onStatus(this.status);
    if (scan.resetBaseline) { this.#saveCursor(scan.sourceEpoch, scan.maxRecId); this.#lastCleanStamp = stamp; return; }
    if (!scan.rows.length) { this.#lastCleanStamp = stamp; return; }

    const now = Date.now(), events: RawConnectorEvent[] = [];
    let cursorAfter = scan.rows[0]!.recId, estimatedBytes = 512;
    for (const row of scan.rows) {
      const parsed = extractNotificationPlist(row.data);
      const appId = (parsed?.appId?.includes(".") ? parsed.appId : row.appIdentifier).slice(0, 255);
      const title = parsed?.title ?? "", subtitle = parsed?.subtitle ?? "", body = parsed?.body ?? "";
      if (!parsed || (!title && !subtitle && !body) || this.#mutedApps.has(appId) || isSensitiveNotificationPayload({ appId, title, subtitle, body })) {
        cursorAfter = row.recId;
        continue;
      }
      const event: RawConnectorEvent = {
        nativeEventId: String(row.recId), eventVersion: "1", appId, appLabel: friendlyAppLabel(appId),
        ...(parsed.threadId ? { threadHint: parsed.threadId } : {}), ...(title ? { sender: title.slice(0, 256) } : {}),
        title: title.slice(0, 1_000), ...(subtitle ? { subtitle: subtitle.slice(0, 1_000) } : {}),
        body: body.slice(0, CONNECTOR_MAX_TEXT_CHARS), occurredAt: appleTimestampToMs(row.deliveredDate, now), fidelity: "notification",
      };
      const bytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 16;
      if (events.length && estimatedBytes + bytes > CONNECTOR_MAX_BATCH_BYTES - 4_096) break;
      events.push(event); estimatedBytes += bytes; cursorAfter = row.recId;
    }
    if (!events.length) {
      this.#saveCursor(scan.sourceEpoch, scan.rows.at(-1)!.recId);
      this.#lastCleanStamp = scan.rows.length < CONNECTOR_MAX_BATCH_EVENTS ? stamp : null;
      return;
    }
    this.#lastCleanStamp = null;
    const batchId = `nb-${randomUUID()}`, streamId = `macos-notifications:${this.#options.envId}`;
    this.#inFlight = { batchId, streamId, sourceEpoch: scan.sourceEpoch, cursorAfter };
    this.#lastEventAt = now;
    this.#options.onBatch({
      batchId, driverId: "macos-notifications", streamId, sourceEpoch: scan.sourceEpoch,
      cursorAfter: String(cursorAfter), events, ...(scan.gapDetected ? { gapDetected: true } : {}),
    });
  }

  #resetPollTimer(intervalMs: number): void {
    if (this.#pollTimer) clearInterval(this.#pollTimer);
    this.#pollTimer = setInterval(() => { void this.scanNow(); }, intervalMs);
    this.#pollTimer.unref();
  }

  #startLoop(): void {
    if (!this.#watcher) {
      const dir = path.dirname(this.#dbPath());
      try {
        if (fs.existsSync(dir)) {
          this.#watcher = fs.watch(dir, () => {
            if (this.#debounceTimer) clearTimeout(this.#debounceTimer);
            this.#debounceTimer = setTimeout(() => { this.#debounceTimer = null; void this.scanNow(); }, WATCH_DEBOUNCE_MS);
            this.#debounceTimer.unref();
          });
          this.#watcher.on("error", () => {
            try { this.#watcher?.close(); } catch { /* ignore */ }
            this.#watcher = null;
            if (this.#explicitPollMs === undefined && this.#enabled && !this.#closed) this.#resetPollTimer(this.#pollIntervalMs);
          });
        }
      } catch { this.#watcher = null; }
    }
    if (!this.#pollTimer) this.#resetPollTimer(this.#explicitPollMs ?? (this.#watcher ? WATCH_HEALTHY_POLL_MS : this.#pollIntervalMs));
  }

  #stopLoop(): void {
    if (this.#pollTimer) { clearInterval(this.#pollTimer); this.#pollTimer = null; }
    if (this.#debounceTimer) { clearTimeout(this.#debounceTimer); this.#debounceTimer = null; }
    if (this.#watcher) { try { this.#watcher.close(); } catch { /* ignore */ } this.#watcher = null; }
  }
}
