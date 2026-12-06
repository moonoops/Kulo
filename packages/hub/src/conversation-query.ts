import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { safeInt, sha256 } from "./capability-helpers.js";
import { asRecord } from "./core/validation.js";
import { isRecoveryInputBoundary as isBound, WorkerRecoveryEntry } from "./state.js";
import { ContentPublicationEntry, KuloUserEntry } from "./ui-cards.js";
import { parseUserEntryContent } from "./uploads.js";

type Topic = P.TopicSummary;
type Rec = D.EntryRecord;
type Conv = D.Conversation;
type Match = P.ConversationSearchMatch;
type CFile = P.ConversationFile;
export class ConversationQueryError extends Error {
  override readonly name = "ConversationQueryError";
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export interface ConversationQuerySource {
  topics(context: Ctx): Promise<Topic[]>;
  conversation(id: number, context: Ctx): Promise<Conv | undefined>;
  project(entries: readonly Rec[], conversationId: number, context: Ctx): Promise<P.ChatDisplayItem[]>;
  attachment(assetId: string, conversationId: number): P.ChatAttachment | undefined;
  redactionRevision(): number;
}
type Vis = P.ChatDisplayItem & { role: "user" | "assistant" };
type SM = Pick<Match, "kind" | "messageId" | "topicId">;
type FIn = { cursor?: string; limit?: number };
type QCur = { version: 1; signature: string; topicId: string; kind?: "topic" | "message"; messageId: number; assetId?: string };
type IdxPg = { f: number; l: number; n: number; r0: boolean; r1: boolean; fl: boolean; b: Uint32Array };
type PgQ = { fp?: number[]; within(f: number, l: number): boolean; collect(t: Topic, ms: Vis[]): void };

function err(s: number, c: string, m: string): never { throw new ConversationQueryError(s, c, m); }
function badQ(m: string): never { err(400, "invalid_conversation_query", m); }
function bCur(): never { err(400, "invalid_conversation_cursor", "分页位置无效。"); }
function chg(m: string): never { err(409, "conversation_query_changed", m); }
function noFnd(m: string): never { err(404, "conversation_not_found", m); }
const isS = (v: unknown): v is string => typeof v === "string";
const eId = (n: number) => n as D.EntryId;
const hash = (v: unknown) => sha256(JSON.stringify(v));
const fold = (v: string) => v.normalize("NFKC").toLocaleLowerCase();
const ab = (x: Ctx) => x.abortSignal?.throwIfAborted();
const asc = (c: Conv, min: number, max: number, n: number, x: Ctx) =>
  c.entries({ order: "ascending", minEntryId: eId(min), maxEntryId: eId(max) }, n, undefined, x);
const isVis = (i: P.ChatDisplayItem): i is Vis =>
  i.role === "user" ? !(!i.requestId && P.isLegacyRelayDisplayText(i.text)) : i.role === "assistant" && !!(i.text || i.parts?.length || i.attachments?.length);
const mTxt = (i: Vis) => [...new Set([i.text, ...P.getMessageParts(i).map((p) =>
  p.type === "code" ? p.code : "assetId" in p ? [p.fallbackText, p.caption, p.asset?.name].filter(Boolean).join("\n") : P.messagePartFallback(p),
)].filter(Boolean))].join("\n");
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
  for (const m of ms) grams(fold(mTxt(m)), 1, (x) => { b[x >>> 5] = b[x >>> 5]! | (1 << (x & 31)); });
  return b;
}
function hasF(e: Rec) {
  if (ContentPublicationEntry.is(e)) return e.data.parts.some((p) => "assetId" in p);
  if (!KuloUserEntry.is(e) && !D.UserEntry.is(e)) return false;
  const d = asRecord(e.data);
  if (Array.isArray(d?.attachments) && d.attachments.length) return true;
  const m = e.model?.[0];
  return m?.role === "user" && parseUserEntryContent(m.content).attachments.length > 0;
}
const hitP = (p: IdxPg, fp: number[]) => p.fl || fp.every((b) => (p.b[b >>> 5]! & (1 << (b & 31))) !== 0);
const rI = (v: unknown, l: string, max?: number) => safeInt(v, 1, max) ? v : badQ(`${l}无效。`);
const rTop = (v: unknown) => isS(v) && v && v.length <= 160 && !/[\x00-\x20\x7f/]/.test(v) ? v : badQ("会话编号无效。");
export function decodeConversationTopicId(value: string) {
  try { return rTop(decodeURIComponent(value)); } catch (e) {
    if (e instanceof ConversationQueryError) throw e;
    badQ("会话编号无效。");
  }
}
const pSz = (v: unknown, fb: number) => v == null ? fb : rI(v, "结果数量", 100);
const sSig = (ts: Topic[]) => hash(ts.map((t) => [t.id, t.conversationId, t.title, !!t.archived, t.projectId ?? null]).sort((a, b) => `${a[0]}`.localeCompare(`${b[0]}`)));
function dCur(v: string | undefined, sig: string): QCur | undefined {
  if (v == null) return;
  if (!isS(v) || v.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(v)) bCur();
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(v, "base64url").toString("utf8")); } catch { bCur(); }
  const c = raw as Partial<QCur> | null;
  if (!c || c.version !== 1 || !isS(c.signature) || !isS(c.topicId) || !safeInt(c.messageId, 0)
    || (c.kind != null && c.kind !== "topic" && c.kind !== "message") || (c.assetId != null && (!isS(c.assetId) || c.assetId.length > 160))) bCur();
  if (c.signature !== sig) chg("查询范围已变化，请重新搜索。");
  return c as QCur;
}
const eCur = (c: QCur) => Buffer.from(JSON.stringify(c)).toString("base64url");
const sOrd = (a: SM, b: SM) => +(a.kind === "message") - +(b.kind === "message") || (b.messageId ?? 0) - (a.messageId ?? 0) || a.topicId.localeCompare(b.topicId);
const fOrd = (a: CFile, b: CFile) => b.messageId - a.messageId || a.asset.id.localeCompare(b.asset.id);
function exc(t: string, q: string) {
  const d = t.normalize("NFKC");
  const f = Math.max(0, fold(d).indexOf(q) - 90);
  const to = Math.min(d.length, f + 360);
  return `${f ? "…" : ""}${d.slice(f, to)}${to < d.length ? "…" : ""}`;
}

