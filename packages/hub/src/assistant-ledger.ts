import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { AssistantMessageDirection, AssistantMessageMeta, ConnectorEventBatch, RawConnectorEvent } from "@kulo/protocol";
import type { LarkSyncCursorRecord, LarkSyncCursorStore } from "./connectors/lark-connector.js";
import { LARK_BUNDLES, isLarkAppId } from "./assistant-state.js";
import { SerialQueue } from "./core/json-store.js";
import { SqliteDb } from "./core/sqlite-db.js";
import { compact, isRecord, readNonEmptyString } from "./core/validation.js";

export interface StoredAssistantEvent {
  id: string; envId: string; driverId: string; streamId: string; sourceEpoch: string;
  nativeEventId: string; eventVersion: string; appId: string; appLabel: string;
  threadHint?: string; sender?: string; title: string; subtitle?: string; body: string;
  occurredAt: number; receivedAt: number; snapshotRef?: string;
  direction?: AssistantMessageDirection; messageMeta?: AssistantMessageMeta;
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
  category: string; disposition: "noise" | "archive" | "notify_brain"; urgency: "low" | "normal" | "high";
  digest: string; eventIds: string[]; situationKey: string; driverId?: string; direction?: AssistantMessageDirection;
}
export type AssistantDispatch = {
  matchedRuleIds?: string[]; deterministicRuleIds?: string[]; rulesOnly?: boolean;
  ruleVersions?: Record<string, string>; suggested: "remind" | "verify"; title: string; startedAt: number;
};

type Foldable = Pick<StoredAssistantDigest, "createdAt" | "appId" | "appLabel" | "threadHint" | "driverId" | "digest" | "situationKey">;
type Row = Record<string, unknown>;

