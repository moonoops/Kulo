import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  isOneTimeCodeText, type AssistantMatterIdentity, type AssistantMessageDirection, type AssistantMessageMeta,
  type AssistantWatchRule, type ConnectorEventBatch, type RawConnectorEvent,
} from "@kulo/protocol";
import type { LarkSyncCursorRecord, LarkSyncCursorStore } from "./connectors/lark-connector.js";
import { HaSnapshotArchive, isHaSnapshotRef, type HaImageMime } from "./connectors/ha-snapshot-archive.js";
import {
  buildAssistantMatterIdentity, buildOutgoingSqlFilter, deriveMatterSituationKey,
  evaluateOutgoingResolution, isLarkAppId, isSparkAppId, LARK_BUNDLES, type AssistantAnchorPromiseRecord,
} from "./assistant-matter.js";
import { SerialQueue } from "./core/json-store.js";
import { SqliteDb } from "./core/sqlite-db.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";

export interface StoredAssistantEvent {
  id: string; envId: string; driverId: string; streamId: string; sourceEpoch: string;
  nativeEventId: string; eventVersion: string; appId: string; appLabel: string;
  threadHint?: string; sender?: string; title: string; subtitle?: string; body: string;
  occurredAt: number; receivedAt: number; snapshotRef?: string; snapshotVersion?: string; snapshotMissing?: boolean;
  direction?: AssistantMessageDirection; messageMeta?: AssistantMessageMeta;
  batchId?: string; bodyPrunedAt?: number; pendingRuleVersions?: Record<string, string>;
}
export interface HaSentinelStateRow {
  entityId: string; unavailableSince?: number; offlineAlertedAt?: number;
  lowBatteryAlertedAt?: number; doorOpenSince?: number; lastCameraTriageAt?: number; updatedAt: number;
}
export interface HaAutomationBackupRow {
  id: string; automationId: string; alias: string;
  previousConfigJson?: string; appliedConfigJson: string; createdAt: number;
}
export interface StoredAssistantDigest {
  id: string; createdAt: number; appId: string; appLabel: string; threadHint?: string;
  category: string; disposition: "noise" | "archive" | "notify_brain" | "unresolved"; urgency: "low" | "normal" | "high";
  digest: string; eventIds: string[]; situationKey: string; driverId?: string; direction?: AssistantMessageDirection;
}
export type AssistantDispatch = {
  policyVersion?: string; modelVersion?: string; reason?: string; evidence?: string; ruleEvidence?: Record<string, string>;
  candidateRules?: AssistantWatchRule[]; pendingRuleVersions?: Record<string, string>;
  matchedRuleIds?: string[]; deterministicRuleIds?: string[]; rulesOnly?: boolean;
  ruleVersions?: Record<string, string>; suggested: "remind" | "verify"; title: string; startedAt: number;
};

export type SorterOutcome = "pending" | "delivered" | "suppressed" | "invalid" | "unresolved" | "failed";
export type SorterRecipient = {
  topicId: string; ruleIds: string[]; outcome: "delivered" | "suppressed" | "invalid" | "failed" | "deduplicated";
  reason?: string; situationId?: string; wakeId?: string;
};
export type SorterHistoryEntry = {
  digest: StoredAssistantDigest; events: StoredAssistantEvent[]; decision: AssistantDispatch;
  outcome: SorterOutcome; recipients: SorterRecipient[]; recognizedAt: number; settledAt?: number;
  attempts?: { at: number; outcome: SorterOutcome; recipients: SorterRecipient[] }[];
};
export type SorterHistoryQuery = {
  sinceMs?: number; limit?: number; appIds?: readonly string[]; eventIds?: readonly string[]; digestIds?: readonly string[];
};
export interface OutgoingResolutionCheck {
  replied: boolean;
  settled: boolean;
  latestReply?: StoredAssistantEvent;
  promiseEvent?: StoredAssistantEvent;
  completedAt?: number;
  settledEventIds?: string[];
  settledMessageIds?: string[];
  unsettledEvents?: StoredAssistantEvent[];
  anchorPromises?: Record<string, AssistantAnchorPromiseRecord>;
}

type Foldable = Pick<StoredAssistantDigest, "createdAt" | "appId" | "appLabel" | "threadHint" | "driverId" | "digest" | "situationKey">;
type Row = Record<string, unknown>;
type DeletionHook = (eventIds: readonly string[], orphanSnapshotRefs?: readonly string[]) => Promise<void>;

const LARK_ALIASES = new Set<string>(["飞书", "lark", "feishu", ...LARK_BUNDLES]);
const GENERIC_TOKS = new Set(["飞书", "飞书私聊", "飞书群聊", "飞书日历", "lark", "feishu", "私聊", "群聊", "消息", "通知"]);
const FOLD_MS = 180_000, SCHEMA_VER = 5, MAX_BACKUPS = 50;
const DEDUPE_MS = 30_000, SHORT_DEDUPE_MS = 5_000, SHORT_MAX = 6;
const INS_FTS = "INSERT INTO digests_fts VALUES (?,?,?,?,?)";
const INS_DIGEST = "INSERT INTO digests (id,created_at,app_id,app_label,thread_hint,category,disposition,urgency,digest,event_ids_json,situation_key,driver_id,direction) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)";
const INS_EVENT = "INSERT OR IGNORE INTO events (id,env_id,driver_id,stream_id,source_epoch,native_event_id,event_version,app_id,app_label,thread_hint,sender,title,subtitle,body,occurred_at,received_at,snapshot_ref,direction,message_meta_json,dedupe_key,batch_id,sorter_pending) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
const EVENT_ORDER_SQL =
  "occurred_at ASC, CASE WHEN json_valid(message_meta_json) AND length(CAST(json_extract(message_meta_json, '$.messagePosition') AS TEXT)) > 0 AND CAST(json_extract(message_meta_json, '$.messagePosition') AS TEXT) NOT GLOB '*[^0-9]*' THEN CAST(json_extract(message_meta_json, '$.messagePosition') AS INTEGER) ELSE NULL END ASC NULLS LAST, rowid ASC";

const optStr = (v: unknown) => (typeof v === "string" ? v : undefined);
const optNum = (v: unknown) => (typeof v === "number" ? v : undefined);
const parseIds = (raw: unknown): string[] => {
  try {
    const p = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(p) ? p.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
};

export function buildDigestAppFilterSql(appFilter: string, alias?: string): { clause: string; params: string[] } {
  const t = appFilter.trim(), low = t.toLowerCase(), c = (n: string) => (alias ? `${alias}.${n}` : n);
  if (LARK_ALIASES.has(low)) {
    return {
      clause: `(${c("app_id")} LIKE 'lark:%' OR lower(${c("app_id")}) IN ('com.electron.lark','com.bytedance.feishu','com.bytedance.lark') OR ${c("app_label")} LIKE '飞书%')`,
      params: [],
    };
  }
  return low.startsWith("lark:")
    ? { clause: `${c("app_id")}=?`, params: [t] }
    : { clause: `(${c("app_id")}=? OR ${c("app_label")}=?)`, params: [t, t] };
}

export const normalizeDigestText = (raw: string) =>
  raw.replace(/^\[[^\]]+\]\s*/u, "").replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();

export function extractMatchTokens(raw: string | undefined): string[] {
  const s = raw?.replace(/^\[[^\]]+\]\s*/u, "").trim();
  if (!s) return [];
  const toks = s.split(/[\s:：·•/|,，。！？!?\-—()（）「」【】[\]]+/u)
    .map((p) => p.trim().toLowerCase()).filter((p) => p.length >= 2 && !GENERIC_TOKS.has(p));
  return [...new Set(toks)];
}

