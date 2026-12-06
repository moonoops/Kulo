import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import { isInternalCoordinatorPromptText, isSilentCoordinatorReplyText, type TopicSummary } from "@kulo/protocol";
import { isNonToolCallAssistantEntry as isFinalAssistant } from "./assistant-proactive-guard.js";
import * as ME from "./builtin-memory-entries.js";
import { kset, own, safeInt, sha256, vals } from "./capability-helpers.js";
import { SerialQueue } from "./core/json-store.js";
import { SqliteDb } from "./core/sqlite-db.js";
import { asRecord } from "./core/validation.js";
import { KuloProjectsDoc } from "./projects.js";
import * as SD from "./settings-doc.js";
import * as ST from "./state.js";
import { ContentPublicationEntry, KuloUserEntry } from "./ui-cards.js";
import { VoiceTranscriptEntry } from "./voice-transcripts.js";

const LEGACY_POLICY = "device-invitation-redaction-v1";
const INDEX_POLICY = "invitation-and-private-health-turns-v2";
const STOPS = kset("aborted error deferred");
const HT = ME.HEALTH_PRIVATE_TOOL_NAMES;
const TSKIP = new Set([...ME.MEMORY_TOOL_ECHO_SKIP_NAMES, "kulo_history_search", "kulo_history_read"]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS history_entries (
  rowid INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, entry_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL, normalized TEXT NOT NULL, UNIQUE(conversation_id, entry_id)
);
CREATE INDEX IF NOT EXISTS history_entries_scope ON history_entries(conversation_id, entry_id DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS history_search USING fts5(normalized, content='history_entries', content_rowid='rowid', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS history_insert AFTER INSERT ON history_entries BEGIN
  INSERT INTO history_search(rowid, normalized) VALUES (new.rowid, new.normalized);
END;
CREATE TRIGGER IF NOT EXISTS history_delete AFTER DELETE ON history_entries BEGIN
  INSERT INTO history_search(history_search, rowid, normalized) VALUES ('delete', old.rowid, old.normalized);
END;
CREATE TRIGGER IF NOT EXISTS history_update AFTER UPDATE ON history_entries BEGIN
  INSERT INTO history_search(history_search, rowid, normalized) VALUES ('delete', old.rowid, old.normalized);
  INSERT INTO history_search(rowid, normalized) VALUES (new.rowid, new.normalized);
END;
CREATE TABLE IF NOT EXISTS history_cursors (conversation_id INTEGER PRIMARY KEY, entry_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS history_maintenance (name TEXT PRIMARY KEY);
CREATE TEMP TABLE history_scope (conversation_id INTEGER PRIMARY KEY);
`;

export { scrubHealthToolArguments } from "./builtin-memory-entries.js";
type Rec = D.EntryRecord;
type Conv = D.Conversation;
export type HistoryRole = "user" | "assistant" | "tool_result";
export type HistoryScope = "conversation" | "project";
export interface HistorySearchInput {
  query: string; scope?: HistoryScope; mode?: "phrase" | "keywords";
  after?: number; before?: number; limit?: number; cursor?: string; maxChars?: number;
}
export interface HistoryReadInput { conversationId?: number; entryId: number; offset?: number; limit?: number }
export interface HistorySource {
  conversationId: number; entryId: number; topicId: string; topicTitle: string;
  kind: string; role: HistoryRole; createdAt: number; historical: true;
}
export interface HistorySearchMatch extends HistorySource { excerpt: string; totalLength: number }
export interface HistorySearchResult { matches: HistorySearchMatch[]; nextCursor?: string }
export interface HistoryReadResult extends HistorySource {
  text: string; offset: number; totalLength: number; nextOffset?: number;
  attachments?: { id: string; name: string }[];
}
export class HistoryError extends Error {
  override readonly name = "HistoryError";
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

type SrcText = { text: string; searchable: string; role: HistoryRole; createdAt: number; attachments?: { id: string; name: string }[] };
type Cur = { version: 1; signature: string; entryId: number; conversationId: number };
function err(s: number, c: string, m: string): never { throw new HistoryError(s, c, m); }
function bad(m: string): never { err(400, "invalid_history_input", m); }
function forb(m: string): never { err(403, "history_forbidden", m); }
function noProj(): never { err(403, "history_project_required", "当前会话没有关联项目。"); }
function badCur(): never { err(400, "invalid_history_cursor", "历史分页位置无效。"); }
const isStr = (v: unknown): v is string => typeof v === "string";
const norm = (t: string) => t.normalize("NFKC").toLocaleLowerCase();
const digest = (v: unknown) => sha256(JSON.stringify(v));
const eId = (n: number) => n as D.EntryId;
const cId = (n: number) => n as D.ConversationId;
const reqInt = (v: unknown, label: string, min: number, max?: number) => safeInt(v, min, max) ? v : bad(`${label}无效。`);
const optInt = (v: unknown, fb: number, label: string, min: number, max?: number) => v == null ? fb : reqInt(v, label, min, max);
const clearPolicies = (db: DatabaseSync) => db.prepare("DELETE FROM history_maintenance WHERE name IN (?, ?)").run(INDEX_POLICY, LEGACY_POLICY);
const modelText = (e: Rec) => (e.model ?? []).flatMap((m) =>
  isStr(m.content) ? [m.content] : m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])),
).join("\n");

function entryTs(e: Rec) {
  const d = asRecord(e.data);
  const c = typeof d?.createdAt === "number" ? d.createdAt : e.model?.[0]?.timestamp;
  return typeof c === "number" && Number.isFinite(c) && c >= 0 ? c : 0;
}

export function historyEntryText(e: Rec): SrcText | undefined {
  if (ME.marksPrivateHealthTurn(e, HT)) return;
  const mk = (role: HistoryRole, text: string, att?: SrcText["attachments"]): SrcText | undefined => {
    const searchable = [text, ...(att ?? []).map((i) => i.name)].filter(Boolean).join("\n");
    return searchable ? { text, searchable, role, createdAt: entryTs(e), ...(att?.length ? { attachments: att } : {}) } : undefined;
  };
  if (KuloUserEntry.is(e)) return mk("user", e.data.text, e.data.attachments.map(({ id, name }) => ({ id, name })));
  if (ST.CoordinatorEventEntry.is(e)) {
    return e.data.eventKind === "user_task_instruction" && e.data.manualText?.trim() ? mk("user", e.data.manualText.trim()) : undefined;
  }
  if (VoiceTranscriptEntry.is(e)) return mk(e.data.role, e.data.text);
  if (ContentPublicationEntry.is(e)) {
    const md = e.data.parts.flatMap((p) => (p.type === "markdown" ? [p.text] : []));
    return mk("assistant", md.length ? md.join("\n\n") : e.data.fallbackText);
  }
  const t = modelText(e);
  if (D.UserEntry.is(e)) return isInternalCoordinatorPromptText(t) ? undefined : mk("user", t);
  if (D.AssistantEntry.is(e)) {
    return e.model?.some((m) => m.role === "assistant" && STOPS.has(m.stopReason)) || isSilentCoordinatorReplyText(t) ? undefined : mk("assistant", t);
  }
  if (D.ToolResultEntry.is(e)) return e.model?.[0]?.role === "toolResult" && !TSKIP.has(e.model[0].toolName) ? mk("tool_result", t) : undefined;
  if (e.kind !== "kulo.worker_relay") return;
  const d = asRecord(e.data);
  return mk("assistant", t || [d?.summary, d?.deliverable, d?.question].filter((v): v is string => isStr(v) && Boolean(v)).join("\n\n"));
}

async function scanAdjacent(cv: Pick<Conv, "entries">, edge: Rec, dir: "ascending" | "descending", x: Context, max?: number) {
  const back = dir === "descending";
  const id = +edge.id;
  let firstId = id;
  let priv = false;
  const stopBefore = back ? isFinalAssistant : ME.startsTranscriptTurn;
  const stopAfter = back ? ME.startsTranscriptTurn : isFinalAssistant;
  if (stopAfter(edge) || (back ? id <= 1 : id === max)) return { firstId, priv, closed: stopAfter(edge) };
  const q = back ? { maxEntryId: eId(id - 1) } : { minEntryId: eId(id + 1), maxEntryId: max == null ? undefined : eId(max) };
  for (let cur: D.Cursor | undefined; ;) {
    const pg = await cv.entries({ ...q, order: dir }, 100, cur, x);
    for (const e of pg.items) {
      if (stopBefore(e)) return { firstId, priv, closed: true };
      if (back) firstId = +e.id;
      priv ||= ME.marksPrivateHealthTurn(e, HT);
      if (stopAfter(e)) return { firstId, priv, closed: true };
    }
    if (!(cur = pg.next)) return { firstId, priv, closed: false };
  }
}

export async function transcriptPagePrivacy(cv: Pick<Conv, "entries">, es: readonly Rec[], x: Context, max?: number) {
  const first = es[0];
  if (!first) return { privateIds: new Set<number>(), openFrom: undefined, eraseFrom: undefined };
  const turns = ME.transcriptPrivacyTurns(es);
  const [bef, aft] = await Promise.all([scanAdjacent(cv, first, "descending", x), scanAdjacent(cv, es.at(-1)!, "ascending", x, max)]);
  turns[0]!.private ||= bef.priv;
  const last = turns.at(-1)!;
  last.private ||= aft.priv;
  return {
    privateIds: ME.privateEntryIds(es, turns),
    openFrom: !last.private && !aft.closed ? (last.from === 0 ? bef.firstId : +es[last.from]!.id) : undefined,
    eraseFrom: turns[0]!.private && bef.firstId < +first.id ? bef.firstId : undefined,
  };
}

function indexFile(dir: string) {
  const f = path.join(dir, "conversation-history.sqlite");
  if (fs.existsSync(f) && !fs.lstatSync(f).isFile()) err(409, "history_index_invalid", "历史索引路径不是普通文件。");
  return f;
}

function checkVersion(db: DatabaseSync) {
  const v = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (v > 1) err(409, "history_index_version", "历史索引来自较新版本的 Kulo。");
  return v;
}

export function invalidateDeviceInvitationSearchIndex(dir: string) {
  const f = indexFile(dir);
  if (!fs.existsSync(f)) return;
  const db = new DatabaseSync(f);
  try {
    checkVersion(db);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_maintenance'").get()) clearPolicies(db);
  } finally {
    db.close();
  }
}

export class KuloConversationHistory {
  #h: D.Harness;
  #db: SqliteDb;
  #q = new SerialQueue();
  #closing?: Promise<void>;

  constructor(o: { harness: D.Harness; stateDir: string }) {
    this.#h = o.harness;
    this.#db = new SqliteDb({
      filePath: indexFile(o.stateDir), foreignKeys: false,
      onOpen: (db) => {
        const ver = checkVersion(db);
        db.exec(SCHEMA_SQL);
        if (ver !== 1) db.exec("PRAGMA user_version=1");
        const pol = db.prepare("SELECT 1 FROM history_maintenance WHERE name=?");
        if (pol.get(INDEX_POLICY) && !pol.get(LEGACY_POLICY)) return;
        clearPolicies(db);
        if (ver !== 0) {
          db.exec("PRAGMA secure_delete=ON;BEGIN IMMEDIATE;DELETE FROM history_entries;DELETE FROM history_cursors;"
            + "INSERT INTO history_search(history_search) VALUES('rebuild');COMMIT;VACUUM;");
          if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) err(409, "history_index_busy", "历史索引正在使用，请稍后重试。");
        }
        db.prepare("INSERT INTO history_maintenance(name) VALUES(?)").run(INDEX_POLICY);
      },
    });
    this.#db.open();
  }

  #p(sql: string) { return this.#db.prepare(sql); }
  #del(where = "") { return this.#p(`DELETE FROM history_entries WHERE conversation_id=?${where}`); }
  #ser<T>(run: () => Promise<T>) {
    return this.#closing ? Promise.reject(new HistoryError(409, "history_closed", "历史服务已关闭。")) : this.#q.run(run);
  }

  async #scope(cid: number, req: HistoryScope, x: Context) {
    reqInt(cid, "主会话编号", 1);
    const st = await this.#h.snapshot(ST.KuloStateDoc, x);
    const k = `${cid}`;
    if (!ST.isOrchestratorConversation(cId(cid), st)) {
      const ss = await this.#h.snapshot(SD.SettingsAssistantDoc, x);
      if (!SD.isActiveSettingsConversation(cid, ss)) forb("只有主脑可以检索对话历史。");
      if (req === "project") noProj();
      const v = ss?.conversations?.[k]?.view;
      const summary: TopicSummary = {
        id: SD.settingsTopicId(cid), conversationId: cid, title: v?.title || "设置对话",
        createdAt: v?.createdAt ?? 0, updatedAt: v?.updatedAt ?? 0,
      };
      return { ts: new Map<number, TopicSummary>([[cid, summary]]), sig: digest([cid, req, null, [cid]]) };
    }
    const tid = st?.conversationToTopic?.[k] ?? (ST.isActiveRootConversation(cid, st) ? "root" : undefined);
    const cur = tid ? own(st?.topics, tid) : undefined;
    if (!cur || cur.deletedAt != null || cur.conversationId !== cid) forb("当前会话不可用。");
    const ps = await this.#h.snapshot(KuloProjectsDoc, x);
    if (cur.projectId && (!ps?.projects[cur.projectId] || ps.projects[cur.projectId]!.deletedAt != null)) forb("当前会话所属项目不可用。");
    const ts = new Map<number, TopicSummary>();
    if (req === "project") {
      if (!cur.projectId) noProj();
      for (const t of vals(st?.topics)) {
        if (t.projectId === cur.projectId && t.deletedAt == null && ST.isOrchestratorConversation(cId(t.conversationId), st)) {
          ts.set(t.conversationId, t);
        }
      }
    } else ts.set(cid, cur);
    return { ts, sig: digest([cid, req, cur.projectId ?? null, [...ts.keys()].sort((a, b) => a - b)]) };
  }

  async #sameScope(cid: number, sc: HistoryScope, sig: string, verb: string, x: Context) {
    if ((await this.#scope(cid, sc, x)).sig !== sig) err(409, "history_scope_changed", `会话范围已变化，请重新${verb}。`);
  }
  async #conv(id: number, x: Context) { return (await this.#h.conversation(cId(id), x)) ?? err(404, "history_not_found", "历史会话不存在。"); }

  #put(cid: number, e: Rec) {
    const s = historyEntryText(e);
    if (!s) return;
    this.#p("INSERT INTO history_entries(conversation_id,entry_id,created_at,normalized) VALUES(?,?,?,?) "
      + "ON CONFLICT(conversation_id,entry_id) DO UPDATE SET created_at=excluded.created_at,normalized=excluded.normalized "
      + "WHERE history_entries.normalized<>excluded.normalized OR history_entries.created_at<>excluded.created_at")
      .run(cid, +e.id, s.createdAt, norm(s.searchable));
  }

  async #sync(id: number, cv: Conv, x: Context) {
    const cut = +((await cv.entries({}, 1, undefined, x)).items[0]?.id ?? 0);
    let aft = (this.#p("SELECT entry_id e FROM history_cursors WHERE conversation_id=?").get(id) as { e: number } | undefined)?.e ?? 0;
    if (cut < aft) {
      this.#del().run(id);
      this.#p("DELETE FROM history_cursors WHERE conversation_id=?").run(id);
      aft = 0;
    }
    while (aft < cut) {
      x.abortSignal?.throwIfAborted();
      const pg = await cv.entries({ minEntryId: eId(aft + 1), maxEntryId: eId(cut), order: "ascending" }, 200, undefined, x);
      if (!pg.items.length) err(409, "history_changed", "历史记录已变化，请重新检索。");
      const pv = await transcriptPagePrivacy(cv, pg.items, x, cut);
      const open = pv.openFrom != null && (await this.#h.snapshot(D.LiveDoc, cv.id, x))?.run != null ? pv.openFrom : undefined;
      const nx = open == null ? +pg.items.at(-1)!.id : open - 1;
      this.#db.transaction(() => {
        if (pv.eraseFrom != null) this.#del(" AND entry_id BETWEEN ? AND ?").run(id, pv.eraseFrom, +pg.items[0]!.id - 1);
        if (open != null) this.#del(" AND entry_id>=?").run(id, open);
        for (const e of pg.items) if (+e.id <= nx && !pv.privateIds.has(+e.id)) this.#put(id, e);
        this.#p("INSERT INTO history_cursors(conversation_id,entry_id) VALUES(?,?) ON CONFLICT(conversation_id) DO UPDATE SET entry_id=excluded.entry_id").run(id, nx);
      });
      aft = nx;
      if (open != null) break;
    }
  }

  async #entry(c: Conv, id: number, x: Context) {
    return (await c.entries({ minEntryId: eId(id), maxEntryId: eId(id) }, 1, undefined, x)).items.find((e) => +e.id === id);
  }
  #src = (cid: number, e: Rec, s: SrcText, t: TopicSummary): HistorySource =>
    ({ conversationId: cid, entryId: +e.id, topicId: t.id, topicTitle: t.title, kind: e.kind, role: s.role, createdAt: s.createdAt, historical: true });

  async search(me: number, i: HistorySearchInput, x: Context = BG) {
    if (!i || !isStr(i.query) || !i.query.trim() || i.query.length > 256 || i.query.includes("\0")
      || (i.scope != null && i.scope !== "conversation" && i.scope !== "project")
      || (i.mode != null && i.mode !== "phrase" && i.mode !== "keywords")) bad("检索内容或范围无效。");
    const q = norm(i.query.trim());
    const terms = i.mode === "keywords" ? [...new Set(q.split(/\s+/).filter(Boolean))] : [q];
    const lim = optInt(i.limit, 10, "结果数量", 1, 50);
    const mc = optInt(i.maxChars, 8000, "回填预算", 1, 16_000);
    if (i.after != null) reqInt(i.after, "开始时间", 0);
    if (i.before != null) reqInt(i.before, "结束时间", 0);
    if (i.after != null && i.before != null && i.after >= i.before) bad("检索时间范围无效。");
    return this.#ser(() => this.#runSearch(me, i, q, terms, lim, mc, x));
  }

  async #runSearch(me: number, i: HistorySearchInput, q: string, terms: string[], lim: number, mc: number, x: Context) {
    const sc: HistoryScope = i.scope ?? "conversation";
    const convs = new Map<number, Conv>();
    const vw = await this.#scope(me, sc, x);
    const sig = digest([vw.sig, q, i.mode ?? "phrase", i.after, i.before]);
    let pos = this.#parseCur(i.cursor, sig, vw.ts);
    this.#db.exec("DELETE FROM history_scope");
    const ins = this.#p("INSERT INTO history_scope(conversation_id) VALUES(?)");
    for (const id of vw.ts.keys()) {
      const c = await this.#conv(id, x);
      convs.set(id, c);
      await this.#sync(id, c, x);
      ins.run(id);
    }
    const fts = terms.filter((t) => [...t].length >= 3);
    const conds: [string, string | number][] = terms.map((t) => ["instr(e.normalized,?)>0", t]);
    if (fts.length) conds.unshift(["history_search MATCH ?", fts.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ")]);
    if (i.after != null) conds.push(["e.created_at>=?", i.after]);
    if (i.before != null) conds.push(["e.created_at<?", i.before]);
    const where = ["e.conversation_id IN (SELECT conversation_id FROM history_scope)", ...conds.map(([w]) => w)];
    const args = conds.map(([, v]) => v);
    const out: HistorySearchMatch[] = [];
    let rem = mc;
    let nextCursor: string | undefined;
    const join = fts.length ? " JOIN history_search ON history_search.rowid=e.rowid" : "";
    for (;;) {
      x.abortSignal?.throwIfAborted();
      const cl = pos ? [...where, "(e.entry_id<? OR (e.entry_id=? AND e.conversation_id<?))"] : where;
      const pr = pos ? [...args, pos.e, pos.e, pos.c] : args;
      const sql = `SELECT e.conversation_id c,e.entry_id e FROM history_entries e${join} WHERE ${cl.join(" AND ")} ORDER BY e.entry_id DESC,e.conversation_id DESC LIMIT 100`;
      const rs = this.#p(sql).all(...pr) as unknown as { c: number; e: number }[];
      if (!rs.length) break;
      for (const { c: cid, e: eid } of rs) {
        pos = { e: eid, c: cid };
        const e = await this.#entry(convs.get(cid)!, eid, x);
        const s = e && historyEntryText(e);
        if (!e || !s) {
          this.#del(" AND entry_id=?").run(cid, eid);
          continue;
        }
        this.#put(cid, e);
        const sr = s.searchable;
        const fl = norm(sr);
        if (!terms.every((t) => fl.includes(t))) continue;
        const fr = Math.max(0, terms.reduce((f, t) => Math.min(f, fl.indexOf(t)), sr.length) - 120);
        const ex = sr.slice(fr, fr + Math.min(720, rem));
        out.push({ ...this.#src(cid, e, s, vw.ts.get(cid)!), excerpt: ex, totalLength: s.text.length });
        rem -= ex.length;
        if (out.length >= lim || rem <= 0) {
          nextCursor = Buffer.from(JSON.stringify({ version: 1, signature: sig, entryId: pos.e, conversationId: pos.c })).toString("base64url");
          break;
        }
      }
      if (nextCursor || rs.length < 100) break;
    }
    await this.#sameScope(me, sc, vw.sig, "检索", x);
    return { matches: out, ...(nextCursor ? { nextCursor } : {}) };
  }

  #parseCur(raw: string | undefined, sig: string, ts: Map<number, TopicSummary>) {
    if (raw == null) return;
    if (!isStr(raw) || raw.length > 1024) badCur();
    let cand: unknown;
    try { cand = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { badCur(); }
    const c = cand as Partial<Cur> | null;
    if (!c || c.version !== 1 || c.signature !== sig || !safeInt(c.entryId, 1) || !safeInt(c.conversationId) || !ts.has(c.conversationId)) {
      err(409, "history_cursor_changed", "检索范围已变化，请重新检索。");
    }
    return { e: c.entryId, c: c.conversationId };
  }

  async read(me: number, i: HistoryReadInput, x: Context = BG) {
    if (!i) bad("历史原文位置无效。");
    const eid = reqInt(i.entryId, "历史记录编号", 1);
    const tid = optInt(i.conversationId, me, "历史会话编号", 1);
    const off = optInt(i.offset, 0, "原文偏移", 0);
    const lim = optInt(i.limit, 6000, "原文长度", 1, 16_000);
    return this.#ser(async () => {
      const sc: HistoryScope = tid === me ? "conversation" : "project";
      const vw = await this.#scope(me, sc, x);
      const t = vw.ts.get(tid) ?? forb("不能读取当前会话及所属项目以外的历史。");
      const cv = await this.#conv(tid, x);
      await this.#sync(tid, cv, x);
      const exists = this.#p("SELECT 1 FROM history_entries WHERE conversation_id=? AND entry_id=?").get(tid, eid);
      const e = exists ? await this.#entry(cv, eid, x) : undefined;
      const s = e && historyEntryText(e);
      if (!e || !s) err(404, "history_not_found", "历史原文不存在或不可回填。");
      const len = s.text.length;
      if (off > len) err(400, "invalid_history_offset", "原文偏移超出记录长度。");
      await this.#sameScope(me, sc, vw.sig, "读取", x);
      const text = s.text.slice(off, off + lim);
      const nx = off + text.length;
      return {
        ...this.#src(tid, e, s, t), text, offset: off, totalLength: len,
        ...(nx < len ? { nextOffset: nx } : {}), ...(s.attachments ? { attachments: s.attachments } : {}),
      };
    });
  }
  close() { return (this.#closing ??= this.#q.drain().then(() => this.#db.close())); }
}
