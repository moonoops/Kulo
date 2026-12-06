import { parseStandaloneDeviceInvitation, redactDeviceInvitationText, SENSITIVE_TEXT_REDACTION, type ChatReplyReference, type ClientToHubMessage } from "@kulo/protocol";
import type { DraftAttachment } from "../../kulo-composer";

export const legacyInvitationCode = "device_invitation_requires_paste";
type ChatAct = "chat.send" | "chat.abort" | "chat.retry";
type CmdAct = "ticket.steer" | "ticket.retry" | "ticket.stop" | "ticket.close" | "schedule.stop" | "schedule.delete";
export type ReliableEnvelopeInput = Extract<ClientToHubMessage, { type: ChatAct | CmdAct }>;
export type ReliableEnvelope =
  | (Extract<ReliableEnvelopeInput, { type: ChatAct }> & { requestId: string; topicId: string })
  | (Extract<ReliableEnvelopeInput, { type: CmdAct }> & { commandId: string });
export interface ReliableOutboxAck { deduplicated?: boolean; topicId?: string; conversationId?: number; ticketId?: string; submissionId?: number; delivery?: "queued" | "accepted" }
export interface ReliableOutboxMetadata { topicId?: string; draftKey?: string; rawUserText?: string; draftAttachments?: DraftAttachment[]; replacesFailed?: { id: string; sequence: number; scope: string } }
export interface ReliableOutboxRecord {
  id: string; scope: string; sequence: number; createdAt: number; envelope: ReliableEnvelope; metadata?: ReliableOutboxMetadata;
  state: "queued" | "sending" | "accepted" | "failed"; attempt: number; nextAttemptAt: number; error?: string; errorCode?: string; ack?: ReliableOutboxAck;
}
export interface ReliableOutboxStorageEvent { scope: string; accepted?: { id: string; sequence: number; ack: ReliableOutboxAck }; removed?: { id: string; sequence: number } }
export interface ReliableOutboxStorage {
  list(scope: string): Promise<ReliableOutboxRecord[]>;
  get(scope: string, id: string): Promise<ReliableOutboxRecord | undefined>;
  lookup(scope: string, id: string): Promise<{ record?: ReliableOutboxRecord; receipt?: { sequence: number; ack: ReliableOutboxAck } }>;
  enqueue(scope: string, envelope: ReliableEnvelope, metadata: ReliableOutboxMetadata | undefined, now: number): Promise<ReliableOutboxRecord>;
  claim(scope: string, owner: string, now: number, leaseMs: number): Promise<{ record?: ReliableOutboxRecord; waitUntil?: number }>;
  renew(scope: string, owner: string, now: number, leaseMs: number): Promise<boolean>;
  accept(scope: string, id: string, ack: ReliableOutboxAck, sequence?: number): Promise<ReliableOutboxRecord | undefined>;
  fail(scope: string, id: string, owner: string, error: string, code: string | undefined, retryAt?: number, sequence?: number): Promise<void>;
  retry(scope: string, id: string, now: number): Promise<ReliableOutboxRecord>;
  release(scope: string, owner: string): Promise<void>;
  removeAccepted(scope: string, ids: readonly string[]): Promise<void>;
  remove(scope: string, id: string): Promise<void>;
  subscribe(listener: (event: ReliableOutboxStorageEvent) => void): () => void;
  close?(): void;
}
export interface ReliableOutboxOptions {
  storage: ReliableOutboxStorage; scope: string; transmit: (envelope: ReliableEnvelope) => Promise<ReliableOutboxAck>;
  isTransient: (error: unknown) => boolean; onError?: (error: Error) => void; now?: () => number;
  retryBaseMs?: number; maxRetryMs?: number; leaseMs?: number; ownerId?: string; ownsStorage?: boolean;
}
export interface PendingWsAcknowledgement<Result> {
  action: ClientToHubMessage["type"]; promise: Promise<Result>;
  resolve: (result: Result) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>;
}