export function hasSharedContentSubstring(a: string, b: string, minLen = 6): boolean {
  if (a.length < minLen || b.length < minLen) return false;
  const [sh, lg] = a.length <= b.length ? [a, b] : [b, a];
  const step = Math.max(1, Math.min(2, Math.floor(minLen / 3)));
  for (let i = 0; i <= sh.length - minLen; i += step) if (lg.includes(sh.slice(i, i + minLen))) return true;
  return false;
}

const isLarkCli = (i: Foldable) => i.driverId === "lark-cli" || i.appId.trim().toLowerCase().startsWith("lark:");
const isLarkNotif = (i: Foldable) =>
  !isLarkCli(i) && (isLarkAppId(i.appId) || (i.driverId === "macos-notifications" && i.appLabel.trim().startsWith("飞书")));

function isShadowed(n: Foldable, list: readonly Foldable[]): boolean {
  const nTh = n.threadHint?.trim().toLowerCase() ?? "";
  const nNorm = normalizeDigestText(n.digest), nToks = extractMatchTokens(n.threadHint);
  return list.some((l) => {
    if (Math.abs(l.createdAt - n.createdAt) > FOLD_MS) return false;
    if (nTh.length >= 2 && (l.threadHint?.trim().toLowerCase() ?? "") === nTh) return true;
    const hay = `${l.digest} ${l.situationKey} ${l.threadHint ?? ""}`.toLowerCase();
    if (nTh.length >= 2 && !GENERIC_TOKS.has(nTh) && hay.includes(nTh)) return true;
    const lNorm = normalizeDigestText(l.digest);
    return (nToks.some((t) => t.length >= 2 && hay.includes(t)) &&
      (hasSharedContentSubstring(nNorm, lNorm, 4) || nNorm.length <= 12)) ||
      hasSharedContentSubstring(nNorm, lNorm, 6);
  });
}

export function foldShadowedAssistantDigests<T extends Foldable>(items: readonly T[], limit: number): T[] {
  const structured = items.filter(isLarkCli);
  if (!structured.length) return items.slice(0, limit);
  const kept: T[] = [];
  for (const item of items) {
    if (isLarkNotif(item) && isShadowed(item, structured)) continue;
    kept.push(item);
    if (kept.length >= limit) break;
  }
  return kept;
}

const parseDir = (v: unknown): AssistantMessageDirection | undefined =>
  v === "incoming" || v === "outgoing" || v === "unknown" ? v : undefined;

function sanitizeMeta(m: AssistantMessageMeta): AssistantMessageMeta | undefined {
  const out = compact({
    chatId: readNonEmptyString(m.chatId, 128),
    chatType: m.chatType === "p2p" || m.chatType === "group" || m.chatType === "topic" ? m.chatType : undefined,
    messageId: readNonEmptyString(m.messageId, 128), threadId: readNonEmptyString(m.threadId, 128),
    replyToMessageId: readNonEmptyString(m.replyToMessageId, 128), messagePosition: readNonEmptyString(m.messagePosition, 32),
    deleted: m.deleted === true ? true : undefined, mentionsMe: m.mentionsMe === true ? true : undefined,
    mentionsAll: m.mentionsAll === true ? true : undefined, mutedChat: m.mutedChat === true ? true : undefined,
    backfill: m.backfill === true ? true : undefined,
  });
  return Object.keys(out).length ? out : undefined;
}
function parseMeta(raw: unknown): AssistantMessageMeta | undefined {
  const s = readNonEmptyString(raw);
  if (!s) return undefined;
  try {
    const p = JSON.parse(s);
    return isRecord(p) ? sanitizeMeta(p as AssistantMessageMeta) : undefined;
  } catch { return undefined; }
}

const mapSentinel = (r: Row): HaSentinelStateRow => compact({
  entityId: String(r.entity_id), unavailableSince: optNum(r.unavailable_since),
  offlineAlertedAt: optNum(r.offline_alerted_at), lowBatteryAlertedAt: optNum(r.low_battery_alerted_at),
  doorOpenSince: optNum(r.door_open_since), lastCameraTriageAt: optNum(r.last_camera_triage_at),
  updatedAt: Number(r.updated_at ?? 0),
});
const mapBackup = (r: Row): HaAutomationBackupRow => compact({
  id: String(r.id), automationId: String(r.automation_id), alias: String(r.alias ?? ""),
  previousConfigJson: optStr(r.previous_config_json), appliedConfigJson: String(r.applied_config_json ?? "{}"),
  createdAt: Number(r.created_at ?? 0),
});
const mapEvent = (r: Row, rd: (v: string) => string): StoredAssistantEvent => {
  const rs = (v: unknown) => (typeof v === "string" ? rd(v) : undefined);
  return compact({
    id: String(r.id), envId: String(r.env_id), driverId: String(r.driver_id), streamId: String(r.stream_id),
    sourceEpoch: String(r.source_epoch), nativeEventId: String(r.native_event_id), eventVersion: String(r.event_version),
    appId: String(r.app_id), appLabel: String(r.app_label), threadHint: rs(r.thread_hint), sender: rs(r.sender),
    title: rd(String(r.title ?? "")), subtitle: rs(r.subtitle), body: rd(String(r.body ?? "")),
    occurredAt: Number(r.occurred_at), receivedAt: Number(r.received_at), snapshotRef: readNonEmptyString(r.snapshot_ref),
    snapshotVersion: optStr(r.snapshot_version), snapshotMissing: r.snapshot_ref && !r.snapshot_version ? true : undefined,
    direction: parseDir(r.direction), messageMeta: parseMeta(r.message_meta_json),
    batchId: optStr(r.batch_id), bodyPrunedAt: optNum(r.body_pruned_at),
    pendingRuleVersions: r.pending_rules_json ? JSON.parse(String(r.pending_rules_json)) as Record<string, string> : undefined,
  });
};
const mapDigest = (r: Row): StoredAssistantDigest => {
  const d = String(r.disposition ?? "archive"), u = String(r.urgency ?? "low");
  return compact({
    id: String(r.id), createdAt: Number(r.created_at), appId: String(r.app_id), appLabel: String(r.app_label),
    threadHint: optStr(r.thread_hint), category: String(r.category ?? "general"),
    disposition: (d === "noise" || d === "notify_brain" || d === "unresolved" ? d : "archive") as StoredAssistantDigest["disposition"],
    urgency: (u === "high" || u === "normal" ? u : "low") as StoredAssistantDigest["urgency"],
    digest: String(r.digest ?? ""), eventIds: parseIds(r.event_ids_json), situationKey: String(r.situation_key ?? ""),
    driverId: readNonEmptyString(r.driver_id), direction: parseDir(r.direction),
  });
};

const normDedupe = (v: string) => v.trim().toLowerCase().replace(/\s+/g, " ");
function computeDedupeKey(ev: RawConnectorEvent): string {
  const body = normDedupe(ev.body).slice(0, 120), sender = normDedupe(ev.sender ?? ev.title).slice(0, 80);
  const thread = body.length <= SHORT_MAX ? normDedupe(ev.threadHint ?? "") : "";
  return createHash("sha256").update([ev.appId.toLowerCase(), sender, thread, body, ev.direction ?? ""].join("\0")).digest("hex").slice(0, 32);
}