const LARK_ALIASES = new Set<string>(["飞书", "lark", "feishu", ...LARK_BUNDLES]);
const GENERIC_TOKS = new Set(["飞书", "飞书私聊", "飞书群聊", "飞书日历", "lark", "feishu", "私聊", "群聊", "消息", "通知"]);
const FOLD_MS = 180_000, SCHEMA_VER = 4, MAX_BACKUPS = 50;
const RAW_TTL = 14 * 24 * 3_600_000, DEDUPE_MS = 30_000, SHORT_DEDUPE_MS = 5_000, SHORT_MAX = 6;
const INS_FTS = "INSERT INTO digests_fts VALUES (?,?,?,?,?)";
const INS_DIGEST = "INSERT INTO digests (id,created_at,app_id,app_label,thread_hint,category,disposition,urgency,digest,event_ids_json,situation_key,driver_id,direction) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)";
const INS_EVENT = "INSERT OR IGNORE INTO events (id,env_id,driver_id,stream_id,source_epoch,native_event_id,event_version,app_id,app_label,thread_hint,sender,title,subtitle,body,occurred_at,received_at,snapshot_ref,direction,message_meta_json,dedupe_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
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
    direction: parseDir(r.direction), messageMeta: parseMeta(r.message_meta_json),
  });
};
const mapDigest = (r: Row): StoredAssistantDigest => {
  const d = String(r.disposition ?? "archive"), u = String(r.urgency ?? "low");
  return compact({
    id: String(r.id), createdAt: Number(r.created_at), appId: String(r.app_id), appLabel: String(r.app_label),
    threadHint: optStr(r.thread_hint), category: String(r.category ?? "general"),
    disposition: (d === "noise" || d === "notify_brain" ? d : "archive") as StoredAssistantDigest["disposition"],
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
PRAGMA user_version=${SCHEMA_VER};COMMIT;`);
  }
}

export class AssistantLedger {
  readonly #sqlite: SqliteDb;
  readonly #rawTtlMs: number;
  readonly #queue = new SerialQueue();
  #closed = false;
  #onWrite?: () => void;

  constructor(opts: { stateDir: string; fileName?: string; rawBodyTtlMs?: number }) {
    const dbPath = path.join(path.resolve(opts.stateDir), opts.fileName ?? "assistant.sqlite");
    this.#rawTtlMs = opts.rawBodyTtlMs ?? RAW_TTL;
    this.#sqlite = new SqliteDb({
      filePath: dbPath, busyTimeoutMs: 5000, wal: true, foreignKeys: true, secureDelete: true,
      mode: 0o600, dirMode: 0o700, onOpen: (db) => migrateLedger(db, dbPath),
    });
  }

  get dbPath(): string { return this.#sqlite.filePath; }
  setOnWrite(hook: (() => void) | undefined) { this.#onWrite = hook; }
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
  backupTo(destPath: string): Promise<boolean> {
    return this.#run(async () => (this.#exists() ? (await this.#sqlite.backupTo(destPath, { rate: 256 }), true) : false));
  }

  ingestBatch(envId: string, batch: ConnectorEventBatch, redact: (v: string) => string, now = Date.now()) {
    return this.#run(() => {
      const { streamId, sourceEpoch, driverId } = batch, inserted: StoredAssistantEvent[] = [];
      const clip = (v: string | undefined, n: number) => (v !== undefined ? redact(v).slice(0, n) : undefined);
      let deduplicatedCount = 0;
      this.#sqlite.transaction((db) => {
        const chkEx = db.prepare("SELECT id FROM events WHERE stream_id=? AND source_epoch=? AND native_event_id=? AND event_version=? LIMIT 1");
        const exact = db.prepare("SELECT 1 FROM events WHERE driver_id=? AND app_id=? AND native_event_id=? AND event_version=? LIMIT 1");
        const chkCr = db.prepare("SELECT id,env_id FROM events WHERE dedupe_key=? AND occurred_at BETWEEN ? AND ? LIMIT 1");
        const insEv = db.prepare(INS_EVENT);
        const findPrior = db.prepare("SELECT id,message_meta_json FROM events WHERE stream_id=? AND native_event_id=? AND id!=?");
        const findSourcePrior = db.prepare("SELECT id,message_meta_json FROM events WHERE driver_id=? AND app_id=? AND native_event_id=? AND id!=?");
        const withdraw = db.prepare("UPDATE assistant_dispatch SET decision_json='{}',settled_at=?,outcome='invalid' WHERE digest_id=? AND settled_at IS NULL");
        const markRec = db.prepare("UPDATE events SET body=?,message_meta_json=? WHERE id=?");
        const findDig = db.prepare("SELECT id,app_label,thread_hint,category,event_ids_json FROM digests WHERE event_ids_json LIKE ?");
        const updDig = db.prepare("UPDATE digests SET digest=? WHERE id=?");
        const delFts = db.prepare("DELETE FROM digests_fts WHERE digest_id=?"), insFts = db.prepare(INS_FTS);

        for (const raw of batch.events) {
          const canonical = driverId === "lark-cli" || driverId === "home-assistant";
          if (chkEx.get(streamId, sourceEpoch, raw.nativeEventId, raw.eventVersion) ||
            (canonical && exact.get(driverId, raw.appId, raw.nativeEventId, raw.eventVersion))) {
            deduplicatedCount++;
            continue;
          }
          const title = redact(raw.title).slice(0, 1_000), body = redact(raw.body).slice(0, 4_000);
          const subtitle = clip(raw.subtitle, 1_000), sender = clip(raw.sender, 256), threadHint = clip(raw.threadHint, 256);
          const appLabel = (raw.appLabel || raw.appId).slice(0, 200), snapshotRef = readNonEmptyString(raw.snapshotRef, 160);
          const direction = parseDir(raw.direction), messageMeta = raw.messageMeta ? sanitizeMeta(raw.messageMeta) : undefined;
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
            snapshotRef ?? null, direction ?? null, messageMeta ? JSON.stringify(messageMeta) : null, dedupeKey,
          ).changes);
          if (!changed) {
            deduplicatedCount++;
            continue;
          }
          if (messageMeta?.deleted) {
            const previous = canonical ? findSourcePrior.all(driverId, raw.appId, raw.nativeEventId, id) : findPrior.all(streamId, raw.nativeEventId, id);
            for (const prior of previous as Row[]) {
              const pid = optStr(prior.id);
              if (!pid) continue;
              markRec.run("[消息已撤回]", JSON.stringify({ ...(parseMeta(prior.message_meta_json) ?? {}), ...messageMeta, deleted: true }), pid);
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
            id, envId, driverId, streamId, sourceEpoch, nativeEventId: raw.nativeEventId, eventVersion: raw.eventVersion,
            appId: raw.appId, appLabel, threadHint, sender, title, subtitle, body, occurredAt: raw.occurredAt,
            receivedAt: now, snapshotRef, direction, messageMeta,
          }));
        }
      });
      if (inserted.length) this.#onWrite?.();
      return { inserted, deduplicatedCount };
    });
  }

  recordDigest(i: Omit<StoredAssistantDigest, "id">, redact: (v: string) => string, decision?: AssistantDispatch): Promise<StoredAssistantDigest> {
    return this.#write(() => {
      const id = `dig-${randomUUID()}`, digest = redact(i.digest).slice(0, 400);
      const threadHint = i.threadHint ? redact(i.threadHint).slice(0, 256) : undefined;
      const category = i.category.slice(0, 64), situationKey = redact(i.situationKey).slice(0, 160);
      this.#sqlite.transaction((db) => {
        db.prepare(INS_DIGEST).run(
          id, i.createdAt, i.appId, i.appLabel, threadHint ?? null, category,
          i.disposition, i.urgency, digest, JSON.stringify(i.eventIds), situationKey, i.driverId ?? null, i.direction ?? null,
        );
        db.prepare(INS_FTS).run(id, digest, i.appLabel, threadHint ?? "", category);
        if (decision && i.disposition === "notify_brain") {
          db.prepare("INSERT INTO assistant_dispatch (digest_id,decision_json,recognized_at) VALUES (?,?,?)")
            .run(id, JSON.stringify({ ...decision, title: redact(decision.title).slice(0, 120) }), Date.now());
        }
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

  settleDispatch(ids: readonly string[], outcome: "delivered" | "suppressed" | "invalid") {
    return this.#write(() => this.#exec(`UPDATE assistant_dispatch SET settled_at=?,outcome=?,decision_json='{}'
      WHERE digest_id IN (SELECT value FROM json_each(?)) AND settled_at IS NULL`, Date.now(), outcome, JSON.stringify(ids)));
  }

  recentDigests(opts: { sinceMs?: number; limit?: number; includeNoise?: boolean } = {}) {
    return this.#run(() => {
      const limit = Math.max(1, Math.min(200, opts.limit ?? 60));
      const rows = this.#all(`SELECT * FROM digests WHERE created_at>=? ${opts.includeNoise ? "" : "AND disposition!='noise'"} ORDER BY created_at DESC LIMIT ?`, opts.sinceMs ?? 0, limit + 1);
      return { items: rows.slice(0, limit).map(mapDigest), truncated: rows.length > limit };
    });
  }

  searchDigests(opts: { query?: string; appId?: string; sinceMs?: number; limit?: number; foldShadowedNotifications?: boolean } = {}) {
    return this.#run(() => {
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
      const from = fts ? "digests_fts f JOIN digests d ON d.id=f.digest_id" : "digests";
      const rows = this.#all(`SELECT ${fts ? "d.*" : "*"} FROM ${from} WHERE ${where.join(" AND ")} ORDER BY ${tsCol} DESC LIMIT ?`, ...params, fetchLimit);
      const mapped = rows.map(mapDigest);
      return fold ? foldShadowedAssistantDigests(mapped, limit) : mapped.slice(0, limit);
    });
  }

  readEventsByIds(eventIds: readonly string[], redact: (v: string) => string) {
    return this.#run(() => {
      const ids = [...new Set(eventIds.map((id) => id.trim()).filter(Boolean))].slice(0, 20);
      if (!ids.length) return [];
      return this.#all(`SELECT * FROM events WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY ${EVENT_ORDER_SQL}`, ...ids).map((r) => mapEvent(r, redact));
    });
  }

  listUndigestedEvents(opts: { sinceMs?: number; limit?: number } = {}) {
    return this.#run(() => {
      if (!this.#exists()) return [];
      const sinceMs = opts.sinceMs ?? Date.now() - 24 * 3_600_000, limit = Math.max(1, Math.min(200, opts.limit ?? 100));
      const rows = this.#all(`SELECT * FROM events WHERE received_at>=? AND body_pruned_at IS NULL
        AND id NOT IN (SELECT j.value FROM digests d, json_each(d.event_ids_json) j WHERE j.type='text')
        ORDER BY ${EVENT_ORDER_SQL} LIMIT ?`, sinceMs, limit);
      return rows.map((r) => mapEvent(r, (v) => v));
    });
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
        AND id NOT IN (SELECT j.value FROM digests d, json_each(d.event_ids_json) j WHERE ${filter} AND j.type='text') LIMIT 1`, ...apps, ...apps) ||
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
  pruneExpiredBodies(now = Date.now()) {
    return this.#run(() => {
      if (!this.#exists()) return 0;
      const n = this.#exec("UPDATE events SET body='',subtitle=NULL,snapshot_ref=NULL,body_pruned_at=? WHERE body_pruned_at IS NULL AND received_at<?", now, now - this.#rawTtlMs);
      if (n > 0) this.#onWrite?.();
      return n;
    });
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    await this.#queue.drain().catch(() => {});
    try { this.#sqlite.close(); } catch { /* ignore */ }
  }
}
