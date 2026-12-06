import {
  canonicalJson, legacyInvitationCode, migrateOutboxInvitation,
  type ReliableEnvelope, type ReliableOutboxAck, type ReliableOutboxRecord,
  type ReliableOutboxStorage, type ReliableOutboxStorageEvent,
} from "./reliable-outbox";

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

const copy = <T>(v: T): T => structuredClone(v);
const idOf = (e: ReliableEnvelope) => ("commandId" in e ? e.commandId : e.requestId);
const coded = (msg: string, code: string) => Object.assign(new Error(msg), { code });
const editConflict = () => coded("原消息已变更，请重新选择需要编辑的失败消息", "outbox_edit_conflict");
const then = <A, B>(v: Maybe<A>, f: (a: A) => Maybe<B>): Maybe<B> => (v instanceof Promise ? v.then(f) : f(v));
const notify = (ls: Set<(e: ReliableOutboxStorageEvent) => void>, ev: ReliableOutboxStorageEvent) => {
  for (const fn of ls) try { fn(copy(ev)); } catch (e) { console.error("待发消息已保存，但状态通知失败", e); }
};
function mapOp<V>(m: Map<string, V>, k: string, next?: V | null): V | undefined {
  if (next === null) m.delete(k);
  else if (next !== undefined) m.set(k, copy(next));
  const val = next === null ? undefined : (next ?? m.get(k));
  return val !== undefined ? copy(val) : undefined;
}

function buildStorage(
  runTx: RunTx, ls: Set<(e: ReliableOutboxStorageEvent) => void>,
  emit: (e: ReliableOutboxStorageEvent) => void, close?: () => void,
): ReliableOutboxStorage {
  const ro = <T>(s: string[], fn: (tx: StoreOps) => Maybe<T>) => runTx(s, "readonly", fn);
  const rw = async <T>(s: string[], scope: string, fn: (tx: StoreOps) => Maybe<EmitRes<T>>): Promise<T> => {
    const res = await runTx(s, "readwrite", fn);
    if (res.ev) emit({ scope, ...res.ev });
    return res.out;
  };
  const onRec = <T>(s: string[], scope: string, id: string, fn: (tx: StoreOps, cur?: ReliableOutboxRecord) => Maybe<EmitRes<T>>) =>
    rw(s, scope, (tx) => then(tx.get(scope, id), (cur) => fn(tx, cur)));
  return {
    list: (s) => ro(["messages"], (tx) => then(tx.list(s), (rows) => rows.sort((a, b) => a.sequence - b.sequence))),
    get: (s, id) => ro(["messages"], (tx) => tx.get(s, id)),
    lookup: (s, id) => ro(["messages", "receipts"], (tx) =>
      then(tx.get(s, id), (record) => then(tx.receipt(s, id), (receipt) => ({ ...(record ? { record } : {}), ...(receipt ? { receipt } : {}) })))),
    enqueue: (s, env, meta, now) => onRec(["messages"], s, idOf(env), (tx, existing) => {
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
        const val: Omit<ReliableOutboxRecord, "sequence"> = {
          id: idOf(env), scope: s, envelope: copy(env), ...(meta ? { metadata: copy(dm) } : {}),
          createdAt: now, state: "queued", attempt: 0, nextAttemptAt: now,
        };
        return then(tx.add(val), (sequence) => {
          const out = { ...val, sequence };
          return src ? then(tx.del(src.sequence), () => ({ out, ev: { removed: { id: src.id, sequence: src.sequence } } })) : { out, ev: {} };
        });
      };
      return rep ? then(tx.get(s, rep.id), finish) : finish();
    }),
    claim: (s, owner, now, leaseMs) => rw<{ record?: ReliableOutboxRecord; waitUntil?: number }>(["messages", "leases"], s, (tx) =>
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
    renew: (s, owner, now, leaseMs) => runTx(["leases"], "readwrite", (tx) =>
      then(tx.lease(s), (l) => (l?.owner === owner ? then(tx.lease(s, { scope: s, owner, expiresAt: now + leaseMs }), () => true) : false))),
    accept: (s, id, ack, seq) => onRec<ReliableOutboxRecord | undefined>(["messages", "receipts"], s, id, (tx, cur) => {
      const srcSeq = seq ?? cur?.sequence;
      if (srcSeq === undefined) return { out: cur };
      const savedAck = cur?.sequence === srcSeq && cur.state === "accepted" && cur.ack ? cur.ack : ack;
      const ev = { accepted: { id, sequence: srcSeq, ack: savedAck } };
      return then(tx.receipt(s, id), (r) =>
        then((r?.sequence ?? 0) <= srcSeq ? tx.receipt(s, id, { scope: s, id, sequence: srcSeq, ack: copy(savedAck) }) : undefined, () => {
          if (!cur || cur.sequence !== srcSeq || cur.state === "accepted") return { out: cur, ev };
          const next: ReliableOutboxRecord = { ...cur, state: "accepted", ack: copy(ack), error: undefined, errorCode: undefined };
          return then(tx.put(next), () => ({ out: next, ev }));
        }));
    }),
    fail: (s, id, owner, error, code, retryAt, seq) => onRec<void>(["messages", "leases"], s, id, (tx, cur) => {
      if (!cur || cur.state === "accepted" || (seq !== undefined && cur.sequence !== seq)) return { out: undefined };
      return then(tx.lease(s), (l) =>
        l?.owner === owner
          ? then(tx.put({ ...cur, state: retryAt === undefined ? "failed" : "queued", error, errorCode: code, nextAttemptAt: retryAt ?? 0 }), () => ({ out: undefined, ev: {} }))
          : { out: undefined });
    }),
    retry: (s, id, now) => onRec(["messages"], s, id, (tx, cur) => {
      if (!cur) throw coded("待发请求不存在", "outbox_request_missing");
      if (cur.errorCode === legacyInvitationCode) throw coded(cur.error ?? "", legacyInvitationCode);
      if (cur.state === "accepted" || cur.state === "sending") return { out: cur, ev: {} };
      const next: ReliableOutboxRecord = { ...cur, state: "queued", nextAttemptAt: now, error: undefined, errorCode: undefined };
      return then(tx.put(next), () => ({ out: next, ev: {} }));
    }),
    release: (s, owner) => rw<void>(["leases"], s, (tx) =>
      then(tx.lease(s), (l) => (l?.owner === owner ? then(tx.lease(s, null), () => ({ out: undefined, ev: {} })) : { out: undefined }))),
    removeAccepted: (s, ids) => rw<void>(["messages"], s, (tx) =>
      then(ids.reduce<Maybe<unknown>>((ch, id) => then(ch, () => then(tx.get(s, id), (r) => (r?.state === "accepted" ? tx.del(r.sequence) : undefined))), undefined), () => ({ out: undefined, ev: {} }))),
    remove: (s, id) => onRec<void>(["messages"], s, id, (tx, rec) => {
      if (!rec) return { out: undefined };
      if (rec.state !== "failed") throw coded("只能移除发送失败的请求", "outbox_remove_conflict");
      return then(tx.del(rec.sequence), () => ({ out: undefined, ev: { removed: { id, sequence: rec.sequence } } }));
    }),
    subscribe(fn) {
      ls.add(fn);
      return () => ls.delete(fn);
    },
    ...(close ? { close } : {}),
  };
}

