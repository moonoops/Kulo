import {
  threadSendKey, sameThreadSend, parseStandaloneDeviceInvitation, redactDeviceInvitationText, SENSITIVE_TEXT_REDACTION,
  type ChatAttachment, type ChatDisplayItem, type ChatReplyReference, type ClientToHubMessage, type TicketRecord,
} from "@kulo/protocol";
import { translate as tr } from "../../kulo-i18n";
import type { DraftAttachment } from "../../kulo-composer";

export const legacyInvitationCode = "device_invitation_requires_paste";
export const legacyMentionCode = "workspace_mention_requires_selection";
type ChatAct = "chat.send" | "chat.abort" | "chat.retry";
type CmdAct = "ticket.steer" | "ticket.retry" | "ticket.stop" | "ticket.close" | "schedule.stop" | "schedule.delete";
export type ReliableEnvelopeInput = Extract<ClientToHubMessage, { type: ChatAct | CmdAct }>;
export type ReliableEnvelope =
  | (Extract<ReliableEnvelopeInput, { type: ChatAct }> & { requestId: string; topicId: string })
  | (Extract<ReliableEnvelopeInput, { type: CmdAct }> & { commandId: string });
export interface ReliableOutboxAck { deduplicated?: boolean; topicId?: string; conversationId?: number; ticketId?: string; submissionId?: number; delivery?: "queued" | "accepted" }
export interface ReliableOutboxMetadata {
  topicId?: string; draftKey?: string; rawUserText?: string; draftAttachments?: DraftAttachment[];
  replacesFailed?: { id: string; sequence: number; scope: string }; projectBinding?: string | null;
}
export interface ReliableOutboxRecord {
  id: string; scope: string; sequence: number; createdAt: number; envelope: ReliableEnvelope;
  metadata?: ReliableOutboxMetadata; state: "queued" | "sending" | "accepted" | "failed";
  attempt: number; nextAttemptAt: number; error?: string; errorCode?: string; ack?: ReliableOutboxAck;
}
export interface ReliableOutboxStorageEvent { scope: string; accepted?: { id: string; sequence: number; ack: ReliableOutboxAck }; removed?: { id: string; sequence: number } }
export type ReliableOutboxStorage = ReturnType<typeof buildStorage>;
export interface ReliableOutboxOptions {
  storage: ReliableOutboxStorage; scope: string;
  transmit: (envelope: ReliableEnvelope, projectBinding?: string | null) => Promise<ReliableOutboxAck>;
  isTransient: (error: unknown) => boolean; onError?: (error: Error) => void; now?: () => number;
  retryBaseMs?: number; maxRetryMs?: number; leaseMs?: number; ownerId?: string; ownsStorage?: boolean;
}
export interface PendingWsAcknowledgement<Result> {
  action: ClientToHubMessage["type"]; promise: Promise<Result>;
  resolve: (result: Result) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>;
}