function migrateLedger(db: DatabaseSync, dbPath: string) {
  try { fs.chmodSync(dbPath, 0o600); } catch { /* ignore */ }
  const cur = Number((db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
  if (cur > SCHEMA_VER) throw new Error(`Unsupported assistant.sqlite schema version ${cur}`);
  const addCol = (t: string, c: string) =>
    (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name?: string }>).some((x) => x.name === c) ? "" : `ALTER TABLE ${t} ADD COLUMN ${c} TEXT;`;
  if (cur < 1) {
    db.exec(`BEGIN;
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY,env_id TEXT NOT NULL,driver_id TEXT NOT NULL,stream_id TEXT NOT NULL,source_epoch TEXT NOT NULL,native_event_id TEXT NOT NULL,event_version TEXT NOT NULL,app_id TEXT NOT NULL,app_label TEXT NOT NULL,
  thread_hint TEXT,sender TEXT,title TEXT NOT NULL,subtitle TEXT,body TEXT NOT NULL,occurred_at INTEGER NOT NULL,received_at INTEGER NOT NULL,dedupe_key TEXT NOT NULL,body_pruned_at INTEGER,snapshot_ref TEXT,UNIQUE(stream_id,source_epoch,native_event_id,event_version));
CREATE INDEX IF NOT EXISTS idx_events_dedupe ON events(dedupe_key,occurred_at);
CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);
CREATE TABLE IF NOT EXISTS digests (id TEXT PRIMARY KEY,created_at INTEGER NOT NULL,app_id TEXT NOT NULL,app_label TEXT NOT NULL,thread_hint TEXT,
  category TEXT NOT NULL,disposition TEXT NOT NULL,urgency TEXT NOT NULL,digest TEXT NOT NULL,event_ids_json TEXT NOT NULL,situation_key TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_digests_created ON digests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_digests_situation ON digests(situation_key,created_at DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS digests_fts USING fts5(digest_id UNINDEXED,digest,app_label,thread_hint,category,tokenize='trigram');
PRAGMA user_version=1;COMMIT;`);
  }
  if (cur < 2) {
    db.exec(`BEGIN;${addCol("events", "snapshot_ref")}
CREATE TABLE IF NOT EXISTS ha_sentinel_state (entity_id TEXT PRIMARY KEY,unavailable_since INTEGER,offline_alerted_at INTEGER,low_battery_alerted_at INTEGER,door_open_since INTEGER,last_camera_triage_at INTEGER,updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ha_automation_backups (id TEXT PRIMARY KEY,automation_id TEXT NOT NULL,alias TEXT NOT NULL,previous_config_json TEXT,applied_config_json TEXT NOT NULL,created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_ha_auto_backups_created ON ha_automation_backups(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ha_auto_backups_auto_id ON ha_automation_backups(automation_id,created_at DESC);
PRAGMA user_version=2;COMMIT;`);
  }
  if (cur < 3) {
    db.exec(`BEGIN;${addCol("events", "direction")}${addCol("events", "message_meta_json")}${addCol("digests", "driver_id")}${addCol("digests", "direction")}
CREATE INDEX IF NOT EXISTS idx_events_native ON events(stream_id,native_event_id);
CREATE TABLE IF NOT EXISTS lark_sync_cursors (account_key TEXT NOT NULL,channel TEXT NOT NULL,record_json TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(account_key,channel));
PRAGMA user_version=3;COMMIT;`);
  }
  if (cur < 4) {
    db.exec(`BEGIN;
CREATE TABLE IF NOT EXISTS assistant_dispatch (digest_id TEXT PRIMARY KEY REFERENCES digests(id) ON DELETE CASCADE,
  decision_json TEXT NOT NULL, recognized_at INTEGER NOT NULL, settled_at INTEGER, outcome TEXT);
CREATE INDEX IF NOT EXISTS idx_assistant_dispatch_pending ON assistant_dispatch(recognized_at) WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_assistant_native_version ON events(driver_id,app_id,native_event_id,event_version);
PRAGMA user_version=4;COMMIT;`);
  }
  if (cur < 5) {
    db.exec(`BEGIN;
ALTER TABLE events ADD COLUMN batch_id TEXT;
ALTER TABLE events ADD COLUMN sorter_pending INTEGER NOT NULL DEFAULT 1;
ALTER TABLE events ADD COLUMN pending_rules_json TEXT;
ALTER TABLE events ADD COLUMN deleted_at INTEGER;
ALTER TABLE events ADD COLUMN snapshot_version TEXT;
ALTER TABLE assistant_dispatch ADD COLUMN recipients_json TEXT;
ALTER TABLE assistant_dispatch ADD COLUMN attempts_json TEXT;
CREATE TABLE ha_snapshots (snapshot_ref TEXT PRIMARY KEY, version TEXT NOT NULL, bytes BLOB NOT NULL, camera_id TEXT);
CREATE TABLE assistant_cleanup (event_id TEXT PRIMARY KEY, orphan_ref TEXT);
CREATE INDEX idx_events_snapshot ON events(snapshot_ref) WHERE snapshot_ref IS NOT NULL;
CREATE INDEX idx_digests_app_created ON digests(app_id,created_at DESC);
UPDATE events SET snapshot_ref=NULL WHERE app_id!='home-assistant' OR driver_id!='home-assistant' OR body_pruned_at IS NOT NULL;
UPDATE events SET sorter_pending=0 WHERE body_pruned_at IS NOT NULL OR json_extract(message_meta_json,'$.deleted')=1 OR
  id IN (SELECT j.value FROM digests d, json_each(d.event_ids_json) j);
CREATE INDEX idx_events_sorter_pending ON events(received_at) WHERE sorter_pending=1;
CREATE INDEX idx_assistant_history ON assistant_dispatch(recognized_at DESC);
INSERT OR IGNORE INTO assistant_dispatch(digest_id,decision_json,recognized_at,settled_at,outcome)
  SELECT id,'{}',created_at,created_at,CASE WHEN disposition='notify_brain' THEN 'invalid' ELSE 'suppressed' END FROM digests;
PRAGMA user_version=${SCHEMA_VER};COMMIT;`);
  }
}

export class AssistantLedger {
  readonly #sqlite: SqliteDb;
  readonly #rawTtlMs?: number;
  readonly #queue = new SerialQueue();
  readonly #deletions = new SerialQueue();
  readonly #inBarrier = new AsyncLocalStorage<boolean>();
  readonly #barrierWaiters: Array<{ kind: "read" | "write"; wake: () => void }> = [];
  readonly #snapshots: HaSnapshotArchive;
  #activeBarriers = 0;
  #activeWriter = false;
  #closed = false;
  #onWrite?: () => void;
  #onEventsDeleted?: DeletionHook;
  #historyAccess?: () => Promise<(appId: string) => boolean>;

  constructor(opts: { stateDir: string; fileName?: string; rawBodyTtlMs?: number }) {
    const dbPath = path.join(path.resolve(opts.stateDir), opts.fileName ?? "assistant.sqlite");
    this.#snapshots = new HaSnapshotArchive(opts.stateDir);
    if (opts.rawBodyTtlMs !== undefined && Number.isFinite(opts.rawBodyTtlMs) && opts.rawBodyTtlMs > 0) this.#rawTtlMs = opts.rawBodyTtlMs;
    this.#sqlite = new SqliteDb({
      filePath: dbPath, busyTimeoutMs: 5000, wal: true, foreignKeys: true, secureDelete: true,
      mode: 0o600, dirMode: 0o700, onOpen: (db) => {
        migrateLedger(db, dbPath);
        this.#snapshots.migrate(db);
      },
    });
  }

  get dbPath(): string { return this.#sqlite.filePath; }
  setOnWrite(hook: (() => void) | undefined) { this.#onWrite = hook; }
  setOnEventsDeleted(hook: DeletionHook | undefined) { this.#onEventsDeleted = hook; }
  stageHaSnapshot(bytes: Buffer, mime: HaImageMime, cameraId?: string) {
    if (this.#closed) throw new Error("Assistant ledger is closed");
    return this.#snapshots.stage(bytes, mime, cameraId);
  }
  haSnapshotCamera(ref: string) {
    if (!this.#closed && isHaSnapshotRef(ref)) return optStr(this.#get("SELECT camera_id FROM ha_snapshots WHERE snapshot_ref=?", ref)?.camera_id);
  }
  readHaSnapshot(ref: string) {
    if (!this.#closed && isHaSnapshotRef(ref)) return this.#snapshots.read(this.#sqlite.db, ref);
  }
  setHistoryAccess(check: (() => Promise<(appId: string) => boolean>) | undefined) { this.#historyAccess = check; }
  #exists() { return this.#sqlite.isOpen || fs.existsSync(this.#sqlite.filePath); }
  #all(sql: string, ...p: SQLInputValue[]) { return this.#sqlite.prepare(sql).all(...p) as Row[]; }
  #get(sql: string, ...p: SQLInputValue[]) { return this.#sqlite.prepare(sql).get(...p) as Row | undefined; }
  #exec(sql: string, ...p: SQLInputValue[]) { return Number(this.#sqlite.prepare(sql).run(...p).changes); }
  #run<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.#closed ? Promise.reject(new Error("Assistant ledger is closed")) : this.#queue.run(fn);
  }
  #write<T>(fn: () => T): Promise<T> {
    return this.#run(() => {
      const out = fn();
      this.#onWrite?.();
      return out;
    });
  }
  #pumpBarrier() {
    if (this.#activeWriter) return;
    while (this.#barrierWaiters.length > 0) {
      const head = this.#barrierWaiters[0]!;
      if (head.kind === "write") {
        if (this.#activeBarriers > 0) return;
        this.#barrierWaiters.shift();
        this.#activeWriter = true;
        head.wake();
        return;
      }
      this.#barrierWaiters.shift();
      this.#activeBarriers++;
      head.wake();
    }
  }
  async #withWriteBarrier<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#closed) throw new Error("Assistant ledger is closed");
    if (!this.#activeWriter && this.#activeBarriers === 0 && this.#barrierWaiters.length === 0) this.#activeWriter = true;
    else await new Promise<void>((resolve) => { this.#barrierWaiters.push({ kind: "write", wake: resolve }); });
    try { return await fn(); }
    finally { this.#activeWriter = false; this.#pumpBarrier(); }
  }
  async withVerificationBarrier<T>(fn: () => T | Promise<T>): Promise<T> {
    if (this.#closed) throw new Error("Assistant ledger is closed");
    const nested = Boolean(this.#inBarrier.getStore());
    if (nested || (!this.#activeWriter && this.#barrierWaiters.length === 0)) this.#activeBarriers++;
    else await new Promise<void>((resolve) => { this.#barrierWaiters.push({ kind: "read", wake: resolve }); });
    try { return await (nested ? fn() : this.#inBarrier.run(true, () => fn())); }
    finally { if (--this.#activeBarriers === 0) this.#pumpBarrier(); }
  }
  backupTo(destPath: string): Promise<boolean> {
    return this.#run(async () => (this.#exists() ? (await this.#sqlite.backupTo(destPath, { rate: 256 }), true) : false));
  }

  #queueDeletion(id: string, ref: unknown) {
    const orphan = isHaSnapshotRef(ref) && this.#exec(`DELETE FROM ha_snapshots WHERE snapshot_ref=?
      AND NOT EXISTS (SELECT 1 FROM events WHERE snapshot_ref=?)`, ref, ref);
    this.#exec("INSERT OR IGNORE INTO assistant_cleanup(event_id,orphan_ref) VALUES(?,?)", id, orphan ? ref : null);
  }
  // Derived data lives in other stores. Run its erasure outside the ledger
  // lock and retain the request until all consumers have acknowledged it.
  flushDeletedEvents() {
    return this.#deletions.run(async () => {
      const hook = this.#onEventsDeleted;
      if (!hook || !this.#exists()) return;
      while (!this.#closed) {
        const pending = await this.#run(() => this.#all("SELECT event_id,orphan_ref FROM assistant_cleanup ORDER BY rowid LIMIT 256"));
        if (!pending.length) return;
        const ids = pending.map((row) => String(row.event_id));
        const refs = pending.map((row) => row.orphan_ref).filter(isHaSnapshotRef);
        if (refs.length) await hook(ids, refs);
        else await hook(ids);
        await this.#write(() => this.#exec("DELETE FROM assistant_cleanup WHERE event_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids)));
      }
    });
  }

  async ingestBatch(envId: string, batch: ConnectorEventBatch, redact: (v: string) => string, now = Date.now()) {
    const withdrawn = new Set<string>(), imported = new Map<string, string>();
    const runIngest = <T>(fn: () => T) => (batch.events.some((e) => Boolean(e.messageMeta?.deleted)) ? this.#withWriteBarrier(() => this.#run(fn)) : this.#run(fn));
    const outcome = await runIngest(() => {
      const { streamId, sourceEpoch, driverId, batchId } = batch, inserted: StoredAssistantEvent[] = [];
      const clip = (v: string | undefined, n: number) => (v !== undefined ? redact(v).slice(0, n) : undefined);
      let deduplicatedCount = 0;
      this.#sqlite.transaction((db) => {
        const chkEx = db.prepare("SELECT id FROM events WHERE stream_id=? AND source_epoch=? AND native_event_id=? AND event_version=? LIMIT 1");
        const accountStream = driverId === "lark-cli" && /(?:^|:)lark-account:[a-f0-9]{64}$/.test(streamId);
        const keyColumn = accountStream ? "stream_id" : "app_id";
        const exact = db.prepare("SELECT 1 FROM events WHERE driver_id=? AND " + keyColumn + "=? AND native_event_id=? AND event_version=? LIMIT 1");
        const chkCr = db.prepare("SELECT id,env_id FROM events WHERE dedupe_key=? AND occurred_at BETWEEN ? AND ? LIMIT 1");
        const insEv = db.prepare(INS_EVENT);
        const recalled = db.prepare("SELECT 1 FROM events WHERE driver_id=? AND " + keyColumn + "=? AND native_event_id=? AND json_extract(message_meta_json,'$.deleted')=1 LIMIT 1");
        const findPrior = db.prepare("SELECT id,message_meta_json,snapshot_ref FROM events WHERE stream_id=? AND native_event_id=? AND id!=? AND deleted_at IS NULL");
        const findSourcePrior = db.prepare("SELECT id,message_meta_json,snapshot_ref FROM events WHERE driver_id=? AND " + keyColumn + "=? AND native_event_id=? AND id!=? AND deleted_at IS NULL");
        const withdraw = db.prepare("UPDATE assistant_dispatch SET decision_json='{}',recipients_json=NULL,attempts_json=NULL,settled_at=?,outcome='invalid' WHERE digest_id=?");
        const markRec = db.prepare("UPDATE events SET body=?,title='',subtitle=NULL,snapshot_ref=NULL,snapshot_version=NULL,message_meta_json=?,sorter_pending=0,pending_rules_json=NULL WHERE id=?");
        const findDig = db.prepare("SELECT id,app_label,thread_hint,category,event_ids_json FROM digests WHERE event_ids_json LIKE ?");
        const updDig = db.prepare("UPDATE digests SET digest=? WHERE id=?");
        const delFts = db.prepare("DELETE FROM digests_fts WHERE digest_id=?"), insFts = db.prepare(INS_FTS);

        for (const raw of batch.events) {
          const source = accountStream ? streamId : raw.appId;
          const canonical = driverId === "lark-cli" || driverId === "home-assistant";
          if (chkEx.get(streamId, sourceEpoch, raw.nativeEventId, raw.eventVersion) ||
            (canonical && (exact.get(driverId, source, raw.nativeEventId, raw.eventVersion) ||
              !raw.messageMeta?.deleted && recalled.get(driverId, source, raw.nativeEventId)))) {
            deduplicatedCount++;
            continue;
          }
          const direction = parseDir(raw.direction), messageMeta = raw.messageMeta ? sanitizeMeta(raw.messageMeta) : undefined;
          const sensitive = isOneTimeCodeText([raw.title, raw.subtitle, raw.body, raw.sender, raw.threadHint].join("\n"));
          const hidden = messageMeta?.deleted || sensitive;
          const title = hidden ? "" : redact(raw.title);
          const body = messageMeta?.deleted ? "[消息已撤回]" : hidden ? "[敏感内容已隐藏]" : redact(raw.body);
          const subtitle = hidden ? undefined : clip(raw.subtitle, 1_000);
          const sender = sensitive ? undefined : clip(raw.sender, 256), threadHint = sensitive ? undefined : clip(raw.threadHint, 256);
          const appLabel = redact(raw.appLabel || raw.appId).slice(0, 200);
          const snapshotRef = !hidden && driverId === "home-assistant" && raw.appId === driverId && isHaSnapshotRef(raw.snapshotRef)
            ? raw.snapshotRef : undefined;
          const dedupeKey = computeDedupeKey({ ...raw, title, subtitle, body, sender, threadHint });
          const win = normDedupe(body).length <= SHORT_MAX ? SHORT_DEDUPE_MS : DEDUPE_MS;
          const cross = chkCr.get(dedupeKey, raw.occurredAt - win, raw.occurredAt + win) as Row | undefined;
          if (!canonical && cross?.id && cross.env_id !== envId) {
            deduplicatedCount++;
            continue;
          }

          const id = `evt-${randomUUID()}`;
          const changed = Number(insEv.run(
            id, envId, driverId, streamId, sourceEpoch, raw.nativeEventId, raw.eventVersion, raw.appId, appLabel,
            threadHint ?? null, sender ?? null, title, subtitle ?? null, body, raw.occurredAt, now,
            snapshotRef ?? null, direction ?? null, messageMeta ? JSON.stringify(messageMeta) : null, dedupeKey, batchId, messageMeta?.deleted ? 0 : 1,
          ).changes);
          if (!changed) {
            deduplicatedCount++;
            continue;
          }
          const snapshotVersion = snapshotRef && this.#snapshots.archive(db, snapshotRef, imported);
          if (snapshotVersion) db.prepare("UPDATE events SET snapshot_version=? WHERE id=?").run(snapshotVersion, id);
          if (messageMeta?.deleted) {
            const previous = canonical ? findSourcePrior.all(driverId, source, raw.nativeEventId, id) : findPrior.all(streamId, raw.nativeEventId, id);
            for (const prior of previous as Row[]) {
              const pid = optStr(prior.id);
              if (!pid) continue;
              withdrawn.add(pid);
              markRec.run("[消息已撤回]", JSON.stringify({ ...(parseMeta(prior.message_meta_json) ?? {}), ...messageMeta, deleted: true }), pid);
              this.#queueDeletion(pid, prior.snapshot_ref);
              for (const d of findDig.all(`%"${pid}"%`) as Row[]) {
                if (!parseIds(d.event_ids_json).includes(pid)) continue;
                const did = String(d.id ?? ""), scrubbed = `[${appLabel}] ${title || sender || "消息"}：已撤回一条消息`.slice(0, 200);
                updDig.run(scrubbed, did);
                withdraw.run(now, did);
                delFts.run(did);
                insFts.run(did, scrubbed, String(d.app_label ?? appLabel), String(d.thread_hint ?? ""), String(d.category ?? "message"));
              }
            }
          }
          inserted.push(compact({
            id, envId, driverId, streamId, sourceEpoch, batchId, nativeEventId: raw.nativeEventId, eventVersion: raw.eventVersion,
            appId: raw.appId, appLabel, threadHint, sender, title, subtitle, body, occurredAt: raw.occurredAt,
            receivedAt: now, snapshotRef, snapshotVersion, snapshotMissing: snapshotRef && !snapshotVersion ? true : undefined, direction, messageMeta,
          }));
        }
      });
      if (inserted.length) this.#onWrite?.();
      this.#snapshots.finishImport(imported);
      // Preserve connector cursor accounting without re-enqueueing a revision
      // recalled later in the same source batch.
      for (const e of inserted) if (withdrawn.has(e.id)) {
        e.title = ""; e.body = "[消息已撤回]"; e.messageMeta = { ...e.messageMeta, deleted: true };
        delete e.subtitle; delete e.snapshotRef; delete e.snapshotVersion; delete e.snapshotMissing;
      }
      return { inserted, deduplicatedCount };
    }).finally(() => {
      if (batch.driverId === "home-assistant") for (const ev of batch.events) if (ev.snapshotRef) this.#snapshots.discard(ev.snapshotRef);
    });
    if (withdrawn.size) await this.flushDeletedEvents();
    return outcome;
  }

  #unavailable(ids: readonly string[]) {
    return new Set(this.#all(`SELECT id FROM events WHERE id IN (SELECT value FROM json_each(?))
      AND (body_pruned_at IS NOT NULL OR deleted_at IS NOT NULL OR json_extract(message_meta_json,'$.deleted')=1)`, JSON.stringify(ids)).map((row) => String(row.id)));
  }
  unavailableEventIds(ids: readonly string[]) {
    return this.#run(() => this.#exists() ? this.#unavailable(ids) : new Set<string>());
  }
  eventsAvailable(ids: readonly string[]) {
    return this.#run(() => !this.#exists() || !this.#unavailable(ids).size);
  }
  /** An edit, recall, follow-up or reply in this same conversation invalidates a time-critical alert. */
  verifyCurrentUrgencyEvent(ev: StoredAssistantEvent) {
    return this.#run(() => {
      if (!this.#exists() || this.#unavailable([ev.id]).size) return false;
      const latest = this.#get(`SELECT id,event_version FROM events WHERE driver_id=? AND stream_id=?
        AND (native_event_id=? OR thread_hint=?) AND received_at>=? ORDER BY received_at DESC,rowid DESC LIMIT 1`,
      ev.driverId, ev.streamId, ev.nativeEventId, ev.messageMeta?.chatId || ev.threadHint || null, ev.receivedAt);
      return latest?.id === ev.id && latest.event_version === ev.eventVersion;
    });
  }
  verifySourceEvents(ids: readonly string[], versions?: Readonly<Record<string, string>>) {
    return this.#run(() => {
      if (!ids.length || !this.#exists()) return true;
      const hasAnyRow = Boolean(this.#get("SELECT 1 FROM events LIMIT 1"));
      if (!hasAnyRow) return true;
      const rows = this.#all(
        `SELECT id, event_version, deleted_at, body_pruned_at, json_extract(message_meta_json,'$.deleted') AS msg_deleted
         FROM events WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(ids),
      );
      const byId = new Map(rows.map((r) => [String(r.id), r]));
      return ids.every((id) => {
        const row = byId.get(id);
        if (!row) return false;
        if (row.deleted_at != null || row.body_pruned_at != null || Number(row.msg_deleted) === 1) return false;
        if (versions?.[id] && String(row.event_version ?? "") !== versions[id]) return false;
        return true;
      });
    });
  }

  /** Live outgoing reply recheck (pre-classify, pre-deliver, pre-confirm).
   * Distinguishes having replied at all (`replied`) from settling all promised follow-up obligations (`settled`). */
  inspectOutgoingResolution(
    input: {
      events?: readonly StoredAssistantEvent[];
      eventIds?: readonly string[];
      sourceApp?: string;
      situationKey?: string;
      title?: string;
      matter?: AssistantMatterIdentity;
      minOccurredAt?: number;
      minReceivedAt?: number;
    },
  ): Promise<OutgoingResolutionCheck> {
    return this.#run(() => {
      if (!this.#exists()) return { replied: false, settled: false };
      let incoming = input.events ? [...input.events] : [];
      if (!incoming.length && input.eventIds?.length) {
        const ids = [...new Set(input.eventIds.filter(Boolean))].slice(0, 20);
        if (ids.length) {
          incoming = this.#all(
            `SELECT * FROM events WHERE deleted_at IS NULL AND id IN (${ids.map(() => "?").join(",")}) ORDER BY ${EVENT_ORDER_SQL}`,
            ...ids,
          ).map((r) => mapEvent(r, (v) => v));
        }
      }
      const inOnly = incoming.filter((e) => e.direction !== "outgoing");
      const sample = inOnly.at(-1) ?? incoming.at(-1);
      const sourceApp = input.sourceApp ?? sample?.appId;
      if (!sourceApp || sourceApp === "home-assistant") return { replied: false, settled: false };
      const matter = input.matter ?? (inOnly.length ? buildAssistantMatterIdentity(inOnly) : undefined);
      const situationKey = input.situationKey ?? (sample && inOnly.length ? deriveMatterSituationKey(sample, inOnly) : undefined);
      const minOccurredAt = input.minOccurredAt ?? (inOnly.length ? Math.min(...inOnly.map((e) => e.occurredAt)) : undefined);
      const sinceAt = minOccurredAt ?? (Date.now() - 24 * 3_600_000);
      const sqlFilter = buildOutgoingSqlFilter({ sourceApp, matter, situationKey });
      const outgoing: StoredAssistantEvent[] = [];
      const pageSize = 250;
      for (let offset = 0; offset < 5_000; offset += pageSize) {
        const rows = this.#all(
          `SELECT * FROM events WHERE direction='outgoing' AND deleted_at IS NULL
            AND coalesce(json_extract(message_meta_json,'$.deleted'),0)!=1
            AND coalesce(json_extract(message_meta_json,'$.backfill'),0)!=1
            AND ${sqlFilter.clause}
            AND occurred_at>=? ${input.minReceivedAt !== undefined ? "AND received_at>=?" : ""}
            ORDER BY ${EVENT_ORDER_SQL} LIMIT ? OFFSET ?`,
          ...sqlFilter.params,
          sinceAt,
          ...(input.minReceivedAt !== undefined ? [input.minReceivedAt] : []),
          pageSize,
          offset,
        );
        for (const r of rows) outgoing.push(mapEvent(r, (v) => v));
        if (rows.length < pageSize) break;
      }
      if (!outgoing.length) return { replied: false, settled: false };
      return evaluateOutgoingResolution({
        inOnly,
        outgoing,
        sourceApp,
        situationKey,
        title: input.title ?? sample?.title,
        matter,
        minOccurredAt,
      });
    });
  }

  recordDigest(i: Omit<StoredAssistantDigest, "id">, redact: (v: string) => string, decision?: AssistantDispatch): Promise<StoredAssistantDigest> {
    return this.#write(() => {
      const id = `dig-${randomUUID()}`, digest = redact(i.digest).slice(0, 400);
      const threadHint = i.threadHint ? redact(i.threadHint).slice(0, 256) : undefined;
      const category = i.category.slice(0, 64), situationKey = redact(i.situationKey).slice(0, 160);
      this.#sqlite.transaction((db) => {
        if (this.#unavailable(i.eventIds).size) throw new Error("assistant_event_withdrawn");
        db.prepare(INS_DIGEST).run(
          id, i.createdAt, i.appId, i.appLabel, threadHint ?? null, category,
          i.disposition, i.urgency, digest, JSON.stringify(i.eventIds), situationKey, i.driverId ?? null, i.direction ?? null,
        );
        db.prepare(INS_FTS).run(id, digest, i.appLabel, threadHint ?? "", category);
        const now = Date.now(), pending = decision?.pendingRuleVersions;
        const audit = decision ? compact({ ...decision, title: redact(decision.title).slice(0, 120),
          ruleEvidence: decision.ruleEvidence && Object.fromEntries(Object.entries(decision.ruleEvidence).map(([k,v]) => [k, redact(v).slice(0, 160)])),
          evidence: decision.evidence ? redact(decision.evidence).slice(0, 160) : undefined }) : {};
        const dispatch = decision && i.disposition === "notify_brain";
        const result = dispatch ? null : pending ? "unresolved" : decision?.reason === "revoked" ? "invalid" : "suppressed";
        db.prepare("INSERT INTO assistant_dispatch (digest_id,decision_json,recognized_at,settled_at,outcome) VALUES (?,?,?,?,?)")
          .run(id, JSON.stringify(audit), now, dispatch ? null : now, result);
        db.prepare("UPDATE events SET sorter_pending=?,pending_rules_json=? WHERE id IN (SELECT value FROM json_each(?))")
          .run(pending ? 1 : 0, pending ? JSON.stringify(pending) : null, JSON.stringify(i.eventIds));
      });
      return compact({ ...i, id, digest, threadHint, category, situationKey });
    });
  }

  pendingDispatches() {
    return this.#run(() => {
      if (!this.#exists()) return [];
      const pending = this.#all(`SELECT d.*,p.decision_json FROM assistant_dispatch p JOIN digests d ON d.id=p.digest_id
        WHERE p.settled_at IS NULL ORDER BY p.recognized_at LIMIT 500`);
      return pending.map((row) => {
        const digest = mapDigest(row);
        const events = this.#all(`SELECT * FROM events WHERE id IN (SELECT value FROM json_each(?))
          AND body_pruned_at IS NULL ORDER BY ${EVENT_ORDER_SQL}`, String(row.event_ids_json)).map((e) => mapEvent(e, (v) => v));
        return { digest, events, decision: JSON.parse(String(row.decision_json)) as AssistantDispatch };
      });
    });
  }

  settleDispatch(ids: readonly string[], outcome: Exclude<SorterOutcome, "pending">, recipients: readonly SorterRecipient[] = []) {
    const at = Date.now();
    return this.#write(() => this.#exec(`UPDATE assistant_dispatch SET settled_at=?,outcome=?,recipients_json=?,
      attempts_json=json_insert(coalesce(attempts_json,'[]'),'$[#]',json(?))
      WHERE digest_id IN (SELECT value FROM json_each(?)) AND settled_at IS NULL`,
      outcome === "failed" ? null : at, outcome, JSON.stringify(recipients), JSON.stringify({ at, outcome, recipients }), JSON.stringify(ids)));
  }

  sorterHistory(opts: SorterHistoryQuery = {}): Promise<SorterHistoryEntry[]> {
    return this.#run(() => {
      if (!this.#exists()) return [];
      const filters = ["p.recognized_at >= ?"], params: SQLInputValue[] = [opts.sinceMs ?? 0];
      if (opts.appIds) { filters.push("d.app_id IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(opts.appIds)); }
      if (opts.digestIds) { filters.push("d.id IN (SELECT value FROM json_each(?))"); params.push(JSON.stringify(opts.digestIds)); }
      if (opts.eventIds) {
        filters.push("EXISTS (SELECT 1 FROM json_each(d.event_ids_json) WHERE value IN (SELECT value FROM json_each(?)))");
        params.push(JSON.stringify(opts.eventIds));
      }
      const rows = this.#all(`SELECT d.*,p.* FROM assistant_dispatch p JOIN digests d ON d.id=p.digest_id
        WHERE ${filters.join(" AND ")} ORDER BY p.recognized_at DESC,p.rowid DESC LIMIT ?`, ...params, Math.max(1, Math.min(opts.limit ?? 60, 200)));
      return rows.map((row) => {
        const digest = mapDigest(row), recognizedAt = Number(row.recognized_at);
        const events = this.#all(`SELECT * FROM events WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
          ORDER BY ${EVENT_ORDER_SQL}`, String(row.event_ids_json)).map((e) => mapEvent(e, (v) => v));
        const saved = JSON.parse(String(row.decision_json)) as Partial<AssistantDispatch>;
        const decision: AssistantDispatch = saved.startedAt !== undefined ? saved as AssistantDispatch :
          { startedAt: recognizedAt, suggested: "remind", title: "", reason: "decision_missing" };
        return compact({ digest, events, decision, recognizedAt, settledAt: optNum(row.settled_at),
          attempts: row.attempts_json ? JSON.parse(String(row.attempts_json)) as SorterHistoryEntry["attempts"] : undefined,
          outcome: (row.outcome ?? "pending") as SorterOutcome, recipients: JSON.parse(String(row.recipients_json ?? "[]")) as SorterRecipient[] });
      });
    });
  }

  #allowedApps(allow: (appId: string) => boolean) {
    return JSON.stringify(this.#all("SELECT DISTINCT app_id FROM digests").map((r) => String(r.app_id)).filter(allow));
  }
  async recentDigests(opts: { sinceMs?: number; limit?: number; includeNoise?: boolean } = {}) {
    const allow = await this.#historyAccess?.();
    return this.#run(() => {
      const limit = Math.max(1, Math.min(200, opts.limit ?? 60));
      const scope = allow ? "AND app_id IN (SELECT value FROM json_each(?))" : "";
      const rows = this.#all(`SELECT * FROM digests WHERE created_at>=? ${opts.includeNoise ? "" : "AND disposition!='noise'"} ${scope}
        ORDER BY created_at DESC LIMIT ?`, opts.sinceMs ?? 0, ...allow ? [this.#allowedApps(allow)] : [], limit + 1);
      return { items: rows.slice(0, limit).map(mapDigest), truncated: rows.length > limit };
    });
  }

  async searchDigests(opts: { query?: string; appId?: string; sinceMs?: number; limit?: number; foldShadowedNotifications?: boolean; localKind?: "messages" | "mail" } = {}) {
    const allow = await this.#historyAccess?.();
    return this.#run(() => {
      if (opts.localKind && (!allow || !this.#exists())) return [];
      const limit = Math.max(1, Math.min(50, opts.limit ?? 20)), fold = opts.foldShadowedNotifications !== false;
      const fetchLimit = fold ? Math.min(100, limit * 2) : limit, sinceMs = opts.sinceMs ?? 0;
      const rawQuery = opts.query?.trim() ?? "", appFilter = opts.appId?.trim() || undefined;
      const terms = rawQuery ? rawQuery.split(/\s+/).filter(Boolean).slice(0, 6) : [];
      const fts = terms.length && terms.every((t) => t.length >= 3)
        ? rawQuery.split(/\s+/).map((p) => p.replace(/"/g, "").trim()).filter((p) => p.length >= 3).map((t) => `"${t}"`).join(" AND ") : "";
      const af = appFilter ? buildDigestAppFilterSql(appFilter, fts ? "d" : undefined) : undefined;
      const where: string[] = [], params: SQLInputValue[] = [], tsCol = fts ? "d.created_at" : "created_at";
      const add = (cond: string, ...vals: SQLInputValue[]) => {
        where.push(cond);
        params.push(...vals);
      };
      if (fts) add("digests_fts MATCH ?", fts);
      add(`${tsCol}>=?`, sinceMs);
      if (terms.length && !fts) {
        for (const t of terms) {
          const l = t.toLowerCase();
          add("(instr(lower(digest),?)>0 OR instr(lower(app_label),?)>0 OR instr(lower(COALESCE(thread_hint,'')),?)>0 OR instr(lower(category),?)>0)", l, l, l, l);
        }
      }
      if (af) add(af.clause, ...af.params);
      if (allow) add(`${fts ? "d." : ""}app_id IN (SELECT value FROM json_each(?))`, this.#allowedApps(id =>
        allow(id) && (!opts.localKind || (opts.localKind === "messages" ? isLarkAppId(id)
          : isSparkAppId(id) || id === "spark" || id === "spark-mail"))));
      const from = fts ? "digests_fts f JOIN digests d ON d.id=f.digest_id" : "digests";
      const alias = fts ? "d" : "digests";
      if (opts.localKind === "messages") add(`NOT EXISTS (SELECT 1 FROM json_each(${alias}.event_ids_json) j
        JOIN events e ON e.id=j.value WHERE e.native_event_id LIKE 'lark:cal:%')`);
      const rows = this.#all(`SELECT ${alias}.*,p.outcome,json_extract(p.decision_json,'$.reason') AS reason,
        json_extract(p.decision_json,'$.evidence') AS evidence FROM ${from} LEFT JOIN assistant_dispatch p ON p.digest_id=${alias}.id
        WHERE ${where.join(" AND ")} ORDER BY ${tsCol} DESC LIMIT ?`, ...params, fetchLimit);
      const mapped = rows.map((r) => compact({ ...mapDigest(r), outcome: optStr(r.outcome), reason: optStr(r.reason), evidence: optStr(r.evidence) }));
      return fold ? foldShadowedAssistantDigests(mapped, limit) : mapped.slice(0, limit);
    });
  }

  // Calendar entries can already be synced before the sorter creates a digest.
  async localCalendarIds(input: { from: number; until: number; app?: string; query?: string; limit: number }) {
    const allow = await this.#historyAccess?.();
    return this.#run(() => {
      if (!allow || !this.#exists()) return [];
      const ids = this.#all("SELECT DISTINCT app_id FROM events WHERE driver_id='lark-cli' AND app_id LIKE 'lark:%'")
        .map(r => String(r.app_id)).filter(id => allow(id) && (!input.app || input.app === "lark" || id === input.app));
      if (!ids.length) return [];
      return this.#all(`WITH ranked AS (
        SELECT id, title, occurred_at, deleted_at, row_number() OVER (
          PARTITION BY app_id, native_event_id ORDER BY received_at DESC, rowid DESC) AS rn
        FROM events WHERE driver_id='lark-cli' AND app_id IN (SELECT value FROM json_each(?))
          AND native_event_id LIKE 'lark:cal:%')
        SELECT id FROM ranked WHERE rn=1 AND deleted_at IS NULL AND occurred_at>=? AND occurred_at<?
          AND instr(lower(title),lower(?))>0 ORDER BY occurred_at,id LIMIT ?`,
        JSON.stringify(ids), input.from, input.until, input.query ?? "", input.limit).map(r => String(r.id));
    });
  }
  async readEventsByIds(eventIds: readonly string[], redact: (v: string) => string, localLarkOnly = false) {
    const allow = await this.#historyAccess?.();
    return this.#run(() => {
      if (localLarkOnly && (!allow || !this.#exists())) return [];
      const ids = [...new Set(eventIds.map((id) => id.trim()).filter(Boolean))].slice(0, 20);
      if (!ids.length) return [];
      const filter = `deleted_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`;
      const approved = localLarkOnly && allow ? this.#all(`SELECT id, app_id FROM events WHERE ${filter}`, ...ids)
        .filter(r => isLarkAppId(String(r.app_id)) && allow(String(r.app_id))).map(r => String(r.id)) : ids;
      if (!approved.length) return [];
      return this.#all(`SELECT * FROM events WHERE deleted_at IS NULL AND id IN (${approved.map(() => "?").join(",")}) ORDER BY ${EVENT_ORDER_SQL}`, ...approved)
        .filter((r) => !allow || allow(String(r.app_id))).map((r) => mapEvent(r, redact));
    });
  }

  listUndigestedEvents(opts: { sinceMs?: number; limit?: number } = {}) {
    return this.#run(() => {
      if (!this.#exists()) return [];
      const sinceMs = opts.sinceMs ?? Date.now() - 24 * 3_600_000, limit = Math.max(1, Math.min(200, opts.limit ?? 100));
      const rows = this.#all(`SELECT * FROM events WHERE received_at>=? AND body_pruned_at IS NULL
        AND sorter_pending=1
        ORDER BY ${EVENT_ORDER_SQL} LIMIT ?`, sinceMs, limit);
      return rows.map((r) => mapEvent(r, (v) => v));
    });
  }

  hasPendingSemantic(ev: StoredAssistantEvent) {
    return this.#run(() => this.#exists() && !!this.#get(`SELECT 1 FROM events WHERE sorter_pending=1 AND app_id=?
      AND received_at>=? AND pending_rules_json IS NOT NULL AND pending_rules_json!='{}'
      AND coalesce(json_extract(message_meta_json,'$.chatId'),thread_hint,id)=? LIMIT 1`,
    ev.appId, Date.now() - 86_400_000, ev.messageMeta?.chatId || ev.threadHint || ev.id));
  }

  getLarkSyncCursor(accountKey: string, channel: "im" | "calendar"): Promise<LarkSyncCursorRecord | undefined> {
    return this.#run(() => {
      if (!this.#exists()) return undefined;
      const raw = optStr(this.#get("SELECT record_json FROM lark_sync_cursors WHERE account_key=? AND channel=? LIMIT 1", accountKey, channel)?.record_json);
      if (!raw) return undefined;
      try {
        const p = JSON.parse(raw);
        return isRecord(p) ? (p as unknown as LarkSyncCursorRecord) : undefined;
      } catch { return undefined; }
    });
  }
  saveLarkSyncCursor = (r: LarkSyncCursorRecord) =>
    this.#write(() => { this.#exec("INSERT OR REPLACE INTO lark_sync_cursors VALUES (?,?,?,?)", r.accountKey, r.channel, JSON.stringify(r), r.updatedAt); });
  larkCursorStore = (): LarkSyncCursorStore => ({
    get: (k, c) => this.getLarkSyncCursor(k, c), save: (r) => this.saveLarkSyncCursor(r),
    inspectEvents: (profiles, since, until) => this.#run(() => {
      const apps = profiles.map((p) => `lark:${p}`), filter = `driver_id='lark-cli' AND app_id IN (${apps.map(() => "?").join(",")})`;
      // The ledger appends a unique event for every newly observed revision,
      // including late edits and recalls with an old source timestamp.
      const last = this.#get(`SELECT id FROM events WHERE ${filter} ORDER BY rowid DESC LIMIT 1`, ...apps);
      if (!last) return { pending: false, due: false };
      const pending = this.#get(`SELECT 1 FROM events WHERE ${filter} AND body_pruned_at IS NULL
        AND sorter_pending=1 LIMIT 1`, ...apps) ||
        this.#get(`SELECT 1 FROM assistant_dispatch p JOIN digests d ON d.id=p.digest_id
          WHERE p.settled_at IS NULL AND ${filter} LIMIT 1`, ...apps);
      const due = this.#get(`SELECT 1 FROM events WHERE ${filter} AND native_event_id LIKE 'lark:cal:%'
        AND occurred_at>? AND occurred_at<=? LIMIT 1`, ...apps, since, until);
      return { lastId: String(last.id), pending: Boolean(pending), due: Boolean(due) };
    }),
  });
  getAllHaSentinelStates = () => this.#run(() => this.#all("SELECT * FROM ha_sentinel_state").map(mapSentinel));
  upsertHaSentinelState = (s: HaSentinelStateRow) =>
    this.#write(() => this.#exec("INSERT OR REPLACE INTO ha_sentinel_state VALUES (?,?,?,?,?,?,?)",
      s.entityId, s.unavailableSince ?? null, s.offlineAlertedAt ?? null, s.lowBatteryAlertedAt ?? null, s.doorOpenSince ?? null, s.lastCameraTriageAt ?? null, s.updatedAt));

  recordHaAutomationBackup(i: { automationId: string; alias: string; previousConfigJson?: string; appliedConfigJson: string; now?: number }): Promise<HaAutomationBackupRow> {
    return this.#write(() => {
      const id = `habak-${randomUUID().slice(0, 12)}`, alias = i.alias.slice(0, 200), createdAt = i.now ?? Date.now();
      this.#sqlite.transaction((db) => {
        db.prepare("INSERT INTO ha_automation_backups VALUES (?,?,?,?,?,?)").run(id, i.automationId, alias, i.previousConfigJson ?? null, i.appliedConfigJson, createdAt);
        db.prepare("DELETE FROM ha_automation_backups WHERE id NOT IN (SELECT id FROM ha_automation_backups ORDER BY created_at DESC LIMIT ?)").run(MAX_BACKUPS);
      });
      return compact({ id, automationId: i.automationId, alias, previousConfigJson: i.previousConfigJson, appliedConfigJson: i.appliedConfigJson, createdAt });
    });
  }
  getHaAutomationBackup(opts: { backupId?: string; automationId?: string } = {}) {
    return this.#run(() => {
      const [w, p] = opts.backupId ? ["WHERE id=?", [opts.backupId]] : opts.automationId ? ["WHERE automation_id=?", [opts.automationId]] : ["", []];
      const row = this.#get(`SELECT * FROM ha_automation_backups ${w} ORDER BY created_at DESC LIMIT 1`, ...p);
      return row ? mapBackup(row) : undefined;
    });
  }
  countDigestsSince(sinceMs: number) {
    return this.#run(() => Number(this.#get("SELECT COUNT(*) AS cnt FROM digests WHERE created_at>=?", sinceMs)?.cnt ?? 0));
  }
  hasAnyRecords() { return this.#run(() => this.#exists() && Boolean(this.#get("SELECT 1 FROM digests LIMIT 1"))); }
  async deleteEvents(eventIds: readonly string[]) {
    if (!eventIds.length) return 0;
    const erased = await this.#withWriteBarrier(() => this.#write(() => this.#sqlite.transaction(() => {
      const rows = this.#all("SELECT id,snapshot_ref FROM events WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL", JSON.stringify(eventIds));
      const ids = rows.map((e) => String(e.id));
      if (!ids.length) return ids;
      const keys = JSON.stringify(ids);
      const digests = this.#all(`SELECT DISTINCT d.id FROM digests d,json_each(d.event_ids_json) j
        WHERE j.value IN (SELECT value FROM json_each(?))`, keys).map((d) => String(d.id));
      this.#exec("DELETE FROM digests_fts WHERE digest_id IN (SELECT value FROM json_each(?))", JSON.stringify(digests));
      this.#exec("DELETE FROM digests WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(digests));
      // Keep only a source tombstone so a stale connector cannot replay this revision.
      this.#exec(`UPDATE events SET title='',body='',subtitle=NULL,sender=NULL,thread_hint=NULL,snapshot_ref=NULL,snapshot_version=NULL,
        message_meta_json=NULL,sorter_pending=0,pending_rules_json=NULL,deleted_at=? WHERE id IN (SELECT value FROM json_each(?))`, Date.now(), keys);
      for (const row of rows) this.#queueDeletion(String(row.id), row.snapshot_ref);
      return ids;
    })));
    await this.flushDeletedEvents();
    return erased.length;
  }
  async pruneExpiredBodies(now = Date.now()) {
    const ttl = this.#rawTtlMs;
    if (ttl === undefined) return 0;
    const expired = await this.#withWriteBarrier(() => this.#run(() => {
      if (!this.#exists()) return [];
      const ids = this.#sqlite.transaction(() => {
        const where = "body_pruned_at IS NULL AND deleted_at IS NULL AND received_at<?";
        const rows = this.#all(`SELECT id,snapshot_ref FROM events WHERE ${where}`, now - ttl);
        if (rows.length) this.#exec(`UPDATE events SET body='',subtitle=NULL,snapshot_ref=NULL,snapshot_version=NULL,body_pruned_at=?,
          sorter_pending=0,pending_rules_json=NULL WHERE ${where}`, now, now - ttl);
        for (const row of rows) this.#queueDeletion(String(row.id), row.snapshot_ref);
        return rows.map((e) => String(e.id));
      });
      if (ids.length) this.#onWrite?.();
      return ids;
    }));
    if (expired.length) await this.flushDeletedEvents();
    return expired.length;
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    await Promise.allSettled([this.#queue.drain(), this.#deletions.drain()]);
    this.#snapshots.close();
    try { this.#sqlite.close(); } catch { /* ignore */ }
  }
}
