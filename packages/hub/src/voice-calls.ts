import { randomUUID } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import type { ChatDisplayItem, LiveStreamState, VoiceCallEvent, VoiceCallSession, VoiceLiveProvider } from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { openVoiceLive, type VoiceLiveConnection } from "./voice-live-adapters.js";
import { decodePcm16Base64, parseVoiceToken } from "./voice-tts.js";

export class VoiceCallsError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "VoiceCallsError"; }
}
export interface VoiceCallConfiguration { provider: VoiceLiveProvider; baseUrl?: string; modelId: string; voice: string; apiKey: string }
export interface VoiceCallScope { topicId: string; clientId: string; principalId: string; commandId: string }
type Transcript = Extract<VoiceCallEvent, { type: "transcript" }>;
export interface VoiceCallSummaryInput {
  topicId: string; conversationId?: number; callId: string; startedAt: number; endedAt: number;
  durationMs: number; turnCount: number; delegatedTicketIds: string[]; hadDelegations: boolean;
}
export interface KuloVoiceCallsOptions {
  voice: { liveConfig(): Promise<VoiceCallConfiguration> };
  context(topicId: string, principalId: string): Promise<{
    history: Array<{ role: "user" | "assistant"; text: string }>; instructions: string;
    conversationId?: number; messageIds?: Array<string | number>; priorFailureTaskId?: number | "router";
  }>;
  transcript(topicId: string, event: Transcript, callId: string, conversationId?: number): Promise<boolean | void>;
  delegate(input: { topicId: string; conversationId?: number; principalId: string; callId: string; delegationId: string; text: string }): Promise<void | { ticketId?: string; ticketIds?: string[] }>;
  summary?(input: VoiceCallSummaryInput): Promise<void>;
  openLive?: typeof openVoiceLive; canCreateCall?: (topicId: string) => Promise<void> | void;
  pendingTimeoutMs?: number; drainTimeoutMs?: number; now?: () => number;
}

interface Call {
  id: string; conversationId?: number; startedAt: number; scope: VoiceCallScope; cfgId: string;
  ctx: Awaited<ReturnType<KuloVoiceCallsOptions["context"]>>; session: VoiceCallSession;
  ctl: AbortController; timer: ReturnType<typeof setTimeout>; closing: boolean; sealed: boolean;
  sock?: WebSocket; conn?: VoiceLiveConnection; opening?: Promise<void>; finishing?: Promise<void>;
  effects: Promise<void>; delegated: Set<string>; initTasks: Set<string>; tickets: Set<string>;
  seen: Map<string, string>; interim: Map<string, { role: "user" | "assistant"; id?: string; text: string }>;
  finals: Map<string, string>; persistedCount: number;
  taskUpd: Map<string, string>; routerUpd: Map<string, { text: string; spoken: boolean }>;
  pendAudio: string[]; pendBytes: number; muted: boolean; budget: number; budgetAt: number;
}

const MAX_BUF = 2 * 1024 * 1024, MAX_FRAME = 96 * 1024, MAX_TXT = 64_000, MAX_RES = 1400;
const TERMINAL = new Set(["completed", "failed", "stopped", "ready", "done"]);
function fail(s: number, c: string, m: string): never { throw new VoiceCallsError(s, c, m); }
const chkId = (v: unknown, name: string) => parseVoiceToken(v, () => fail(400, "invalid_voice_call", `${name}无效。`), 240);
const cfgKey = (c: VoiceCallConfiguration) => JSON.stringify([c.provider, c.baseUrl ?? "", c.modelId, c.voice]);
const isVoiceMsg = (m: ChatDisplayItem) => Boolean((m as ChatDisplayItem & { voiceCallId?: string }).voiceCallId || m.meta?.voiceCallId);
const toBuf = (d: RawData) => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d));

export class KuloVoiceCalls {
  readonly #opts: KuloVoiceCallsOptions;
  readonly #calls = new Map<string, Call>();
  readonly #cmds = new Map<string, { id: string; topicId: string; at: number }>();
  readonly #topicMsgs = new Map<string, ChatDisplayItem[]>();
  readonly #topicTasks = new Map<string, Map<string, string>>();
  readonly #creating = new Set<string>();
  readonly #q = new SerialQueue();
  #closed = false;