const ACTIONS = new Set<string>(["chat.send", "chat.abort", "chat.retry", "ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "schedule.stop", "schedule.delete"]);
const SEMANTIC = new Set(["request_intent_conflict", "outbox_edit_conflict", "outbox_remove_conflict", "outbox_request_missing", legacyInvitationCode, legacyMentionCode]);
const uid = () => globalThis.crypto?.randomUUID?.() ?? [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((v) => v.toString(16).padStart(2, "0")).join("");
const copy = <T>(v: T): T => structuredClone(v);
const idOf = (e: ReliableEnvelope) => ("commandId" in e ? e.commandId : e.requestId);
const coded = (msg: string, code?: string) => Object.assign(new Error(msg), code !== undefined ? { code } : {});
const asErr = (v: unknown, fb: string) => (v instanceof Error ? v : new Error(fb));
const failErr = (r: ReliableOutboxRecord) => coded(r.error || "请求被中枢拒绝", r.errorCode);
const isSemantic = (e: unknown) => Boolean(e && typeof e === "object" && "code" in e && SEMANTIC.has(String(e.code)));
const safeCall = (fn: () => void, msg: string) => {
  try { fn(); }
  catch (e) { console.error(msg, e); }
};

export const isReliableEnvelope = (m: ClientToHubMessage): m is ReliableEnvelopeInput =>
  ACTIONS.has(m.type) && !(m.type === "chat.retry" && "retryOf" in m);
export const newDeliveryId = (prefix: string) => `${prefix}:${uid()}`;
export const reliableEnvelopeId = (m: ReliableEnvelopeInput) => (("commandId" in m ? m.commandId : "requestId" in m ? m.requestId : "") ?? "").trim();
export const restoreDraftAttachments = (id: string, atts?: readonly ChatAttachment[]): DraftAttachment[] =>
  (atts ?? []).map((a) => ({ localId: `restored:${id}:${a.id}`, status: "ready", name: a.name, mimeType: a.mimeType, size: a.size, kind: a.kind, attachment: a }));

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
export function deliveryIntentKey(msg: ClientToHubMessage): string {
  const { requestId: _r, commandId: _c, ...payload } = msg as ClientToHubMessage & { requestId?: string; commandId?: string };
  return canonicalJson(payload);
}
export function withReliableId(msg: ReliableEnvelopeInput): ReliableEnvelope {
  if (msg.type.startsWith("chat.")) {
    const m = msg as Extract<ReliableEnvelopeInput, { type: ChatAct }>;
    const topicId = m.topicId?.trim();
    if (!topicId) throw new Error("待发消息必须指定所属话题");
    return { ...m, topicId, requestId: m.requestId?.trim() || newDeliveryId("web") };
  }
  const m = msg as Extract<ReliableEnvelopeInput, { type: CmdAct }>;
  if (!m.ticketId.trim()) throw new Error("待发指令必须指定所属任务");
  return { ...m, commandId: m.commandId?.trim() || newDeliveryId("cmd") };
}
export function redactChatInvitation(content: string, reply?: ChatReplyReference, rawUserText?: string, error?: string) {
  const toks = new Set<string>();
  const scan = (v?: string) => (v === undefined ? undefined : redactDeviceInvitationText(v, (f) => f.forEach((x) => toks.add(x))));
  const [c, r, raw, err] = [scan(content)!, scan(reply?.text), scan(rawUserText), scan(error)];
  const list = [...toks].sort((a, b) => b.length - a.length);
  const pats: RegExp[] = [];
  for (let i = 0; i < list.length; i += 256) pats.push(new RegExp(list.slice(i, i + 256).join("|"), "g"));
  const hide = (v?: string) => (v === undefined ? undefined : pats.reduce((a, p) => a.replace(p, SENSITIVE_TEXT_REDACTION), v));
  const rText = hide(r);
  return { content: hide(c)!, rawUserText: hide(raw), error: hide(err), replyTo: reply && rText !== undefined && reply.text !== rText ? { ...reply, text: rText } : reply };
}
function redactOutbox(envelope: ReliableEnvelope, metadata?: ReliableOutboxMetadata, error?: string) {
  if (envelope.type !== "chat.send" && envelope.type !== "ticket.steer") return { envelope, metadata, error };
  const text = envelope.type === "chat.send" ? envelope.content : envelope.text;
  const safe = redactChatInvitation(text, envelope.replyTo, metadata?.rawUserText, error);
  const nextEnv = safe.content === text && safe.replyTo === envelope.replyTo ? envelope
    : envelope.type === "chat.send" ? { ...envelope, content: safe.content, replyTo: safe.replyTo } : { ...envelope, text: safe.content, replyTo: safe.replyTo };
  return { envelope: nextEnv, metadata: metadata && safe.rawUserText !== metadata.rawUserText ? { ...metadata, rawUserText: safe.rawUserText } : metadata, error: safe.error };
}
export function migrateOutboxInvitation(rec: ReliableOutboxRecord): ReliableOutboxRecord {
  const { envelope, metadata, error } = redactOutbox(rec.envelope, rec.metadata, rec.error);
  if (rec.envelope === envelope && rec.metadata === metadata && rec.error === error) return rec;
  const solo = rec.state !== "accepted" && rec.envelope.type === "chat.send" && !rec.envelope.replyTo && !rec.envelope.attachments?.length && parseStandaloneDeviceInvitation(rec.envelope.content);
  return solo ? { ...rec, envelope, metadata, state: "failed", nextAttemptAt: 0, errorCode: legacyInvitationCode, error: "请在主 Kulo 重新复制并发送接入邀请。" } : { ...rec, envelope, metadata, error };
}
// Versions through v3 guessed recipients from names. Keep old request IDs
// intact for late receipts. Only an edit can safely choose a group audience.
export function migrateOutboxMentions(rec: ReliableOutboxRecord): ReliableOutboxRecord {
  const m = rec.envelope;
  if (m.type !== "chat.send" || !m.workspaceMentions?.length || rec.state === "accepted" ||
      rec.errorCode === legacyInvitationCode || rec.errorCode === legacyMentionCode) return rec;
  if (m.expectedWorkspaceRevision === undefined) {
    if (rec.attempt && rec.state !== "failed") return rec;
    const { workspaceMentions: _mentions, ...envelope } = m;
    return { ...rec, envelope };
  }
  return { ...rec, state: "failed", nextAttemptAt: 0, errorCode: legacyMentionCode,
    error: tr("请编辑这条旧消息，重新选择要点名的成员。", "Edit this older message to choose whom to mention.") };
}
export function sendWithAcknowledgement<Result>(
  pending: Map<string, PendingWsAcknowledgement<Result>>, key: string, action: ClientToHubMessage["type"],
  send: () => void, timeoutError: () => Error, timeoutMs: number,
): Promise<Result> {
  const cur = pending.get(key);
  if (cur) return cur.action === action ? cur.promise : Promise.reject(new Error("消息标识正在用于另一项请求"));
  let settle!: [(r: Result) => void, (e: Error) => void];
  const promise = new Promise<Result>((res, rej) => void (settle = [res, rej]));
  const done = (fn: () => void) => {
    clearTimeout(req.timer);
    pending.delete(key);
    fn();
  };
  const req: PendingWsAcknowledgement<Result> = {
    action, promise, resolve: (r) => done(() => settle[0](r)), reject: (e) => done(() => settle[1](e)),
    timer: setTimeout(() => req.reject(timeoutError()), timeoutMs),
  };
  pending.set(key, req);
  try { send(); }
  catch (e) { req.reject(asErr(e, "发送 WebSocket 消息失败")); }
  return promise;
}

type Lease = { scope: string; owner: string; expiresAt: number };
type Receipt = { scope: string; id: string; sequence: number; ack: ReliableOutboxAck };
type Maybe<T> = T | Promise<T>;
type StoreOps = {
  list(s: string): Maybe<ReliableOutboxRecord[]>;
  get(s: string, id: string): Maybe<ReliableOutboxRecord | undefined>;
  add(v: Omit<ReliableOutboxRecord, "sequence">): Maybe<number>;
  put(v: ReliableOutboxRecord): Maybe<unknown>;
  del(seq: number): Maybe<unknown>;
  lease(s: string, next?: Lease | null): Maybe<Lease | undefined>;
  receipt(s: string, id: string, next?: Receipt): Maybe<Receipt | undefined>;
};
type RunTx = <T>(stores: string[], mode: IDBTransactionMode, fn: (ops: StoreOps) => Maybe<T>) => Promise<T>;
type EmitRes<T> = { out: T; ev?: Omit<ReliableOutboxStorageEvent, "scope"> };
const editConflict = () => coded("原消息已变更，请重新选择需要编辑的失败消息", "outbox_edit_conflict");
const then = <A, B>(v: Maybe<A>, f: (a: A) => Maybe<B>): Maybe<B> => (v instanceof Promise ? v.then(f) : f(v));
const notifyAll = (ls: Set<(e: ReliableOutboxStorageEvent) => void>, ev: ReliableOutboxStorageEvent) =>
  ls.forEach((fn) => safeCall(() => fn(copy(ev)), "待发消息已保存，但状态通知失败"));
function mapOp<V>(m: Map<string, V>, k: string, next?: V | null): V | undefined {
  if (next === null) m.delete(k);
  else if (next !== undefined) m.set(k, copy(next));
  const val = next === null ? undefined : (next ?? m.get(k));
  return val !== undefined ? copy(val) : undefined;
}

function buildStorage(runTx: RunTx, ls: Set<(e: ReliableOutboxStorageEvent) => void>, emit: (e: ReliableOutboxStorageEvent) => void, close?: () => void) {
  const ro = <T>(s: string[], fn: (tx: StoreOps) => Maybe<T>) => runTx(s, "readonly", fn);
  const rw = async <T>(s: string[], scope: string, fn: (tx: StoreOps) => Maybe<EmitRes<T>>): Promise<T> => {
    const res = await runTx(s, "readwrite", fn);
    if (res.ev) emit({ scope, ...res.ev });
    return res.out;
  };
  const onRec = <T>(s: string[], scope: string, id: string, fn: (tx: StoreOps, cur?: ReliableOutboxRecord) => Maybe<EmitRes<T>>) =>
    rw(s, scope, (tx) => then(tx.get(scope, id), (cur) => fn(tx, cur)));
  const putRec = <T>(tx: StoreOps, rec: ReliableOutboxRecord, out: T, ev: Omit<ReliableOutboxStorageEvent, "scope"> = {}): Maybe<EmitRes<T>> =>
    then(tx.put(rec), () => ({ out, ev }));
  return {
    list: (s: string) => ro(["messages"], (tx) => then(tx.list(s), (rows) => rows.sort((a, b) => a.sequence - b.sequence))),
    get: (s: string, id: string) => ro(["messages"], (tx) => tx.get(s, id)),
    lookup: (s: string, id: string) => ro(["messages", "receipts"], (tx) =>
      then(tx.get(s, id), (record) => then(tx.receipt(s, id), (receipt) => ({ ...(record ? { record } : {}), ...(receipt ? { receipt } : {}) })))),
    enqueue: (s: string, env: ReliableEnvelope, meta: ReliableOutboxMetadata | undefined, now: number) =>
      onRec(["messages"], s, idOf(env), (tx, existing) => {
        const rep = meta?.replacesFailed;
        const finish = (src?: ReliableOutboxRecord): Maybe<EmitRes<ReliableOutboxRecord>> => {
          if (rep && (rep.scope !== s || rep.id === idOf(env) || !Number.isSafeInteger(rep.sequence) || rep.sequence <= 0 || !src || src.scope !== s || src.id !== rep.id || src.sequence !== rep.sequence || src.state !== "failed")) {
            throw editConflict();
          }
          if (existing) {
            if (rep) throw editConflict();
            if (canonicalJson(existing.envelope) !== canonicalJson(env)) throw coded("同一消息标识不能用于不同内容", "request_intent_conflict");
            return { out: existing, ev: {} };
          }
          const { replacesFailed: _r, ...dm } = meta ?? {};
          const val: Omit<ReliableOutboxRecord, "sequence"> = { id: idOf(env), scope: s, envelope: copy(env), ...(meta ? { metadata: copy(dm) } : {}), createdAt: now, state: "queued", attempt: 0, nextAttemptAt: now };
          return then(tx.add(val), (sequence) => {
            const out = { ...val, sequence };
            return src ? then(tx.del(src.sequence), () => ({ out, ev: { removed: { id: src.id, sequence: src.sequence } } })) : { out, ev: {} };
          });
        };
        return rep ? then(tx.get(s, rep.id), finish) : finish();
      }),
    claim: (s: string, owner: string, now: number, leaseMs: number) =>
      rw<{ record?: ReliableOutboxRecord; waitUntil?: number }>(["messages", "leases"], s, (tx) =>
        then(tx.list(s), (rows) => {
          const head = rows.sort((a, b) => a.sequence - b.sequence).find((r) => r.state === "queued" || r.state === "sending");
          if (!head) return { out: {} };
          return then(tx.lease(s), (l) => {
            const at = Math.max(head.nextAttemptAt, l && l.owner !== owner ? l.expiresAt : 0);
            if (at > now) return { out: { waitUntil: at } };
            const record: ReliableOutboxRecord = { ...head, state: "sending", attempt: head.attempt + 1, nextAttemptAt: now, error: undefined, errorCode: undefined };
            return then(tx.put(record), () => then(tx.lease(s, { scope: s, owner, expiresAt: now + leaseMs }), () => ({ out: { record }, ev: {} })));
          });
        })),
    renew: (s: string, owner: string, now: number, leaseMs: number) => runTx(["leases"], "readwrite", (tx) =>
      then(tx.lease(s), (l) => (l?.owner === owner ? then(tx.lease(s, { scope: s, owner, expiresAt: now + leaseMs }), () => true) : false))),
    accept: (s: string, id: string, ack: ReliableOutboxAck, seq?: number) =>
      onRec<ReliableOutboxRecord | undefined>(["messages", "receipts"], s, id, (tx, cur) => {
        const srcSeq = seq ?? cur?.sequence;
        if (srcSeq === undefined) return { out: cur };
        const savedAck = cur?.sequence === srcSeq && cur.state === "accepted" && cur.ack ? cur.ack : ack;
        const ev = { accepted: { id, sequence: srcSeq, ack: savedAck } };
        return then(tx.receipt(s, id), (r) =>
          then((r?.sequence ?? 0) <= srcSeq ? tx.receipt(s, id, { scope: s, id, sequence: srcSeq, ack: copy(savedAck) }) : undefined, () => {
            if (!cur || cur.sequence !== srcSeq || cur.state === "accepted") return { out: cur, ev };
            const next: ReliableOutboxRecord = { ...cur, state: "accepted", ack: copy(ack), error: undefined, errorCode: undefined };
            return putRec(tx, next, next, ev);
          }));
      }),
    fail: (s: string, id: string, owner: string, error: string, code: string | undefined, retryAt?: number, seq?: number) =>
      onRec<void>(["messages", "leases"], s, id, (tx, cur) => {
        if (!cur || cur.state === "accepted" || (seq !== undefined && cur.sequence !== seq)) return { out: undefined };
        return then(tx.lease(s), (l) => (l?.owner === owner
          ? putRec(tx, { ...cur, state: retryAt === undefined ? "failed" : "queued", error, errorCode: code, nextAttemptAt: retryAt ?? 0 }, undefined)
          : { out: undefined }));
      }),
    retry: (s: string, id: string, now: number) => onRec(["messages"], s, id, (tx, cur) => {
      if (!cur) throw coded("待发请求不存在", "outbox_request_missing");
      if (cur.errorCode === legacyInvitationCode || cur.errorCode === legacyMentionCode) throw coded(cur.error ?? "", cur.errorCode);
      if (cur.state === "accepted" || cur.state === "sending") return { out: cur, ev: {} };
      const next: ReliableOutboxRecord = { ...cur, state: "queued", nextAttemptAt: now, error: undefined, errorCode: undefined };
      return putRec(tx, next, next);
    }),
    release: (s: string, owner: string) => rw<void>(["leases"], s, (tx) =>
      then(tx.lease(s), (l) => (l?.owner === owner ? then(tx.lease(s, null), () => ({ out: undefined, ev: {} })) : { out: undefined }))),
    removeAccepted: (s: string, ids: readonly string[], sequence?: number) => rw<void>(["messages"], s, (tx) =>
      then(ids.reduce<Maybe<unknown>>((ch, id) => then(ch, () => then(tx.get(s, id), (r) => (r?.state === "accepted" && (sequence === undefined || sequence === r.sequence) ? tx.del(r.sequence) : undefined))), undefined), () => ({ out: undefined, ev: {} }))),
    remove: (s: string, id: string, sequence?: number) => onRec<void>(["messages"], s, id, (tx, rec) => {
      if (!rec) return { out: undefined };
      if (sequence !== undefined && rec.sequence !== sequence) {
        throw coded(tr("这条未发送的消息已变更，请重新选择。", "This unsent message changed. Select it again."), "outbox_remove_conflict");
      }
      if (rec.state !== "failed") throw coded("只能移除发送失败的请求", "outbox_remove_conflict");
      return then(tx.del(rec.sequence), () => ({ out: undefined, ev: { removed: { id, sequence: rec.sequence } } }));
    }),
    subscribe(fn: (event: ReliableOutboxStorageEvent) => void) {
      ls.add(fn);
      return () => void ls.delete(fn);
    },
    ...(close ? { close } : {}),
  };
}

export function createMemoryOutboxStorage(): ReliableOutboxStorage {
  let seq = 0;
  const recs = new Map<number, ReliableOutboxRecord>();
  const receipts = new Map<string, Receipt>();
  const leases = new Map<string, Lease>();
  const ls = new Set<(e: ReliableOutboxStorageEvent) => void>();
  const ops: StoreOps = {
    list: (s) => copy([...recs.values()].filter((r) => r.scope === s)),
    get: (s, id) => {
      const r = [...recs.values()].find((i) => i.scope === s && i.id === id);
      return r ? copy(r) : undefined;
    },
    add: (v) => {
      const n = ++seq;
      recs.set(n, copy({ ...v, sequence: n }));
      return n;
    },
    put: (v) => void recs.set(v.sequence, copy(v)),
    del: (n) => void recs.delete(n),
    lease: (s, next) => mapOp(leases, s, next),
    receipt: (s, id, next) => mapOp(receipts, JSON.stringify([s, id]), next),
  };
  return buildStorage(async (_s, _m, fn) => copy(await fn(ops)), ls, (e) => notifyAll(ls, e));
}

const idbReq = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((res, rej) => Object.assign(req, { onsuccess: () => res(req.result), onerror: () => rej(req.error) }));

export function createIndexedDbOutboxStorage(options: { databaseName?: string; indexedDB?: IDBFactory } = {}): ReliableOutboxStorage {
  const name = options.databaseName ?? "kulo-reliable-outbox-v1";
  const ls = new Set<(e: ReliableOutboxStorageEvent) => void>();
  const ch = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(name) : undefined;
  let dbFlight: Promise<IDBDatabase> | undefined;
  let closed = false;
  const emit = (ev: ReliableOutboxStorageEvent) => {
    if (closed) return;
    notifyAll(ls, ev);
    if (!closed && ch) safeCall(() => ch.postMessage(ev), "待发消息已保存，但跨页面通知失败");
  };
  if (ch) ch.onmessage = (m: MessageEvent<ReliableOutboxStorageEvent>) => void (!closed && typeof m.data?.scope === "string" && notifyAll(ls, m.data));
  const openDb = (): Promise<IDBDatabase> => {
    if (closed) return Promise.reject(new Error("待发消息存储已关闭"));
    return (dbFlight ??= new Promise<IDBDatabase>((resolve, reject) => {
      const factory = options.indexedDB ?? globalThis.indexedDB;
      if (!factory) return reject(new Error("当前浏览器无法保存待发消息，请检查存储设置"));
      const req = factory.open(name, 4);
      let rejected = false;
      const failOpen = (err: Error) => {
        rejected = true;
        reject(err);
      };
      req.onupgradeneeded = (ev) => {
        const db = req.result;
        if (!db.objectStoreNames.contains("messages")) {
          const store = db.createObjectStore("messages", { keyPath: "sequence", autoIncrement: true });
          store.createIndex("scope", "scope");
          store.createIndex("scope-id", ["scope", "id"], { unique: true });
        }
        if (!db.objectStoreNames.contains("leases")) db.createObjectStore("leases", { keyPath: "scope" });
        const receipts = ev.oldVersion < 2 ? db.createObjectStore("receipts", { keyPath: ["scope", "id"] }) : undefined;
        const cur = req.transaction!.objectStore("messages").openCursor();
        cur.onsuccess = () => {
          const row = cur.result;
          if (!row) return;
          const rec = row.value as ReliableOutboxRecord;
          if (rec.state === "accepted" && rec.ack) receipts?.put({ scope: rec.scope, id: rec.id, sequence: rec.sequence, ack: rec.ack });
          const safe = migrateOutboxMentions(migrateOutboxInvitation(rec));
          if (safe !== rec) row.update(safe);
          row.continue();
        };
      };
      Object.assign(req, {
        onerror: () => failOpen(req.error ?? new Error("无法打开待发消息存储")),
        onblocked: () => failOpen(new Error("待发消息存储正在升级，请关闭其他 Kulo 页面后重试")),
        onsuccess: () => {
          const db = req.result;
          if (rejected) return db.close();
          db.onversionchange = () => {
            db.close();
            dbFlight = undefined;
          };
          resolve(db);
        },
      });
    }).catch((err: unknown) => {
      dbFlight = undefined;
      throw err;
    }));
  };
  const runTx: RunTx = async (stores, mode, fn) => {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const os = (n: string) => tx.objectStore(n);
      let result: unknown;
      let err: unknown;
      Object.assign(tx, { oncomplete: () => resolve(result as never), onabort: () => reject(err ?? tx.error ?? new Error("待发消息保存失败")) });
      const ops: StoreOps = {
        list: (s) => idbReq(os("messages").index("scope").getAll(s)) as Promise<ReliableOutboxRecord[]>,
        get: (s, id) => idbReq(os("messages").index("scope-id").get([s, id])) as Promise<ReliableOutboxRecord | undefined>,
        add: (v) => idbReq(os("messages").add(v)).then(Number),
        put: (v) => idbReq(os("messages").put(v)),
        del: (n) => idbReq(os("messages").delete(n)),
        lease: (s, next) => idbReq(next === null ? os("leases").delete(s) : next ? os("leases").put(next) : os("leases").get(s)) as Promise<Lease | undefined>,
        receipt: (s, id, next) => idbReq(next ? os("receipts").put(next) : os("receipts").get([s, id])) as Promise<Receipt | undefined>,
      };
      const onErr = (cause: unknown) => {
        err = cause;
        try { tx.abort(); } catch {}
      };
      try { Promise.resolve(fn(ops)).then((val) => void (result = val), onErr); }
      catch (cause) { onErr(cause); }
    });
  };
  return buildStorage(runTx, ls, emit, () => {
    if (closed) return;
    closed = true;
    ch?.close();
    ls.clear();
    if (dbFlight) void dbFlight.then((db) => db.close(), () => {});
    dbFlight = undefined;
  });
}

type Waiter = { seq: number; resolve: (a: ReliableOutboxAck) => void; reject: (e: Error) => void };
export class ReliableOutbox {
  readonly ready: Promise<void>;
  private readonly cfg: { owner: string; now: () => number; leaseMs: number; unsub: () => void };
  private readonly ls = new Set<() => void>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly acks = new Map<string, { seq: number; ack: ReliableOutboxAck }>();
  private st = { snap: [] as readonly ReliableOutboxRecord[], err: undefined as Error | undefined, on: false, dead: false, drainAgain: false, refreshAgain: false };
  private run: { drain?: Promise<void>; refresh?: Promise<void> } = {};
  private tm: { wake?: ReturnType<typeof setTimeout>; lease?: ReturnType<typeof setInterval> } = {};

  constructor(private readonly o: ReliableOutboxOptions) {
    if (!o.scope.trim()) throw new Error("待发队列缺少中枢身份");
    const unsub = o.storage.subscribe((ev) => {
      if (this.st.dead || ev.scope !== o.scope) return;
      if (ev.accepted) this.resolveAck(ev.accepted.id, ev.accepted.sequence, ev.accepted.ack);
      if (ev.removed) this.settle(ev.removed.id, ev.removed.sequence, (w) => w.reject(new Error("待发请求已移除")));
      void this.refresh().then(() => this.kick()).catch((e: unknown) => this.fail(e));
    });
    this.cfg = { owner: o.ownerId ?? uid(), now: o.now ?? Date.now, leaseMs: o.leaseMs ?? 6000, unsub };
    this.ready = this.refresh();
    void this.ready.catch((e: unknown) => this.fail(e));
  }

  getSnapshot = () => this.st.snap;
  getError = () => this.st.err;
  subscribe = (fn: () => void) => {
    this.ls.add(fn);
    return () => void this.ls.delete(fn);
  };
  private emit = () => this.ls.forEach((fn) => safeCall(fn, "无法同步待发消息状态"));
  private alive = () => {
    if (this.st.dead) throw Object.assign(new Error("待发队列已关闭"), { isDisconnect: true });
  };
  refresh = (): Promise<void> => {
    this.st.refreshAgain = true;
    return (this.run.refresh ??= (async () => {
      while (this.st.refreshAgain && !this.st.dead) {
        this.st.refreshAgain = false;
        const rows = await this.o.storage.list(this.o.scope);
        for (const r of rows) {
          if (r.state === "accepted" && r.ack) this.resolveAck(r.id, r.sequence, r.ack);
          else if (r.state === "failed") this.settle(r.id, r.sequence, (w) => w.reject(failErr(r)));
        }
        if (JSON.stringify(rows) !== JSON.stringify(this.st.snap)) {
          this.st.snap = rows;
          this.emit();
        }
      }
    })().finally(() => void (this.run.refresh = undefined)));
  };
  private async commit<T>(op: () => Promise<T>, cfg: { handled?: (e: unknown) => boolean; kick?: boolean; after?: (r: T) => void } = {}): Promise<T> {
    this.alive();
    await this.ready;
    let res: T;
    try { res = await op(); }
    catch (e) {
      if (!cfg.handled?.(e)) this.fail(e);
      throw e;
    }
    try {
      cfg.after?.(res);
      await this.refresh();
      if (cfg.kick) this.kick();
    } catch (e) { this.fail(e); }
    return res;
  }
  enqueue(envelope: ReliableEnvelopeInput, metadata?: ReliableOutboxMetadata): Promise<ReliableOutboxRecord> {
    const safe = redactOutbox(withReliableId(envelope), metadata);
    const atts = metadata?.draftAttachments?.filter((i) => i.status === "ready" && i.attachment).map(({ previewUrl: _p, ...i }) => i);
    const meta = metadata ? { ...safe.metadata, ...(atts ? { draftAttachments: atts } : {}) } : undefined;
    return this.commit(() => this.o.storage.enqueue(this.o.scope, safe.envelope, meta, this.cfg.now()), {
      handled: isSemantic, kick: true,
      after: (rec) => {
        this.clearErr();
        if (rec.state !== "accepted") this.acks.delete(rec.id);
      },
    });
  }
  async waitForAck(id: string): Promise<ReliableOutboxAck> {
    this.alive();
    await this.ready;
    const { record, receipt } = await this.o.storage.lookup(this.o.scope, id);
    if (!record) {
      if (!receipt) throw new Error("待发请求不存在");
      this.resolveAck(id, receipt.sequence, receipt.ack);
      return receipt.ack;
    }
    if (record.state === "accepted" && record.ack) return record.ack;
    if (record.state === "failed") throw failErr(record);
    if (this.acks.get(id)?.seq === record.sequence) return this.acks.get(id)!.ack;
    this.alive();
    return new Promise<ReliableOutboxAck>((resolve, reject) => {
      (this.waiters.get(id) ?? this.waiters.set(id, new Set()).get(id)!).add({ seq: record.sequence, resolve, reject });
    });
  }
  setConnected(on: boolean): void {
    if (this.st.dead) return;
    this.st.on = on;
    clearTimeout(this.tm.wake);
    this.tm.wake = undefined;
    if (on) {
      this.clearErr();
      this.kick();
    } else {
      clearInterval(this.tm.lease);
      if (!this.run.drain) void this.o.storage.release(this.o.scope, this.cfg.owner).catch((e: unknown) => this.fail(e));
    }
  }
  retry = (id: string) => this.commit(() => this.o.storage.retry(this.o.scope, id, this.cfg.now()), { handled: isSemantic, kick: true, after: () => this.clearErr() });
  async acceptLateChatAck(requestId: string, ack: ReliableOutboxAck) {
    await this.ready;
    const rec = this.st.snap.find(r => r.id === requestId);
    if (!rec || rec.envelope.type !== "chat.send" || rec.envelope.topicId !== ack.topicId ||
        !sameConv(rec.envelope.expectedConversationId, ack.conversationId) || rec.state === "accepted" || !rec.attempt) return;
    const { topicId, conversationId, submissionId, delivery, deduplicated } = ack;
    await this.commit(() => this.o.storage.accept(this.o.scope, requestId, {
      topicId, conversationId, submissionId, delivery, deduplicated,
    }, rec.sequence));
  }
  // A persisted failure may race a successful echo. Pin the sequence so an
  // in-flight cleanup never acknowledges a replacement with a recycled id.
  consumeEchoes = (records: readonly ReliableOutboxRecord[]) => this.commit(async () => {
    const { scope, storage } = this.o;
    for (const rec of records) {
      if (scope !== rec.scope) continue;
      if (rec.state !== "accepted" && rec.envelope.type === "chat.send") {
        await storage.accept(scope, rec.id, { topicId: rec.envelope.topicId, ...rec.ack }, rec.sequence);
      }
      await storage.removeAccepted(scope, [rec.id], rec.sequence);
    }
  });
  removeAccepted = (ids: readonly string[]) => this.commit(() => this.o.storage.removeAccepted(this.o.scope, ids));
  remove = (id: string, sequence?: number) => this.commit(() => this.o.storage.remove(this.o.scope, id, sequence), {
    // The caller reports a failed, sequence-checked removal at the point of
    // action. The original is still stored and unrelated sends can continue.
    handled: e => sequence !== undefined || isSemantic(e),
  });
  dispose(): void {
    if (this.st.dead) return;
    Object.assign(this.st, { dead: true, on: false });
    clearTimeout(this.tm.wake);
    clearInterval(this.tm.lease);
    this.cfg.unsub();
    const err = Object.assign(new Error("页面已关闭，待发消息会在重新连接后恢复"), { isDisconnect: true });
    for (const id of this.waiters.keys()) this.settle(id, undefined, (w) => w.reject(err));
    this.ls.clear();
    const rel = this.run.drain ? Promise.resolve() : this.o.storage.release(this.o.scope, this.cfg.owner).catch((e: unknown) => this.o.onError?.(asErr(e, "无法释放待发队列")));
    if (this.o.ownsStorage) void Promise.all([rel, this.run.drain]).then(() => this.o.storage.close?.()).catch((e: unknown) => this.o.onError?.(asErr(e, "无法关闭待发消息存储")));
  }
  private resolveAck(id: string, seq: number, ack: ReliableOutboxAck): void {
    if ((this.acks.get(id)?.seq ?? 0) <= seq) this.acks.set(id, { seq, ack });
    this.settle(id, seq, (w) => w.resolve(ack));
  }
  private settle(id: string, seq: number | undefined, fn: (w: Waiter) => void): void {
    const set = this.waiters.get(id);
    if (!set) return;
    for (const w of set) {
      if (seq !== undefined && w.seq !== seq) continue;
      set.delete(w);
      fn(w);
    }
    if (!set.size) this.waiters.delete(id);
  }
  private fail(cause: unknown): void {
    if (this.st.dead) return;
    this.st.err = asErr(cause, "无法保存待发消息");
    safeCall(() => this.o.onError?.(this.st.err!), "无法报告待发消息存储错误");
    this.emit();
  }
  private clearErr(): void {
    if (!this.st.err) return;
    this.st.err = undefined;
    this.emit();
  }
  private kick(): void {
    if (this.st.dead || !this.st.on || this.st.err) return;
    if (this.run.drain) return void (this.st.drainAgain = true);
    clearTimeout(this.tm.wake);
    this.tm.wake = undefined;
    this.run.drain = this.drain().catch((e: unknown) => this.fail(e)).finally(() => {
      this.run.drain = undefined;
      if (!this.st.drainAgain) return;
      this.st.drainAgain = false;
      this.kick();
    });
  }
  private async drain(): Promise<void> {
    await this.ready;
    const { storage, scope } = this.o;
    const { owner, now, leaseMs } = this.cfg;
    while (this.st.on && !this.st.dead) {
      const claim = await storage.claim(scope, owner, now(), leaseMs);
      await this.refresh();
      if (!this.st.on || this.st.dead) return void (await storage.release(scope, owner));
      if (!claim.record) {
        if (claim.waitUntil !== undefined) {
          clearTimeout(this.tm.wake);
          this.tm.wake = setTimeout(() => {
            this.tm.wake = undefined;
            this.kick();
          }, Math.max(1, claim.waitUntil - now()));
        }
        return;
      }
      const rec = claim.record;
      const timer = setInterval(() => void storage.renew(scope, owner, now(), leaseMs).catch((e: unknown) => this.fail(e)), Math.max(100, Math.floor(leaseMs / 3)));
      this.tm.lease = timer;
      try {
        let ack: ReliableOutboxAck | undefined;
        try {
          ack = await this.o.transmit(rec.envelope, rec.metadata?.projectBinding);
        } catch (e) {
          const err = asErr(e, "发送失败");
          const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
          const delay = Math.min(this.o.maxRetryMs ?? 30_000, (this.o.retryBaseMs ?? 1000) * 2 ** Math.min(rec.attempt - 1, 16));
          await storage.fail(scope, rec.id, owner, err.message, code, this.o.isTransient(e) ? now() + delay : undefined, rec.sequence);
        }
        if (ack) await storage.accept(scope, rec.id, ack, rec.sequence);
        this.clearErr();
        await this.refresh();
      } finally {
        clearInterval(timer);
        this.tm.lease = undefined;
        await storage.release(scope, owner);
      }
    }
  }
}

export type SubmissionState = "queued" | "sending" | "accepted" | "unconfirmed_disconnect" | "failed";
export interface SubmissionBackupInput {
  topicId: string; draftKey: string; rawUserText: string; draftAttachments: DraftAttachment[]; state: SubmissionState;
  envelope:
    | (Extract<ReliableEnvelope, { type: "chat.send" }> & { whenBusy: "steer" })
    | { type: "ticket.steer"; ticketId: string; text: string; attachments?: ChatAttachment[]; replyTo?: ChatReplyReference; decisionOptionId?: string; commandId: string };
}
export interface PendingSubmissionBackup extends SubmissionBackupInput { localMessageId: number; createdAt: number; localSequence?: number; outboxScope?: string; error?: string; errorCode?: string; submissionId?: number; conversationId?: number }
export interface ChatViewItem extends ChatDisplayItem { clientSubmission?: { key: string; state: SubmissionState; error?: string; errorCode?: string } }

export const submissionKey = (sub: Pick<SubmissionBackupInput, "envelope">) => (sub.envelope.type === "chat.send" ? sub.envelope.requestId : sub.envelope.commandId);
const validSubId = (v: number | undefined): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const convIdOf = (i: PendingSubmissionBackup) => i.conversationId ?? (i.envelope.type === "chat.send" ? i.envelope.expectedConversationId : undefined);
const sameConv = (a?: number, b?: number) => a === undefined || b === undefined || a === b;
const inScope = (i: PendingSubmissionBackup, topicId: string, convId?: number) => i.topicId === topicId && sameConv(convId, convIdOf(i));

function userMessageSets(messages: ChatDisplayItem[]) {
  const byKey = new Map<string, ChatDisplayItem>();
  for (const m of messages) {
    if (m.role !== "user") continue;
    const key = threadSendKey(m);
    if (key) byKey.set(key, m);
    if (validSubId(m.submissionId)) byKey.set(`sub:${m.submissionId}`, m);
  }
  const echo = (requestId: string, submissionId?: number) => {
    const row = byKey.get(`req:${requestId}`) ?? (validSubId(submissionId) && byKey.get(`sub:${submissionId}`));
    return row && sameThreadSend({ requestId, submissionId }, row) ? row : undefined;
  };
  return { echo, isReceived: (i: PendingSubmissionBackup) => !!echo(submissionKey(i), i.submissionId) };
}

/** Carry the request alias from a queued row (or ACK) into a submission-only echo. */
export function bindSendAliases(messages: ChatDisplayItem[], previous: ChatDisplayItem[], pending: PendingSubmissionBackup[]) {
  const queued = messages.some(m => m.role === "user" && m.id < 0);
  if (!queued && !messages.some(m => m.role === "user" && !m.requestId && (validSubId(m.submissionId) || m.id > 0))) return messages;
  const ids = new Map<number, string>(), entries = new Map<number, ChatDisplayItem>();
  for (const m of previous) {
    if (m.role !== "user" || !m.requestId) continue;
    if (validSubId(m.submissionId)) ids.set(m.submissionId, m.requestId);
    if (m.id > 0) entries.set(m.id, m);
  }
  for (const p of pending) if (p.envelope.type === "chat.send" && validSubId(p.submissionId)) ids.set(p.submissionId, p.envelope.requestId);
  if (queued) for (const m of messages) {
    if (m.role === "user" && m.requestId && validSubId(m.submissionId)) ids.set(m.submissionId, m.requestId);
  }
  const bound = !ids.size && !entries.size ? messages : messages.map(m => {
    if (m.role !== "user" || m.requestId) return m;
    const prior = entries.get(m.id);
    const requestId = validSubId(m.submissionId) ? ids.get(m.submissionId) : prior?.requestId;
    return requestId ? { ...m, requestId } : m;
  });
  if (!queued) return bound;
  // Legacy queue windows can overlap or trail a commit. Keep the positive
  // entry at its authoritative position and never match by body or timestamp.
  const committed = (m: ChatDisplayItem) => m.role === "user" && m.id > 0;
  const current = userMessageSets(bound.filter(committed)), prior = userMessageSets(previous.filter(committed));
  return bound.flatMap(m => {
    if (m.role !== "user" || m.id >= 0) return [m];
    if (current.echo(m.requestId ?? "", m.submissionId)) return [];
    return [prior.echo(m.requestId ?? "", m.submissionId) ?? m];
  });
}

export function reconcileSubmissions(current: PendingSubmissionBackup[], messages: ChatDisplayItem[], topicId: string, activeConvId?: number): PendingSubmissionBackup[] {
  const { isReceived } = userMessageSets(messages);
  const next = current.filter((i) => i.envelope.type !== "chat.send" || i.topicId !== topicId ||
    (inScope(i, topicId, activeConvId) ? !isReceived(i) : i.state !== "accepted"));
  return next.length === current.length ? current : next;
}
export function mergeChatSubmissions(messages: ChatDisplayItem[], submissions: PendingSubmissionBackup[], topicId: string, activeConvId?: number): ChatViewItem[] {
  const bound = bindSendAliases(messages, [], submissions.filter(i => inScope(i, topicId, activeConvId)));
  const { isReceived } = userMessageSets(bound);
  const pending = submissions
    .filter((i) => i.envelope.type === "chat.send" && inScope(i, topicId, activeConvId) && !isReceived(i))
    .sort((a, b) => (a.localSequence !== undefined && b.localSequence !== undefined ? a.localSequence - b.localSequence : a.createdAt - b.createdAt));
  const merged: ChatViewItem[] = [...bound];
  let prevIdx = -1;
  for (const item of pending) {
    const key = submissionKey(item);
    const msg: ChatViewItem = {
      id: item.localMessageId, requestId: key, role: "user", text: item.rawUserText, createdAt: item.createdAt,
      ...(item.envelope.type === "chat.send" && item.envelope.workspaceMentions?.length && item.rawUserText === item.envelope.content
        ? { workspaceMentions: item.envelope.workspaceMentions } : {}),
      ...(validSubId(item.submissionId) ? { submissionId: item.submissionId } : {}),
      ...(item.envelope.attachments?.length ? { attachments: item.envelope.attachments } : {}),
      ...(item.envelope.replyTo ? { replyTo: item.envelope.replyTo } : {}),
      clientSubmission: { key, state: item.state, ...(item.error ? { error: item.error } : {}), ...(item.errorCode ? { errorCode: item.errorCode } : {}) },
    };
    const nextIdx = merged.findIndex((e, i) => i > prevIdx && !e.clientSubmission && e.createdAt !== undefined && e.createdAt > item.createdAt);
    prevIdx = nextIdx < 0 ? merged.length : nextIdx;
    merged.splice(prevIdx, 0, msg);
  }
  return merged;
}
export function splitChatTimeline(messages: ChatViewItem[]): { transcript: ChatViewItem[]; pending: ChatViewItem[] } {
  let i = messages.length;
  while (i > 0 && messages[i - 1]!.role === "user" && (messages[i - 1]!.delivery || messages[i - 1]!.clientSubmission)) i--;
  return { transcript: messages.slice(0, i), pending: messages.slice(i) };
}
export function chatDeliveryLabel(item: ChatViewItem): string | undefined {
  const s = item.clientSubmission;
  if (s?.state === "queued") return tr("待发送", "Waiting to send");
  if (s?.state === "sending") return tr("发送中", "Sending");
  if (s?.state === "unconfirmed_disconnect") return tr("待确认", "Awaiting confirmation");
  if (s?.state === "failed") return tr(`发送失败${s.error ? `：${s.error}` : ""}`, `Sending failed${s.error ? `: ${s.error}` : ""}`);
  return item.delivery === "paused" ? tr("待继续", "Waiting to continue") : undefined;
}
export const mergeChatHistory = (history: ChatDisplayItem[], recent: ChatDisplayItem[]) =>
  [...new Map([...history, ...recent].map((i) => [i.id, i])).values()];
export function outboxSubmissions(records: readonly ReliableOutboxRecord[]): PendingSubmissionBackup[] {
  return records.flatMap((rec): PendingSubmissionBackup[] => {
    const m = rec.envelope;
    if (m.type !== "chat.send" && m.type !== "ticket.steer") return [];
    const topicId = m.type === "chat.send" ? m.topicId : (rec.metadata?.topicId ?? "root");
    const convId = rec.ack?.conversationId ?? (m.type === "chat.send" ? m.expectedConversationId : undefined);
    return [{
      topicId, draftKey: rec.metadata?.draftKey ?? (m.type === "chat.send" ? `topic:${topicId}` : `ticket:${m.ticketId}`),
      envelope: m.type === "chat.send" ? { ...m, whenBusy: "steer", ...(rec.errorCode === legacyMentionCode ? { workspaceMentions: undefined } : {}) } : m,
      rawUserText: rec.metadata?.rawUserText ?? (m.type === "chat.send" ? m.content : m.text),
      draftAttachments: rec.metadata?.draftAttachments ?? restoreDraftAttachments(rec.id, m.attachments),
      state: rec.state === "queued" ? (rec.attempt ? "unconfirmed_disconnect" : "queued") : rec.state,
      localMessageId: Number.MIN_SAFE_INTEGER + rec.sequence, localSequence: rec.sequence, outboxScope: rec.scope, createdAt: rec.createdAt,
      ...(rec.error ? { error: rec.error } : {}), ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
      ...(rec.ack?.submissionId ? { submissionId: rec.ack.submissionId } : {}), ...(convId !== undefined ? { conversationId: convId } : {}),
    }];
  });
}
export const consumedOutboxReceipts = (records: readonly ReliableOutboxRecord[], messages: ChatDisplayItem[], topicId: string, activeConvId?: number) => {
  const { echo } = userMessageSets(messages);
  return records.filter(r => {
    if (r.envelope.type !== "chat.send") return r.state === "accepted";
    if (r.envelope.topicId !== topicId) return false;
    if (!sameConv(activeConvId, r.ack?.conversationId ?? r.envelope.expectedConversationId)) return r.state === "accepted";
    const match = echo(r.id, r.ack?.submissionId);
    return !!match && match.id > 0;
  }).map(r => r.id);
};
export function consumePersistedDraft(drafts: Record<string, string>, key: string, original: string): Record<string, string> {
  const cur = drafts[key] ?? "";
  if (cur === original) return { ...drafts, [key]: "" };
  return original && cur.startsWith(original) ? { ...drafts, [key]: cur.slice(original.length) } : drafts;
}
export const blockerDraftKey = (ticket: TicketRecord) => `answer:${ticket.id}:${ticket.latestReport?.at ?? ticket.waiting?.since ?? ticket.createdAt}`;
