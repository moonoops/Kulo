import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./core/protected-sqlite.js";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { isNonToolCallAssistantEntry as isFinalAssistant } from "./assistant-proactive-guard.js";
import * as ME from "./builtin-memory-entries.js";
import { kset, own, safeInt, sha256, vals } from "./capability-helpers.js";
import { SerialQueue } from "./core/json-store.js";
import { SqliteDb } from "./core/sqlite-db.js";
import { asRecord } from "./core/validation.js";
import type { RevocationMask } from "./history-revocations.js";
import { KuloProjectsDoc } from "./projects.js";
import * as SD from "./settings-doc.js";
import * as ST from "./state.js";
import { ContentPublicationEntry, KuloUserEntry } from "./ui-cards.js";
import { parseUserEntryContent } from "./uploads.js";
import { mayRememberVoice, VoiceTranscriptEntry } from "./voice-transcripts.js";

const LEGACY_POLICY = "device-invitation-redaction-v1";
const PRE_VOICE_POLICY = "invitation-and-private-health-connection-turns-v3";
const INDEX_POLICY = "private-turns-and-consented-voice-v4";
const STOPS = kset("aborted error deferred");
const HT = ME.HEALTH_PRIVATE_TOOL_NAMES;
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
  role?: "user" | "assistant";
  query: string; scope?: HistoryScope; mode?: "phrase" | "keywords"; after?: number; before?: number; limit?: number; cursor?: string; maxChars?: number;
}
export interface HistoryReadInput { conversationId?: number; entryId: number; offset?: number; limit?: number }
export interface HistorySource {
  conversationId: number; entryId: number; topicId: string; topicTitle: string; kind: string; role: HistoryRole; createdAt: number; historical: true;
}
export interface HistorySearchMatch extends HistorySource { excerpt: string; totalLength: number }
export class HistoryError extends Error {
  override readonly name = "HistoryError";
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

type SrcText = { text: string; searchable: string; role: HistoryRole; createdAt: number; attachments?: { id: string; name: string }[] };
type Cur = { version: 1; signature: string; entryId: number; conversationId: number };
function err(s: number, c: string, m: string): never {
  throw new HistoryError(s, c, m);
}
const bad: (m: string) => never = (m) => err(400, "invalid_history_input", m);
const forb: (m: string) => never = (m) => err(403, "history_forbidden", m);
const isStr = (v: unknown): v is string => typeof v === "string";
const norm = (t: string) => t.normalize("NFKC").toLocaleLowerCase();
const digest = (v: unknown) => sha256(JSON.stringify(v));
const eCur = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
function parseB64(raw: string, onBad: () => never): unknown {
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    onBad();
  }
}
const eId = (n: number) => n as D.EntryId;
const cId = (n: number) => n as D.ConversationId;
const reqInt = (v: unknown, label: string, min: number, max?: number) => (safeInt(v, min, max) ? v : bad(`${label}无效。`));
const optInt = (v: unknown, fb: number, label: string, min: number, max?: number) => (v == null ? fb : reqInt(v, label, min, max));
const clearPolicies = (db: DatabaseSync) => db.prepare("DELETE FROM history_maintenance WHERE name IN (?, ?, ?)").run(INDEX_POLICY, PRE_VOICE_POLICY, LEGACY_POLICY);
const modelText = (e: Rec) => (e.model ?? []).flatMap((m) =>
  isStr(m.content) ? [m.content] : m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])),
).join("\n");
function entryTs(e: Rec) {
  const c = typeof asRecord(e.data)?.createdAt === "number" ? (e.data as { createdAt: number }).createdAt : e.model?.[0]?.timestamp;
  return typeof c === "number" && Number.isFinite(c) && c >= 0 ? c : 0;
}
export function historyEntryText(e: Rec): SrcText | undefined {
  if (ME.marksPrivateHealthTurn(e, HT)) return;
  const mk = (role: HistoryRole, text: string, att?: SrcText["attachments"]): SrcText | undefined => {
    const searchable = [text, ...(att ?? []).map((i) => i.name)].filter(Boolean).join("\n");
    return searchable ? { text, searchable, role, createdAt: entryTs(e), ...(att?.length ? { attachments: att } : {}) } : undefined;
  };
  if (KuloUserEntry.is(e)) return mk("user", e.data.text, e.data.attachments.map(({ id, name }) => ({ id, name })));
  if (ST.CoordinatorEventEntry.is(e)) return e.data.eventKind === "user_task_instruction" && e.data.manualText?.trim() ? mk("user", e.data.manualText.trim()) : undefined;
  if (VoiceTranscriptEntry.is(e)) return mayRememberVoice(e.data) ? mk(e.data.role, e.data.text) : undefined;
  if (ContentPublicationEntry.is(e)) {
    const md = e.data.parts.flatMap((p) => (p.type === "markdown" ? [p.text] : []));
    return mk("assistant", md.length ? md.join("\n\n") : e.data.fallbackText);
  }
  // A parallel reply is a display copy, deliberately without a model
  // contribution. Only the text explicitly published to the group is public.
  if (D.AssistantEntry.is(e) && asRecord(e.data)?.workspaceParallel === true) {
    const text = asRecord(e.data)?.workspaceText;
    return isStr(text) && !P.isSilentCoordinatorReplyText(text) ? mk("assistant", text) : undefined;
  }
  const t = modelText(e);
  if (D.UserEntry.is(e)) return P.isInternalCoordinatorPromptText(t) ? undefined : mk("user", t);
  if (D.AssistantEntry.is(e)) return e.model?.some((m) => m.role === "assistant" && STOPS.has(m.stopReason)) || P.isSilentCoordinatorReplyText(t) ? undefined : mk("assistant", t);
  if (D.ToolResultEntry.is(e)) return e.model?.[0]?.role === "toolResult" && !ME.messageUsesTool(e.model[0], ME.MEMORY_TOOL_ECHO_SKIP_NAMES) ? mk("tool_result", t) : undefined;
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
  const db = openDatabase(f);
  try {
    checkVersion(db);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='history_maintenance'").get()) clearPolicies(db);
  } finally {
    db.close();
  }
}