  constructor(options: KuloVoiceCallsOptions) { this.#opts = options; }
  #now = () => this.#opts.now?.() ?? Date.now();

  create(input: VoiceCallScope): Promise<VoiceCallSession> {
    const scope: VoiceCallScope = { topicId: chkId(input?.topicId, "会话"), clientId: chkId(input?.clientId, "客户端"), principalId: chkId(input?.principalId, "设备"), commandId: chkId(input?.commandId, "请求标识") };
    return this.#q.run(async () => {
      if (this.#closed) fail(503, "voice_calls_closed", "语音服务已关闭。");
      const now = this.#now();
      for (const [k, v] of this.#cmds) if (now - v.at > 600_000 && !this.#calls.has(v.id)) this.#cmds.delete(k);
      const cmdKey = JSON.stringify([scope.principalId, scope.clientId, scope.commandId]), prev = this.#cmds.get(cmdKey);
      if (prev) {
        if (prev.topicId !== scope.topicId) fail(409, "voice_call_command_conflict", "通话请求已用于其他会话。");
        const cur = this.#calls.get(prev.id);
        if (!cur || cur.closing || cur.sealed) fail(410, "voice_call_ended", "通话已结束，请重新发起。");
        return { ...cur.session };
      }
      if ([...this.#calls.values()].some((c) => !c.closing && !c.sealed && c.scope.principalId === scope.principalId)) fail(409, "voice_call_active", "已有正在进行的通话。");
      await Promise.all([...this.#calls.values()].filter((c) => (c.closing || c.sealed) && c.scope.principalId === scope.principalId).map((c) => c.finishing));
      await this.#opts.canCreateCall?.(scope.topicId);
      this.#creating.add(scope.topicId);
      let cfg: VoiceCallConfiguration, ctx: Awaited<ReturnType<KuloVoiceCallsOptions["context"]>>;
      try { cfg = await this.#opts.voice.liveConfig(); ctx = await this.#opts.context(scope.topicId, scope.principalId); }
      finally { this.#creating.delete(scope.topicId); }
      if (this.#closed) fail(503, "voice_calls_closed", "语音服务已关闭。");
      const id = `call_${randomUUID().replaceAll("-", "")}`, startedAt = this.#now(), rate = cfg.provider === "openai" ? 24000 : 16000;
      const session: VoiceCallSession = { id, wsPath: `/api/voice/calls/${id}/socket`, inputSampleRate: rate, outputSampleRate: 24000 };
      const tasks = this.#topicTasks.get(scope.topicId);
      const call: Call = {
        id, ...(ctx.conversationId !== undefined ? { conversationId: ctx.conversationId } : {}), startedAt, scope, cfgId: cfgKey(cfg), ctx, session,
        ctl: new AbortController(), timer: setTimeout(() => { void this.#finish(call); }, this.#opts.pendingTimeoutMs ?? 30_000),
        closing: false, sealed: false, effects: Promise.resolve(), delegated: new Set(), initTasks: new Set(tasks?.keys()), tickets: new Set(),
        seen: new Map((this.#topicMsgs.get(scope.topicId) ?? []).map((m) => [String(m.id), m.text])),
        interim: new Map(), finals: new Map(), persistedCount: 0, taskUpd: new Map(tasks), routerUpd: new Map(),
        pendAudio: [], pendBytes: 0, muted: false, budget: rate * 2 * 4, budgetAt: startedAt,
      };
      for (const mid of ctx.messageIds ?? []) call.seen.set(String(mid), "");
      if (ctx.priorFailureTaskId !== undefined) call.taskUpd.set(`failure:${ctx.priorFailureTaskId}`, "failed");
      call.timer.unref?.(); this.#calls.set(id, call); this.#cmds.set(cmdKey, { id, topicId: scope.topicId, at: startedAt });
      return { ...session };
    });
  }

  async attach(id: string, principalId: string, sock: WebSocket): Promise<void> {
    const c = this.#calls.get(id);
    if (!c || c.closing || c.sealed) fail(410, "voice_call_ended", "通话不存在或已经结束。");
    if (c.scope.principalId !== principalId) fail(403, "voice_call_forbidden", "无权访问此通话。");
    if (c.sock) fail(409, "voice_call_attached", "通话已连接。");
    clearTimeout(c.timer); c.sock = sock;
    sock.on("message", (d, bin) => this.#input(c, d, bin)).once("close", () => { void this.#finish(c); }).once("error", () => { void this.#finish(c); });
    this.#send(c, { type: "state", state: "connecting" });
    c.opening = (async () => {
      try {
        const cfg = await this.#opts.voice.liveConfig();
        if (c.closing || c.sealed) return;
        if (cfgKey(cfg) !== c.cfgId) fail(409, "voice_call_settings_changed", "通话设置已变更，请重新连接。");
        const conn = await (this.#opts.openLive ?? openVoiceLive)({
          ...cfg, instructions: c.ctx.instructions, history: c.ctx.history, signal: c.ctl.signal,
          onEvent: (e) => this.#event(c, e), onDelegate: (r) => this.#delegate(c, r),
        });
        c.conn = conn;
        if (c.closing || c.sealed) { conn.close(); return; }
        conn.setMuted(c.muted);
        for (const chunk of c.pendAudio.splice(0)) if (!c.muted) conn.sendAudio(chunk);
        c.pendBytes = 0;
        void conn.closed.then(() => this.#finish(c), () => this.#fail(c, "语音连接已断开。", "voice_upstream_closed"));
      } catch (e) {
        if (c.closing || c.sealed) return;
        const k = e instanceof VoiceCallsError || (e instanceof Error && e.name === "VoiceLiveError" && typeof (e as { code?: unknown }).code === "string") ? (e as Error & { code: string }) : undefined;
        await this.#fail(c, k?.message ?? "语音连接失败，请检查通话配置后重试。", k?.code ?? "voice_connection_failed");
      }
    })();
    await c.opening;
  }

  #send(c: Call, ev: VoiceCallEvent) {
    if (c.closing || c.sealed || !c.sock || c.sock.readyState !== 1) return;
    if (c.sock.bufferedAmount > MAX_BUF) { void this.#finish(c); return; }
    try { c.sock.send(JSON.stringify(ev)); } catch { void this.#finish(c); }
  }

  #effect(c: Call, work: () => Promise<void>) {
    c.effects = c.effects.then(work).catch(() => {
      this.#send(c, { type: "error", code: "voice_history_failed", message: "保存通话记录失败，请重试。" });
      queueMicrotask(() => { void this.#finish(c); });
    });
  }

  #enqueueTranscript(c: Call, ev: Transcript) {
    if (c.sealed) return;
    const text = ev.text.trim().slice(0, MAX_TXT); if (!text) return;
    const itemId = ev.id?.trim() || undefined, fKey = `${ev.role}:${itemId ?? text}`;
    c.interim.delete(`${ev.role}:${itemId ?? "__anon__"}`);
    if (itemId ? c.finals.has(fKey) : c.finals.get(fKey) === text) return;
    c.finals.set(fKey, text);
    const norm: Transcript = compact({ type: "transcript" as const, role: ev.role, text, final: true, id: itemId, incomplete: ev.incomplete ? true : undefined });
    this.#effect(c, async () => { if (await this.#opts.transcript(c.scope.topicId, norm, c.id, c.conversationId) !== false) c.persistedCount++; });
  }

  #event(c: Call, ev: VoiceCallEvent) {
    if (c.sealed) return;
    if (ev.type === "transcript" && ev.text.trim()) {
      const text = ev.text.trim().slice(0, MAX_TXT), itemId = ev.id?.trim() || undefined;
      if (ev.final) this.#enqueueTranscript(c, compact({ ...ev, id: itemId, text }));
      else if (!c.finals.has(`${ev.role}:${itemId ?? text}`)) c.interim.set(`${ev.role}:${itemId ?? "__anon__"}`, compact({ role: ev.role, id: itemId, text }));
    }
    if (!c.closing) { this.#send(c, ev); if (ev.type === "error") void this.#finish(c); }
  }

  #delegate(c: Call, req: { id: string; text: string }) {
    if (c.sealed || c.delegated.has(req.id)) return;
    if (!req.id || req.id.length > 240 || !req.text.trim() || req.text.length > MAX_TXT) {
      return this.#send(c, { type: "error", code: "invalid_voice_delegation", message: "没有听清任务要求，请再说一次。" });
    }
    c.delegated.add(req.id);
    this.#effect(c, async () => {
      if (c.sealed) return;
      try {
        const res = await this.#opts.delegate(compact({ topicId: c.scope.topicId, conversationId: c.conversationId, principalId: c.scope.principalId, callId: c.id, delegationId: req.id, text: req.text.trim() }));
        if (isRecord(res)) {
          if (typeof res.ticketId === "string" && res.ticketId) c.tickets.add(res.ticketId);
          if (Array.isArray(res.ticketIds)) for (const t of res.ticketIds) if (typeof t === "string" && t) c.tickets.add(t);
        }
        this.#toLive(c, (x) => x.sendTaskResult(req.id, "请求已提交给当前 Kulo 会话处理，进展和结果将单独更新。", true));
      } catch { this.#toLive(c, (x) => x.sendTaskResult(req.id, "任务提交状态尚未确认，请查看当前会话。", true)); }
    });
  }

  #input(c: Call, raw: RawData, binary: boolean) {
    if (c.closing || c.sealed) return;
    const bad = () => { void this.#fail(c, "语音数据格式无效。", "invalid_voice_audio"); };
    const buf = toBuf(raw); if (binary || buf.length > MAX_FRAME) return bad();
    let v: unknown; try { v = JSON.parse(buf.toString("utf8")); } catch { return bad(); }
    if (!isRecord(v)) return bad();
    const keys = Object.keys(v);
    if (v.type === "close" && keys.length === 1) { void this.#finish(c); return; }
    if (v.type === "mute" && typeof v.muted === "boolean" && keys.every((k) => k === "type" || k === "muted")) {
      c.muted = v.muted; if (c.muted) { c.pendAudio.length = 0; c.pendBytes = 0; }
      try { c.conn?.setMuted(c.muted); } catch { void this.#fail(c, "麦克风状态同步失败，请重新连接。", "voice_mute_failed"); }
      return;
    }
    if (v.type !== "audio" || keys.some((k) => k !== "type" && k !== "data")) return bad();
    const dec = decodePcm16Base64(v.data); if (typeof dec === "string") return bad();
    if (c.muted) return;
    const now = this.#now(), rate = c.session.inputSampleRate * 2;
    c.budget = Math.min(rate * 4, c.budget + Math.max(0, now - c.budgetAt) / 1000 * rate); c.budgetAt = now;
    if (dec.length > c.budget) { void this.#fail(c, "语音发送过快，请重新连接。", "voice_audio_rate_exceeded"); return; }
    c.budget -= dec.length;
    try {
      const data = v.data as string;
      if (c.conn) c.conn.sendAudio(data);
      else if (c.pendBytes + dec.length <= rate * 2) { c.pendAudio.push(data); c.pendBytes += dec.length; }
      else void this.#fail(c, "语音连接尚未就绪，请重新连接。", "voice_audio_not_ready");
    } catch { void this.#fail(c, "语音发送失败，请重新连接。", "voice_audio_failed"); }
  }

  topicUpdated(topicId: string, msgs: ChatDisplayItem[], live: LiveStreamState) {
    if (this.#closed) return;
    this.#topicMsgs.set(topicId, msgs.slice(-100));
    if (this.#topicMsgs.size > 128) this.#topicMsgs.delete(this.#topicMsgs.keys().next().value!);
    for (const c of this.#calls.values()) {
      if (c.closing || c.sealed || c.scope.topicId !== topicId) continue;
      for (const m of msgs) {
        const id = String(m.id), prev = c.seen.get(id); c.seen.set(id, m.text);
        if (m.role !== "assistant" || isVoiceMsg(m) || prev === "" || !m.text.trim()) continue;
        if (!c.ctx.messageIds && prev === undefined && c.ctx.history.some((h) => h.role === "assistant" && h.text === m.text)) continue;
        const u = c.routerUpd.get(id);
        if ((!u && prev === m.text) || (u?.text === m.text && (u.spoken || live.busy))) continue;
        c.routerUpd.set(id, { text: m.text, spoken: !live.busy });
        this.#toLive(c, (x) => x.sendNotification(`当前会话的后端更新：\n${m.text.trim().slice(0, MAX_RES)}`, !live.busy));
      }
      if (live.runFailure) {
        const k = `failure:${live.runFailure.taskId ?? "router"}`;
        if (!c.taskUpd.has(k)) { c.taskUpd.set(k, "failed"); this.#toLive(c, (x) => x.sendNotification("当前会话处理遇到错误，详细信息已保留在聊天中。", true)); }
      }
    }
  }

  taskUpdated(topicId: string, taskId: string, summary: string, status: string) {
    if (this.#closed) return;
    const fp = JSON.stringify([status, summary]);
    const base = this.#topicTasks.get(topicId) ?? (this.#topicTasks.set(topicId, new Map()), this.#topicTasks.get(topicId)!);
    base.set(taskId, fp);
    for (const c of this.#calls.values()) {
      if (c.sealed || c.scope.topicId !== topicId) continue;
      if (c.delegated.size > 0 && !c.initTasks.has(taskId)) c.tickets.add(taskId);
      if (c.closing || !summary.trim() || c.taskUpd.get(taskId) === fp) continue;
      c.taskUpd.set(taskId, fp);
      this.#toLive(c, (x) => x.sendNotification(`工单 ${taskId}（${status}）的更新：\n${summary.trim().slice(0, MAX_RES)}`, TERMINAL.has(status)));
    }
  }

  #toLive(c: Call, fn: (conn: VoiceLiveConnection) => void) {
    if (!c.closing && !c.sealed && c.conn) {
      try { fn(c.conn); } catch { void this.#fail(c, "通话连接已中断，任务结果仍保留在当前会话。", "voice_result_delivery_failed"); }
    }
  }
  async #fail(c: Call, message: string, code: string) { this.#send(c, { type: "error", message, code }); await this.#finish(c); }

  #finish(c: Call): Promise<void> {
    if (c.finishing) return c.finishing;
    let release!: () => void;
    const start = new Promise<void>((r) => { release = r; });
    c.finishing = start.then(async () => {
      let timedOut = false;
      if (c.conn) {
        let t: ReturnType<typeof setTimeout> | undefined;
        try {
          const out = await Promise.race([
            c.conn.closed.then(() => "closed" as const, () => "closed" as const),
            new Promise<"timeout">((r) => { t = setTimeout(() => r("timeout"), this.#opts.drainTimeoutMs ?? 3_500); t.unref?.(); }),
          ]);
          if (out === "timeout") { timedOut = true; c.ctl.abort(); }
        } finally { if (t) clearTimeout(t); }
      }
      if (timedOut && !c.sealed) {
        for (const i of [...c.interim.values()]) this.#enqueueTranscript(c, compact({ type: "transcript" as const, role: i.role, id: i.id, text: i.text, final: true, incomplete: true }));
        c.interim.clear();
      }
      for (;;) { const cur = c.effects; await cur; if (c.effects === cur) break; }
      c.sealed = true; c.interim.clear();
      if (c.persistedCount > 0 && this.#opts.summary) {
        const endedAt = this.#now();
        try {
          await this.#opts.summary(compact({
            topicId: c.scope.topicId, conversationId: c.conversationId, callId: c.id, startedAt: c.startedAt, endedAt,
            durationMs: Math.max(0, endedAt - c.startedAt), turnCount: c.persistedCount, delegatedTicketIds: [...c.tickets], hadDelegations: c.delegated.size > 0,
          }));
        } catch { /* Summary errors must not block teardown. */ }
      }
    }).finally(() => { c.sealed = true; this.#calls.delete(c.id); });
    this.#send(c, { type: "state", state: "ended" });
    c.closing = true; clearTimeout(c.timer); c.pendAudio.length = 0; c.pendBytes = 0;
    if (c.conn) c.conn.close(); else c.ctl.abort();
    if (c.sock && c.sock.readyState < 2) c.sock.close(1000, "Call ended");
    release();
    return c.finishing;
  }

  async end(id: string, principalId: string): Promise<void> {
    const c = this.#calls.get(id); if (!c) return;
    if (c.scope.principalId !== principalId) fail(403, "voice_call_forbidden", "无权访问此通话。");
    await this.#finish(c);
  }
  hasActiveCalls() { return [...this.#calls.values()].some((c) => !c.closing && !c.sealed); }
  hasActiveOrPendingCallForTopic(topicId: string) { return this.#creating.has(topicId) || [...this.#calls.values()].some((c) => c.scope.topicId === topicId && (!c.sealed || Boolean(c.finishing))); }
  async close() {
    this.#closed = true; await this.#q.drain();
    await Promise.all([...this.#calls.values()].map((c) => this.#finish(c)));
    this.#cmds.clear(); this.#topicMsgs.clear(); this.#topicTasks.clear();
  }
}