export function createMemoryOutboxStorage(): ReliableOutboxStorage {
  let seq = 0;
  const [recs, receipts, leases] = [new Map<number, ReliableOutboxRecord>(), new Map<string, Receipt>(), new Map<string, Lease>()];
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
    put: (v) => { recs.set(v.sequence, copy(v)); },
    del: (n) => { recs.delete(n); },
    lease: (s, next) => mapOp(leases, s, next),
    receipt: (s, id, next) => mapOp(receipts, JSON.stringify([s, id]), next),
  };
  return buildStorage(async (_s, _m, fn) => copy(await fn(ops)), ls, (e) => notify(ls, e));
}

const idbReq = <T>(req: IDBRequest<T>): Promise<T> => new Promise((res, rej) => {
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});

export function createIndexedDbOutboxStorage(options: { databaseName?: string; indexedDB?: IDBFactory } = {}): ReliableOutboxStorage {
  const name = options.databaseName ?? "kulo-reliable-outbox-v1";
  const ls = new Set<(e: ReliableOutboxStorageEvent) => void>();
  const ch = typeof window !== "undefined" && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(name) : undefined;
  let [dbFlight, closed] = [undefined as Promise<IDBDatabase> | undefined, false];
  const emit = (ev: ReliableOutboxStorageEvent) => {
    if (closed) return;
    notify(ls, ev);
    if (!closed) try { ch?.postMessage(ev); } catch (e) { console.error("待发消息已保存，但跨页面通知失败", e); }
  };
  if (ch) ch.onmessage = (m: MessageEvent<ReliableOutboxStorageEvent>) => { if (!closed && typeof m.data?.scope === "string") notify(ls, m.data); };

  const openDb = (): Promise<IDBDatabase> => {
    if (closed) return Promise.reject(new Error("待发消息存储已关闭"));
    return (dbFlight ??= new Promise<IDBDatabase>((resolve, reject) => {
      const factory = options.indexedDB ?? globalThis.indexedDB;
      if (!factory) return reject(new Error("当前浏览器无法保存待发消息，请检查存储设置"));
      const req = factory.open(name, 3);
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
          const safe = migrateOutboxInvitation(rec);
          if (safe !== rec) row.update(safe);
          row.continue();
        };
      };
      req.onerror = () => failOpen(req.error ?? new Error("无法打开待发消息存储"));
      req.onblocked = () => failOpen(new Error("待发消息存储正在升级，请关闭其他 Kulo 页面后重试"));
      req.onsuccess = () => {
        const db = req.result;
        if (rejected) return db.close();
        db.onversionchange = () => {
          db.close();
          dbFlight = undefined;
        };
        resolve(db);
      };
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
      let [result, err] = [undefined as unknown, undefined as unknown];
      tx.oncomplete = () => resolve(result as never);
      tx.onabort = () => reject(err ?? tx.error ?? new Error("待发消息保存失败"));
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
        try { tx.abort(); } catch { /* aborted */ }
      };
      try { Promise.resolve(fn(ops)).then((val) => { result = val; }, onErr); } catch (cause) { onErr(cause); }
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