export class KuloConversationHistory {
  #h: D.Harness;
  readonly #revocations?: (x: Context) => Promise<RevocationMask>;
  #db: SqliteDb;
  #q = new SerialQueue();
  #closing?: Promise<void>;

  constructor(o: { harness: D.Harness; stateDir: string; revocations?: (x: Context) => Promise<RevocationMask> }) {
    this.#revocations = o.revocations;
    this.#h = o.harness;
    this.#db = new SqliteDb({
      filePath: indexFile(o.stateDir), foreignKeys: false,
      onOpen: (db) => {
        const ver = checkVersion(db);
        db.exec(SCHEMA_SQL);
        if (ver !== 1) db.exec("PRAGMA user_version=1");
        const pol = db.prepare("SELECT 1 FROM history_maintenance WHERE name=?");
        if (pol.get(INDEX_POLICY) && !pol.get(PRE_VOICE_POLICY) && !pol.get(LEGACY_POLICY)) return;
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
    const mask = await this.#revocations?.(x);
    if (mask?.paused) forb("接管后无法确认记忆权限，原话检索已暂停。");
    const st = await this.#h.snapshot(ST.KuloStateDoc, x);
    const k = `${cid}`;
    if (!ST.isOrchestratorConversation(cId(cid), st)) {
      const ss = await this.#h.snapshot(SD.SettingsAssistantDoc, x);
      if (!SD.isActiveSettingsConversation(cid, ss)) forb("只有主脑可以检索对话历史。");
      if (req === "project") err(403, "history_project_required", "当前会话不支持按目录检索历史。");
      const v = ss?.conversations?.[k]?.view;
      const summary: P.TopicSummary = { id: SD.settingsTopicId(cid), conversationId: cid, title: v?.title || "设置对话", createdAt: v?.createdAt ?? 0, updatedAt: v?.updatedAt ?? 0 };
      return { ts: new Map<number, P.TopicSummary>([[cid, summary]]), mask: undefined, sig: digest([cid, req, null, [cid]]) };
    }
    // Includes cached hits and legacy entry IDs. The chat UI reads its
    // transcript separately and stays available when memory is off.
    if (mask?.memoryEnabled === false) forb("记忆已关闭，不能检索原话。");
    const tid = st?.conversationToTopic?.[k] ?? (ST.isActiveRootConversation(cid, st) ? "root" : undefined);
    const cur = tid ? own(st?.topics, tid) : undefined;
    if (!cur || cur.deletedAt != null || cur.conversationId !== cid) forb("当前会话不可用。");
    const ps = await this.#h.snapshot(KuloProjectsDoc, x);
    if (cur.projectId && (!ps?.projects[cur.projectId] || ps.projects[cur.projectId]!.deletedAt != null)) forb("当前会话的关联目录不可用。");
    const ts = new Map<number, P.TopicSummary>();
    if (req === "project") {
      if (!cur.projectId) err(403, "history_project_required", "当前会话不支持按目录检索历史。");
      for (const t of vals(st?.topics)) {
        // A shared directory does not grant an agent membership in another conversation.
        if (t.conversationId !== cid && (cur.collaboration || t.collaboration)) continue;
        if (t.projectId === cur.projectId && t.deletedAt == null && ST.isOrchestratorConversation(cId(t.conversationId), st)) ts.set(t.conversationId, t);
      }
    } else ts.set(cid, cur);
    return { ts, mask, sig: digest([cid, req, cur.projectId ?? null, [...ts.keys()].sort((a, b) => a - b), mask?.revision]) };
  }
  async #sameScope(cid: number, sc: HistoryScope, sig: string, verb: string, x: Context) {
    if ((await this.#scope(cid, sc, x)).sig !== sig) err(409, "history_scope_changed", `会话范围已变化，请重新${verb}。`);
  }
  async #conv(id: number, x: Context) { return (await this.#h.conversation(cId(id), x)) ?? err(404, "history_not_found", "历史会话不存在。"); }
  #put(cid: number, e: Rec, mask?: RevocationMask) {
    const s = historyEntryText(e);
    if (!s || mask?.blocked(e, s.searchable)) return;
    this.#p("INSERT INTO history_entries(conversation_id,entry_id,created_at,normalized) VALUES(?,?,?,?) "
      + "ON CONFLICT(conversation_id,entry_id) DO UPDATE SET created_at=excluded.created_at,normalized=excluded.normalized "
      + "WHERE history_entries.normalized<>excluded.normalized OR history_entries.created_at<>excluded.created_at")
      .run(cid, +e.id, s.createdAt, norm(s.searchable));
  }
  async #sync(id: number, cv: Conv, x: Context, mask?: RevocationMask) {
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
        for (const e of pg.items) if (+e.id <= nx && !pv.privateIds.has(+e.id)) this.#put(id, e, mask);
        this.#p("INSERT INTO history_cursors(conversation_id,entry_id) VALUES(?,?) ON CONFLICT(conversation_id) DO UPDATE SET entry_id=excluded.entry_id").run(id, nx);
      });
      aft = nx;
      if (open != null) break;
    }
  }
  async #entry(c: Conv, id: number, x: Context) {
    return (await c.entries({ minEntryId: eId(id), maxEntryId: eId(id) }, 1, undefined, x)).items.find((e) => +e.id === id);
  }
  async #hidden(c: Conv, e: Rec, s: SrcText, mask: RevocationMask | undefined, x: Context) {
    if (!mask) return false;
    if (mask.blocked(e, s.searchable)) return true;
    if (s.role !== "assistant" || !mask.echo(e, s.text)) return false;
    // A short reply can repeat just the revoked value. Check its question
    // within this conversation before revealing either a search hit or a page.
    const page = await c.entries({ maxEntryId: e.id, order: "descending" }, 32, undefined, x);
    for (const previous of page.items) {
      const input = historyEntryText(previous);
      if (input?.role === "user") return mask.echo(e, s.text, input.text);
    }
    return true;
  }
  #src = (cid: number, e: Rec, s: SrcText, t: P.TopicSummary): HistorySource =>
    ({ conversationId: cid, entryId: +e.id, topicId: t.id, topicTitle: t.title, kind: e.kind, role: s.role, createdAt: s.createdAt, historical: true });
  async search(me: number, i: HistorySearchInput, x: Context = BG) {
    if (!i || !isStr(i.query) || !i.query.trim() || i.query.length > 256 || i.query.includes("\0")
      || (i.scope != null && i.scope !== "conversation" && i.scope !== "project")
      || (i.role !== undefined && i.role !== "user" && i.role !== "assistant")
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
    const sig = digest([vw.sig, q, i.mode ?? "phrase", i.after, i.before, i.role]);
    let pos = this.#parseCur(i.cursor, sig, vw.ts);
    this.#db.exec("DELETE FROM history_scope");
    const ins = this.#p("INSERT INTO history_scope(conversation_id) VALUES(?)");
    for (const id of vw.ts.keys()) {
      const c = await this.#conv(id, x);
      convs.set(id, c);
      await this.#sync(id, c, x, vw.mask);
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
        if (!e || !s || await this.#hidden(convs.get(cid)!, e, s, vw.mask, x)) {
          this.#del(" AND entry_id=?").run(cid, eid);
          continue;
        }
        this.#put(cid, e);
        if (i.role && s.role !== i.role) continue;
        const sr = s.searchable;
        const fl = norm(sr);
        if (!terms.every((t) => fl.includes(t))) continue;
        const fr = Math.max(0, terms.reduce((f, t) => Math.min(f, fl.indexOf(t)), sr.length) - 120);
        const ex = sr.slice(fr, fr + Math.min(720, rem));
        out.push({ ...this.#src(cid, e, s, vw.ts.get(cid)!), excerpt: ex, totalLength: s.text.length });
        rem -= ex.length;
        if (out.length >= lim || rem <= 0) {
          nextCursor = eCur({ version: 1, signature: sig, entryId: pos.e, conversationId: pos.c });
          break;
        }
      }
      if (nextCursor || rs.length < 100) break;
    }
    await this.#sameScope(me, sc, vw.sig, "检索", x);
    return { matches: out, ...(nextCursor ? { nextCursor } : {}) };
  }
  #parseCur(raw: string | undefined, sig: string, ts: Map<number, P.TopicSummary>) {
    if (raw == null) return;
    const badC = (): never => err(400, "invalid_history_cursor", "历史分页位置无效。");
    if (!isStr(raw) || raw.length > 1024) badC();
    const c = parseB64(raw, badC) as Partial<Cur> | null;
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
      const t = vw.ts.get(tid) ?? forb("不能读取当前会话授权范围以外的历史。");
      const cv = await this.#conv(tid, x);
      await this.#sync(tid, cv, x, vw.mask);
      const exists = this.#p("SELECT 1 FROM history_entries WHERE conversation_id=? AND entry_id=?").get(tid, eid);
      const e = exists ? await this.#entry(cv, eid, x) : undefined;
      const s = e && historyEntryText(e);
      if (!e || !s || await this.#hidden(cv, e, s, vw.mask, x)) err(404, "history_not_found", "历史原文不存在或不可回填。");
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
  purge(ids?: readonly number[]) {
    if (ids && !ids.length) return Promise.resolve();
    return this.#ser(async () => {
      this.#db.exec("PRAGMA secure_delete=ON");
      this.#db.transaction(db => {
        if (!ids) db.exec("DELETE FROM history_entries; DELETE FROM history_cursors");
        else for (const id of ids) {
          this.#del().run(id);
          db.prepare("DELETE FROM history_cursors WHERE conversation_id=?").run(id);
        }
        db.exec("INSERT INTO history_search(history_search) VALUES('rebuild')");
      });
      if (this.#p("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy !== 0) err(409, "history_index_busy", "原话索引正在使用。");
    });
  }
  close() { return (this.#closing ??= this.#q.drain().then(() => this.#db.close())); }
}

type Topic = P.TopicSummary;
type Match = P.ConversationSearchMatch;
type CFile = P.ConversationFile;
export class ConversationQueryError extends Error {
  override readonly name = "ConversationQueryError";
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export interface ConversationQuerySource {
  topics(context: Context): Promise<Topic[]>; conversation(id: number, context: Context): Promise<Conv | undefined>;
  project(entries: readonly Rec[], conversationId: number, context: Context): Promise<P.ChatDisplayItem[]>;
  attachment(assetId: string, conversationId: number): P.ChatAttachment | undefined; redactionRevision(): number;
  attachmentText(asset: P.ChatAttachment, conversationId: number): string | undefined;
}
type Vis = P.ChatDisplayItem & { role: "user" | "assistant" };
type SM = Pick<Match, "kind" | "messageId" | "topicId">;
type QCur = { version: 1; signature: string; topicId: string; kind?: "topic" | "message"; messageId: number; assetId?: string };
type IdxPg = { f: number; l: number; n: number; r0: boolean; r1: boolean; fl: boolean; b: Uint32Array; senders: Map<string, string> };
type PgQ = { fp?: number[]; recentFilesFirst?: boolean; within(f: number, l: number): boolean; collect(t: Topic, ms: Vis[]): void };

function qErr(s: number, c: string, m: string): never {
  throw new ConversationQueryError(s, c, m);
}
const badQ: (m: string) => never = (m) => qErr(400, "invalid_conversation_query", m);
const bCur: () => never = () => qErr(400, "invalid_conversation_cursor", "分页位置无效。");
const chg: (m: string) => never = (m) => qErr(409, "conversation_query_changed", m);
const noFnd: (m: string) => never = (m) => qErr(404, "conversation_not_found", m);
const ab = (x: Context) => x.abortSignal?.throwIfAborted();
const asc = (c: Conv, min: number, max: number, n: number, x: Context) => c.entries({ order: "ascending", minEntryId: eId(min), maxEntryId: eId(max) }, n, undefined, x);
const isVis = (i: P.ChatDisplayItem): i is Vis =>
  i.role === "user" ? !(!i.requestId && P.isLegacyRelayDisplayText(i.text)) : i.role === "assistant" && !!(i.text || i.parts?.length || i.attachments?.length);
const mTxt = (i: Vis) => [...new Set([i.text, ...P.getMessageParts(i).map((p) =>
  p.type === "code" ? p.code : "assetId" in p ? [p.fallbackText, p.caption, p.asset?.name].filter(Boolean).join("\n") : P.messagePartFallback(p),
)].filter(Boolean))].join("\n");
const senderId = (m: Vis) => m.role === "user" ? "user" : m.author?.id ?? "kulo";
function matchesHistoryFilters(m: Vis, i: P.ConversationSearchInput) {
  if (i.sender && senderId(m) !== i.sender) return false;
  if (i.after != null && (m.createdAt == null || m.createdAt < i.after)) return false;
  if (i.before != null && (m.createdAt == null || m.createdAt >= i.before)) return false;
  return true;
}
// Keep file reads bounded per interactive query. Only match decisions survive
// for the duration of the query, never file contents or credential snippets.
function fileTextSearch(source: ConversationQuerySource, query: string) {
  let remaining = 4 * 1024 * 1024;
  let partial = false;
  const hits = new Map<string, boolean>();
  return {
    get partial() { return partial; },
    matches(asset: P.ChatAttachment, cid: number) {
      if (asset.kind !== "file" || !/^(text\/|application\/(?:json|[\w.+-]+\+json|xml|javascript|typescript|x-ndjson|(?:x-)?yaml|toml)$)/i.test(asset.mimeType)) return false;
      const id = `${cid}:${asset.id}`;
      const seen = hits.get(id);
      if (seen !== undefined) return seen;
      if (hits.size >= 128 || !safeInt(asset.size, 0, Math.min(remaining, 256 * 1024))) {
        partial = true;
        return false;
      }
      remaining -= asset.size;
      const text = source.attachmentText(asset, cid);
      if (text === undefined) partial = true;
      const match = text !== undefined && norm(text).includes(query);
      hits.set(id, match);
      return match;
    },
  };
}
function grams(t: string, min: number, fn: (b: number) => void) {
  for (let s = 0; s < t.length; s++) {
    let h = 2166136261;
    for (let o = 0; o < 3 && s + o < t.length; o++) {
      h = Math.imul(h ^ t.charCodeAt(s + o), 16777619);
      if (o + 1 >= min) fn((h ^ (h >>> 16)) & 32767);
    }
  }
}
function qFp(f: string) {
  const b = new Set<number>();
  grams(f, Math.min(3, f.length), (x) => b.add(x));
  return [...b];
}
function pFp(ms: Vis[]) {
  const b = new Uint32Array(1024);
  for (const m of ms) grams(norm(mTxt(m)), 1, (x) => void (b[x >>> 5] = b[x >>> 5]! | (1 << (x & 31))));
  return b;
}
function hasF(e: Rec) {
  if (ContentPublicationEntry.is(e)) return e.data.parts.some((p) => "assetId" in p);
  if (!KuloUserEntry.is(e) && !D.UserEntry.is(e)) return false;
  const d = asRecord(e.data);
  if (Array.isArray(d?.attachments) && d.attachments.length) return true;
  return e.model?.[0]?.role === "user" && parseUserEntryContent(e.model[0].content).attachments.length > 0;
}
const hitP = (p: IdxPg, fp: number[]) => p.fl || fp.every((b) => (p.b[b >>> 5]! & (1 << (b & 31))) !== 0);
const rI = (v: unknown, l: string, max?: number) => (safeInt(v, 1, max) ? v : badQ(`${l}无效。`));
const rTop = (v: unknown) => (isStr(v) && v && v.length <= 160 && !/[\x00-\x20\x7f/]/.test(v) ? v : badQ("会话编号无效。"));
export function decodeConversationTopicId(value: string) {
  try {
    return rTop(decodeURIComponent(value));
  } catch (e) {
    if (e instanceof ConversationQueryError) throw e;
    badQ("会话编号无效。");
  }
}
const pSz = (v: unknown, fb: number) => (v == null ? fb : rI(v, "结果数量", 100));
const sSig = (ts: Topic[]) => digest(ts.map((t) => [t.id, t.conversationId, t.title, !!t.archived, t.projectId ?? null,
  t.collaboration?.parentId, t.collaboration?.revision]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
function dCur(v: string | undefined, sig: string): QCur | undefined {
  if (v == null) return;
  if (!isStr(v) || v.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(v)) bCur();
  const c = parseB64(v, bCur) as Partial<QCur> | null;
  if (!c || c.version !== 1 || !isStr(c.signature) || !isStr(c.topicId) || !safeInt(c.messageId, 0)
    || (c.kind != null && c.kind !== "topic" && c.kind !== "message") || (c.assetId != null && (!isStr(c.assetId) || c.assetId.length > 160))) bCur();
  if (c.signature !== sig) chg("查询范围已变化，请重新搜索。");
  return c as QCur;
}
const sOrd = (a: SM, b: SM) => +(a.kind === "message") - +(b.kind === "message") || (b.messageId ?? 0) - (a.messageId ?? 0) || a.topicId.localeCompare(b.topicId);
const fOrd = (a: CFile, b: CFile) => b.messageId - a.messageId || a.asset.id.localeCompare(b.asset.id);
function exc(t: string, q: string) {
  const d = t.normalize("NFKC");
  const f = Math.max(0, norm(d).indexOf(q) - 90);
  const to = Math.min(d.length, f + 360);
  return `${f ? "…" : ""}${d.slice(f, to)}${to < d.length ? "…" : ""}`;
}
export class ConversationQueries {
  #p = new Map<number, IdxPg[]>();
  #rev = -1;
  constructor(readonly source: ConversationQuerySource) {}
  async #conv(id: number, x: Context) { return (await this.source.conversation(id, x)) ?? noFnd("会话记录不存在。"); }
  async #proj(t: Topic, es: readonly Rec[], rec: boolean, x: Context) {
    const kept = es.filter((e) => {
      if (ST.WorkerRecoveryEntry.is(e)) rec = true;
      else if (ST.isRecoveryInputBoundary(e)) rec = false;
      return !rec || (!D.AssistantEntry.is(e) && !D.ToolResultEntry.is(e));
    });
    return { ms: (await this.source.project(kept, t.conversationId, x)).filter(isVis), rec };
  }
  async #visit(ts: Topic[], rev: number, q: PgQ, x: Context) {
    if (this.#rev !== rev) this.#p.clear();
    this.#rev = rev;
    const idx = this.#p;
    const cs: { c: Conv; t: Topic; pg: IdxPg }[] = [];
    const want = (p: IdxPg) => q.within(p.f, p.l) && (q.fp ? hitP(p, q.fp) : p.fl);
    for (const t of ts) {
      ab(x);
      const cid = t.conversationId;
      const c = await this.#conv(cid, x);
      const head = +((await c.entries({}, 1, undefined, x)).items[0]?.id ?? 0);
      const prev = idx.get(cid) ?? [];
      const tl = prev.at(-1);
      if (tl && head < tl.l) idx.delete(cid);
      const ca = tl && head < tl.l ? [] : tl && head > tl.l && tl.n < 200 ? prev.slice(0, -1) : prev;
      for (const pg of ca) if (want(pg)) cs.push({ c, t, pg });
      let la = ca.at(-1)?.l ?? 0;
      let rec = ca.at(-1)?.r1 ?? false;
      if (la === head) continue;
      const ps = [...ca];
      try {
        while (la < head) {
          ab(x);
          const { items: it } = await asc(c, la + 1, head, 200, x);
          if (!it.length) throw new Error("会话记录在检索期间发生了变化。");
          const pr = await this.#proj(t, it, rec, x);
          const pg: IdxPg = {
            f: +it[0]!.id, l: +it.at(-1)!.id, n: it.length, r0: rec, r1: pr.rec, b: pFp(pr.ms), fl: it.some(hasF),
            senders: new Map(pr.ms.map((m) => [senderId(m), m.author?.name ?? ""])),
          };
          ps.push(pg);
          la = pg.l;
          rec = pg.r1;
          if (want(pg)) {
            if (pg.fl && q.recentFilesFirst) cs.push({ c, t, pg });
            else q.collect(t, pr.ms);
          }
        }
      } finally {
        if (ps.length > ca.length && (idx.get(cid)?.at(-1)?.l ?? 0) <= la) idx.set(cid, ps);
      }
    }
    for (const { t, c, pg } of cs.sort((a, b) => b.pg.l - a.pg.l)) {
      ab(x);
      if (q.within(pg.f, pg.l)) q.collect(t, (await this.#proj(t, (await asc(c, pg.f, pg.l, pg.n, x)).items, pg.r0, x)).ms);
    }
  }
  async #topics(tid: string | undefined, x: Context, scope?: P.ConversationSearchInput["scope"]) {
    const ts = await this.source.topics(x);
    const live = new Set(ts.map((t) => t.conversationId));
    for (const id of this.#p.keys()) if (!live.has(id)) this.#p.delete(id);
    if (tid == null) return ts;
    rTop(tid);
    const current = ts.find((i) => i.id === tid) ?? noFnd("会话不存在或已删除。");
    if (scope !== "family") return [current];
    const parent = current.collaboration?.kind === "item" ? ts.find((t) => t.id === current.collaboration?.parentId) : current;
    if (current.archived || parent?.archived || parent?.collaboration?.kind !== "topic") badQ("无法检索此话题的全部事项。");
    return [parent, ...ts.filter((t) => !t.archived && t.collaboration?.kind === "item" && t.collaboration.parentId === parent.id)];
  }
  async #same(ts: Topic[], tid: string | undefined, x: Context, scope?: P.ConversationSearchInput["scope"]) {
    if (sSig(await this.#topics(tid, x, scope)) !== sSig(ts)) chg("会话范围已变化，请重新查询。");
  }
  async #withRev<T>(x: Context, fn: (rev: number) => Promise<T>) {
    for (;;) {
      ab(x);
      const rev = this.source.redactionRevision();
      const res = await fn(rev);
      if (this.source.redactionRevision() === rev) return res;
    }
  }
  search(i: P.ConversationSearchInput, x: Context = BG) {
    if (!i || !isStr(i.query) || (!i.view && !i.query.trim()) || i.query.length > 256 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(i.query)) badQ("请输入有效的搜索内容。");
    if (i.view != null && (!i.topicId || !["messages", "files", "media", "links"].includes(i.view))) badQ("聊天记录类型无效。");
    if (i.scope != null && (i.scope !== "family" || !i.view)) badQ("搜索范围无效。");
    if (i.sender != null && (!i.view || !isStr(i.sender) || !i.sender.trim() || i.sender.length > 200)) badQ("发送人无效。");
    if ([i.after, i.before].some((v) => v != null && (!i.view || !safeInt(v, 0))) ||
      (i.after != null && i.before != null && i.after >= i.before)) badQ("日期范围无效。");
    return this.#withRev(x, (rev) => this.#search(i, rev, x));
  }
  #assets(m: Vis, t: Topic) {
    const assets = new Map<string, P.ChatAttachment>();
    for (const part of P.getMessageParts(m)) {
      if (!("assetId" in part) || assets.has(part.assetId)) continue;
      const a = this.source.attachment(part.assetId, t.conversationId);
      if (!a || a.presentation === "diagram" || a.presentation === "voice" || (a.kind === "audio" && /^watch-voice-/i.test(a.name))) continue;
      assets.set(a.id, a);
    }
    return [...assets.values()];
  }
  async #search(i: P.ConversationSearchInput, rev: number, x: Context) {
    const q = norm(i.query.trim());
    const lim = pSz(i.limit, 30);
    const ts = await this.#topics(i.topicId, x, i.scope);
    const filesOnly = i.view === "files" || i.view === "media";
    const fileText = q && (i.view === "files" || i.view === "messages") ? fileTextSearch(this.source, q) : undefined;
    const sig = digest(["search", sSig(ts), q, i.topicId, i.view, i.scope, i.sender, i.after, i.before]);
    const cur = dCur(i.cursor, sig);
    if (cur && (cur.kind == null || cur.assetId != null || !ts.some((t) => t.id === cur.topicId))) bCur();
    const ms: Match[] = [];
    const add = (m: Match) => {
      if (cur && sOrd(m, { ...cur, kind: cur.kind! }) <= 0) return;
      ms.push(m);
      ms.sort(sOrd);
      if (ms.length > lim + 1) ms.pop();
    };
    const meta = (t: Topic) => ({ topicId: t.id, topicTitle: t.title, ...(t.archived ? { archived: true } : {}), ...(t.projectId ? { projectId: t.projectId } : {}) });
    if (!i.view) for (const t of ts) if (norm(t.title).includes(q)) add({ ...meta(t), kind: "topic", excerpt: t.title });
    if (ms.length <= lim) await this.#visit(ts, rev, {
      fp: filesOnly ? undefined : qFp(q), recentFilesFirst: Boolean(fileText),
      within: (f, l) => !(cur?.kind === "message" && f > cur.messageId) && (!ms[lim] || (ms[lim]!.messageId != null && l >= ms[lim]!.messageId!)),
      collect: (t, list) => {
        for (let index = list.length - 1; index >= 0; index--) {
          const m = list[index]!;
          if (!matchesHistoryFilters(m, i)) continue;
          const text = mTxt(m);
          if (i.view === "links" && !/https?:\/\//i.test(text)) continue;
          const textMatch = !filesOnly && norm(text).includes(q);
          if (!textMatch && !filesOnly && !fileText) continue;
          const files = i.view ? this.#assets(m, t).filter((a) =>
            (i.view !== "media" || a.kind === "image" || a.kind === "video") &&
            (textMatch || norm(a.name).includes(q) || fileText?.matches(a, t.conversationId)),
          ).map(({ id, name, size, kind }) => ({ id, name, size, kind })) : [];
          if (!textMatch && !files.length) continue;
          const excerpt = files.length && (!q || norm(m.text).includes(q) || files.some((a) => norm(a.name).includes(q))) ? m.text : text;
          add({ ...meta(t), kind: "message", messageId: m.id, role: m.role, excerpt: exc(excerpt, q),
            ...(m.createdAt != null ? { createdAt: m.createdAt } : {}), ...(m.author ? { author: m.author } : {}),
            ...(files.length ? { files } : {}) });
        }
      },
    }, x);
    await this.#same(ts, i.topicId, x, i.scope);
    const senders = new Map<string, string>();
    if (i.view) for (const t of ts) for (const p of this.#p.get(t.conversationId) ?? []) {
      for (const [id, name] of p.senders) senders.set(id, name);
    }
    const more = ms.length > lim;
    if (more) ms.pop();
    const la = ms.at(-1);
    return { items: ms, ...(i.view ? { senders: Array.from(senders, ([id, name]) => ({ id, name })) } : {}),
      ...(fileText?.partial ? { partialFileText: true } : {}),
      ...(more && la ? { nextCursor: eCur({ version: 1, signature: sig, topicId: la.topicId, kind: la.kind, messageId: la.messageId ?? 0 }) } : {}) };
  }
  async messageWindow(tid: string, mid: number, x: Context = BG): Promise<P.ConversationMessageWindow> {
    rI(mid, "消息位置");
    const ts = await this.#topics(rTop(tid), x);
    const t = ts[0]!;
    const c = await this.#conv(t.conversationId, x);
    const [old, nw] = await Promise.all([c.entries({ maxEntryId: eId(mid) }, 61, undefined, x), c.entries({ minEntryId: eId(mid + 1), order: "ascending" }, 30, undefined, x)]);
    const es = [...old.items].reverse().concat(nw.items);
    const ids = new Set(es.map((e) => +e.id));
    let pre: Rec | undefined;
    if (!es.some((e) => +e.id <= mid && ST.isRecoveryInputBoundary(e)) && es[0] && +es[0].id > 1) {
      const q = { maxEntryId: eId(+es[0].id - 1) };
      for (let pg = await c.entries(q, 200, undefined, x); ; pg = await c.entries(q, 200, pg.next, x)) {
        ab(x);
        if ((pre = pg.items.find(ST.isRecoveryInputBoundary)) || !pg.next) break;
      }
    }
    const ms = (await this.source.project(pre ? [pre, ...es] : es, t.conversationId, x)).filter((i) => ids.has(i.id) && isVis(i));
    if (!ms.some((i) => i.id === mid)) qErr(404, "conversation_message_not_found", "原消息不存在或已不可用。");
    await this.#same(ts, tid, x);
    return { topicId: tid, conversationId: t.conversationId, messageId: mid, messages: ms, ...(old.next && old.items.at(-1) ? { beforeEntryId: +old.items.at(-1)!.id } : {}), hasMore: !!old.next };
  }
  files(tid: string, i: { cursor?: string; limit?: number } = {}, x: Context = BG) { return this.#withRev(x, (rev) => this.#files(tid, i, rev, x)); }
  async #files(tid: string, i: { cursor?: string; limit?: number }, rev: number, x: Context) {
    const ts = await this.#topics(rTop(tid), x);
    const t = ts[0]!;
    const lim = pSz(i.limit, 50);
    const sig = digest(["files", sSig(ts)]);
    const cur = dCur(i.cursor, sig);
    if (cur && (cur.topicId !== tid || !isStr(cur.assetId) || cur.kind != null)) bCur();
    const as = new Map<string, CFile>();
    await this.#visit(ts, rev, {
      within: () => true,
      collect: (_t, list) => {
        for (const m of list) for (const a of this.#assets(m, t)) {
          if ((as.get(a.id)?.messageId ?? -1) >= m.id) continue;
          as.set(a.id, { asset: a, messageId: m.id, role: m.role, ...(m.createdAt != null ? { createdAt: m.createdAt } : {}) });
        }
      },
    }, x);
    await this.#same(ts, tid, x);
    const all = [...as.values()].sort(fOrd);
    const rem = cur ? all.filter((z) => fOrd(z, { messageId: cur.messageId, asset: { id: cur.assetId! } } as CFile) > 0) : all;
    const it = rem.slice(0, lim);
    const la = it.at(-1);
    return { items: it, total: all.length, ...(rem.length > lim && la ? { nextCursor: eCur({ version: 1, signature: sig, topicId: tid, messageId: la.messageId, assetId: la.asset.id }) } : {}) };
  }
}