export class ConversationQueries {
  #p = new Map<number, IdxPg[]>();
  #rev = -1;
  constructor(readonly source: ConversationQuerySource) {}
  get #s() { return this.source; }
  async #conv(id: number, x: Ctx) { return (await this.#s.conversation(id, x)) ?? noFnd("会话记录不存在。"); }
  async #proj(t: Topic, es: readonly Rec[], rec: boolean, x: Ctx) {
    const kept = es.filter((e) => {
      if (WorkerRecoveryEntry.is(e)) rec = true;
      else if (isBound(e)) rec = false;
      return !rec || (!D.AssistantEntry.is(e) && !D.ToolResultEntry.is(e));
    });
    return { ms: (await this.#s.project(kept, t.conversationId, x)).filter(isVis), rec };
  }
  async #visit(ts: Topic[], rev: number, q: PgQ, x: Ctx) {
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
          const pg: IdxPg = { f: +it[0]!.id, l: +it.at(-1)!.id, n: it.length, r0: rec, r1: pr.rec, b: pFp(pr.ms), fl: it.some(hasF) };
          ps.push(pg);
          la = pg.l;
          rec = pg.r1;
          if (want(pg)) q.collect(t, pr.ms);
        }
      } finally { if (ps.length > ca.length && (idx.get(cid)?.at(-1)?.l ?? 0) <= la) idx.set(cid, ps); }
    }
    for (const { t, c, pg } of cs.sort((a, b) => b.pg.l - a.pg.l)) {
      ab(x);
      if (q.within(pg.f, pg.l)) q.collect(t, (await this.#proj(t, (await asc(c, pg.f, pg.l, pg.n, x)).items, pg.r0, x)).ms);
    }
  }
  async #topics(tid: string | undefined, x: Ctx) {
    const ts = await this.#s.topics(x);
    const live = new Set(ts.map((t) => t.conversationId));
    for (const id of this.#p.keys()) if (!live.has(id)) this.#p.delete(id);
    if (tid == null) return ts;
    rTop(tid);
    return [ts.find((i) => i.id === tid) ?? noFnd("会话不存在或已删除。")];
  }
  async #same(ts: Topic[], tid: string | undefined, x: Ctx) { if (sSig(await this.#topics(tid, x)) !== sSig(ts)) chg("会话范围已变化，请重新查询。"); }
  async #withRev<T>(x: Ctx, fn: (rev: number) => Promise<T>) {
    for (;;) {
      ab(x);
      const rev = this.#s.redactionRevision();
      const res = await fn(rev);
      if (this.#s.redactionRevision() === rev) return res;
    }
  }
  search(i: P.ConversationSearchInput, x: Ctx = BG) {
    if (!i || !isS(i.query) || !i.query.trim() || i.query.length > 256 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(i.query)) badQ("请输入有效的搜索内容。");
    return this.#withRev(x, (rev) => this.#search(i, rev, x));
  }
  async #search(i: P.ConversationSearchInput, rev: number, x: Ctx) {
    const q = fold(i.query.trim());
    const lim = pSz(i.limit, 30);
    const ts = await this.#topics(i.topicId, x);
    const sig = hash(["search", sSig(ts), q, i.topicId ?? null]);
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
    for (const t of ts) if (fold(t.title).includes(q)) add({ ...meta(t), kind: "topic", excerpt: t.title });
    if (ms.length <= lim) await this.#visit(ts, rev, {
      fp: qFp(q),
      within: (f, l) => !(cur?.kind === "message" && f > cur.messageId) && (!ms[lim] || (ms[lim]!.messageId != null && l >= ms[lim]!.messageId!)),
      collect: (t, list) => {
        for (const m of list) {
          const text = mTxt(m);
          if (fold(text).includes(q)) {
            add({ ...meta(t), kind: "message", messageId: m.id, role: m.role, ...(m.createdAt != null ? { createdAt: m.createdAt } : {}), excerpt: exc(text, q) });
          }
        }
      },
    }, x);
    await this.#same(ts, i.topicId, x);
    const more = ms.length > lim;
    if (more) ms.pop();
    const la = ms.at(-1);
    return { items: ms, ...(more && la ? { nextCursor: eCur({ version: 1, signature: sig, topicId: la.topicId, kind: la.kind, messageId: la.messageId ?? 0 }) } : {}) };
  }
  async messageWindow(tid: string, mid: number, x: Ctx = BG): Promise<P.ConversationMessageWindow> {
    rI(mid, "消息位置");
    const ts = await this.#topics(rTop(tid), x);
    const t = ts[0]!;
    const c = await this.#conv(t.conversationId, x);
    const [old, nw] = await Promise.all([
      c.entries({ maxEntryId: eId(mid) }, 61, undefined, x),
      c.entries({ minEntryId: eId(mid + 1), order: "ascending" }, 30, undefined, x),
    ]);
    const es = [...old.items].reverse().concat(nw.items);
    const ids = new Set(es.map((e) => +e.id));
    let pre: Rec | undefined;
    if (!es.some((e) => +e.id <= mid && isBound(e)) && es[0] && +es[0].id > 1) {
      const q = { maxEntryId: eId(+es[0].id - 1) };
      for (let pg = await c.entries(q, 200, undefined, x); ; pg = await c.entries(q, 200, pg.next, x)) {
        ab(x);
        if ((pre = pg.items.find(isBound)) || !pg.next) break;
      }
    }
    const ms = (await this.#s.project(pre ? [pre, ...es] : es, t.conversationId, x)).filter((i) => ids.has(i.id) && isVis(i));
    if (!ms.some((i) => i.id === mid)) err(404, "conversation_message_not_found", "原消息不存在或已不可用。");
    await this.#same(ts, tid, x);
    return {
      topicId: tid, conversationId: t.conversationId, messageId: mid, messages: ms,
      ...(old.next && old.items.at(-1) ? { beforeEntryId: +old.items.at(-1)!.id } : {}), hasMore: !!old.next,
    };
  }
  files(tid: string, i: FIn = {}, x: Ctx = BG) { return this.#withRev(x, (rev) => this.#files(tid, i, rev, x)); }
  async #files(tid: string, i: FIn, rev: number, x: Ctx) {
    const ts = await this.#topics(rTop(tid), x);
    const t = ts[0]!;
    const lim = pSz(i.limit, 50);
    const sig = hash(["files", sSig(ts)]);
    const cur = dCur(i.cursor, sig);
    if (cur && (cur.topicId !== tid || !isS(cur.assetId) || cur.kind != null)) bCur();
    const as = new Map<string, CFile>();
    await this.#visit(ts, rev, {
      within: () => true,
      collect: (_t, list) => {
        for (const m of list) for (const p of P.getMessageParts(m)) {
          if (!("assetId" in p)) continue;
          const a = this.#s.attachment(p.assetId, t.conversationId);
          const skip = !a || a.presentation === "diagram" || a.presentation === "voice" || (a.kind === "audio" && /^watch-voice-/i.test(a.name));
          if (skip || (as.get(a.id)?.messageId ?? -1) >= m.id) continue;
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