const ACTIONS = new Set<string>(["chat.send", "chat.abort", "chat.retry", "ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "schedule.stop", "schedule.delete"]);
const SEMANTIC = new Set(["request_intent_conflict", "outbox_edit_conflict", "outbox_remove_conflict", "outbox_request_missing", legacyInvitationCode]);
const uid = () => globalThis.crypto?.randomUUID?.() ?? [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((v) => v.toString(16).padStart(2, "0")).join("");

export const isReliableEnvelope = (m: ClientToHubMessage): m is ReliableEnvelopeInput => ACTIONS.has(m.type);
export const newDeliveryId = (prefix: string) => `${prefix}:${uid()}`;
export const reliableEnvelopeId = (m: ReliableEnvelopeInput) => (("commandId" in m ? m.commandId : "requestId" in m ? m.requestId : "") ?? "").trim();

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
  return { content: hide(c)!, replyTo: reply && rText !== undefined && reply.text !== rText ? { ...reply, text: rText } : reply, rawUserText: hide(raw), error: hide(err) };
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
  return solo
    ? { ...rec, envelope, metadata, state: "failed", nextAttemptAt: 0, errorCode: legacyInvitationCode, error: "请在主 Kulo 重新复制并发送接入邀请。" }
    : { ...rec, envelope, metadata, error };
}

export function sendWithAcknowledgement<Result>(
  pending: Map<string, PendingWsAcknowledgement<Result>>, key: string, action: ClientToHubMessage["type"],
  send: () => void, timeoutError: () => Error, timeoutMs: number,
): Promise<Result> {
  const cur = pending.get(key);
  if (cur) return cur.action === action ? cur.promise : Promise.reject(new Error("消息标识正在用于另一项请求"));
  let settle!: [(r: Result) => void, (e: Error) => void];
  const promise = new Promise<Result>((res, rej) => { settle = [res, rej]; });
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
  try { send(); } catch (e) { req.reject(e instanceof Error ? e : new Error("发送 WebSocket 消息失败")); }
  return promise;
}

type Waiter = { seq: number; resolve: (a: ReliableOutboxAck) => void; reject: (e: Error) => void };
const asErr = (v: unknown, fb: string) => (v instanceof Error ? v : new Error(fb));
const failErr = (r: ReliableOutboxRecord) => Object.assign(new Error(r.error || "请求被中枢拒绝"), { code: r.errorCode });
const isSemantic = (e: unknown) => Boolean(e && typeof e === "object" && "code" in e && SEMANTIC.has(String(e.code)));
const safeCall = (fn: () => void, msg: string) => { try { fn(); } catch (e) { console.error(msg, e); } };

export class ReliableOutbox {
  readonly ready: Promise<void>;
  private readonly owner: string;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly ls = new Set<() => void>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly acks = new Map<string, { seq: number; ack: ReliableOutboxAck }>();
  private readonly unsub: () => void;
  private st = { snap: [] as readonly ReliableOutboxRecord[], err: undefined as Error | undefined, on: false, dead: false, drainAgain: false, refreshAgain: false };
  private run: { drain?: Promise<void>; refresh?: Promise<void> } = {};
  private tm: { wake?: ReturnType<typeof setTimeout>; lease?: ReturnType<typeof setInterval> } = {};

  constructor(private readonly o: ReliableOutboxOptions) {
    if (!o.scope.trim()) throw new Error("待发队列缺少中枢身份");
    this.owner = o.ownerId ?? uid();
    this.now = o.now ?? Date.now;
    this.leaseMs = o.leaseMs ?? 6000;
    this.unsub = o.storage.subscribe((ev) => {
      if (this.st.dead || ev.scope !== o.scope) return;
      if (ev.accepted) this.resolveAck(ev.accepted.id, ev.accepted.sequence, ev.accepted.ack);
      if (ev.removed) this.settle(ev.removed.id, ev.removed.sequence, (w) => w.reject(new Error("待发请求已移除")));
      void this.refresh().then(() => this.kick()).catch((e: unknown) => this.fail(e));
    });
    this.ready = this.refresh();
    void this.ready.catch((e: unknown) => this.fail(e));
  }

  getSnapshot = () => this.st.snap;
  getError = () => this.st.err;
  subscribe = (fn: () => void) => {
    this.ls.add(fn);
    return () => this.ls.delete(fn);
  };
  private emit = () => this.ls.forEach((fn) => safeCall(fn, "无法同步待发消息状态"));
  private alive = () => { if (this.st.dead) throw Object.assign(new Error("待发队列已关闭"), { isDisconnect: true }); };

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
    })().finally(() => { this.run.refresh = undefined; }));
  };

  private async commit<T>(op: () => Promise<T>, cfg: { sem?: boolean; kick?: boolean; after?: (r: T) => void } = {}): Promise<T> {
    this.alive();
    await this.ready;
    let res: T;
    try { res = await op(); } catch (e) {
      if (!cfg.sem || !isSemantic(e)) this.fail(e);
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
    return this.commit(() => this.o.storage.enqueue(this.o.scope, safe.envelope, meta, this.now()), {
      sem: true, kick: true,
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
      if (!this.run.drain) void this.o.storage.release(this.o.scope, this.owner).catch((e: unknown) => this.fail(e));
    }
  }

  retry = (id: string) => this.commit(() => this.o.storage.retry(this.o.scope, id, this.now()), { sem: true, kick: true, after: () => this.clearErr() });
  removeAccepted = (ids: readonly string[]) => this.commit(() => this.o.storage.removeAccepted(this.o.scope, ids));
  remove = (id: string) => this.commit(() => this.o.storage.remove(this.o.scope, id), { sem: true });

  dispose(): void {
    if (this.st.dead) return;
    this.st.dead = true;
    this.st.on = false;
    clearTimeout(this.tm.wake);
    clearInterval(this.tm.lease);
    this.unsub();
    const err = Object.assign(new Error("页面已关闭，待发消息会在重新连接后恢复"), { isDisconnect: true });
    for (const id of this.waiters.keys()) this.settle(id, undefined, (w) => w.reject(err));
    this.ls.clear();
    const rel = this.run.drain ? Promise.resolve() : this.o.storage.release(this.o.scope, this.owner).catch((e: unknown) => this.o.onError?.(asErr(e, "无法释放待发队列")));
    if (this.o.ownsStorage) {
      void Promise.all([rel, this.run.drain]).then(() => this.o.storage.close?.()).catch((e: unknown) => this.o.onError?.(asErr(e, "无法关闭待发消息存储")));
    }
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
    while (this.st.on && !this.st.dead) {
      const claim = await storage.claim(scope, this.owner, this.now(), this.leaseMs);
      await this.refresh();
      if (!this.st.on || this.st.dead) return void (await storage.release(scope, this.owner));
      if (!claim.record) {
        if (claim.waitUntil !== undefined) {
          clearTimeout(this.tm.wake);
          this.tm.wake = setTimeout(() => {
            this.tm.wake = undefined;
            this.kick();
          }, Math.max(1, claim.waitUntil - this.now()));
        }
        return;
      }
      const rec = claim.record;
      const timer = setInterval(() => void storage.renew(scope, this.owner, this.now(), this.leaseMs).catch((e: unknown) => this.fail(e)), Math.max(100, Math.floor(this.leaseMs / 3)));
      this.tm.lease = timer;
      try {
        let ack: ReliableOutboxAck | undefined;
        try { ack = await this.o.transmit(rec.envelope); } catch (e) {
          const err = asErr(e, "发送失败");
          const code = "code" in err && typeof err.code === "string" ? err.code : undefined;
          const delay = Math.min(this.o.maxRetryMs ?? 30_000, (this.o.retryBaseMs ?? 1000) * 2 ** Math.min(rec.attempt - 1, 16));
          await storage.fail(scope, rec.id, this.owner, err.message, code, this.o.isTransient(e) ? this.now() + delay : undefined, rec.sequence);
        }
        if (ack) await storage.accept(scope, rec.id, ack, rec.sequence);
        this.clearErr();
        await this.refresh();
      } finally {
        clearInterval(timer);
        this.tm.lease = undefined;
        await storage.release(scope, this.owner);
      }
    }
  }
}

export { createIndexedDbOutboxStorage, createMemoryOutboxStorage } from "./reliable-outbox-storage";
