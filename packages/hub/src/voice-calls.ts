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
  openLive?: typeof openVoiceLive;
  canCreateCall?: (topicId: string) => Promise<void> | void;
  pendingTimeoutMs?: number; drainTimeoutMs?: number; now?: () => number;
}

interface Call {
  id: string; conversationId?: number; startedAt: number; scope: VoiceCallScope; configuration: string;
  context: Awaited<ReturnType<KuloVoiceCallsOptions["context"]>>; session: VoiceCallSession;
  controller: AbortController; timer: ReturnType<typeof setTimeout>; closing: boolean; sealed: boolean;
  socket?: WebSocket; connection?: VoiceLiveConnection; opening?: Promise<void>; finishing?: Promise<void>;
  effects: Promise<void>; delegated: Set<string>; initialTaskIds: Set<string>; delegatedTicketIds: Set<string>;
  seen: Map<string, string>; interimTranscripts: Map<string, { role: "user" | "assistant"; id?: string; text: string }>;
  finalTranscripts: Map<string, string>; persistedTranscriptCount: number;
  taskUpdates: Map<string, string>; routerUpdates: Map<string, { text: string; spoken: boolean }>;
  pendingAudio: string[]; pendingAudioBytes: number; muted: boolean; audioBudget: number; audioBudgetAt: number;
}

const MAX_SOCKET_BUFFER = 2 * 1024 * 1024;
const MAX_AUDIO_FRAME = 96 * 1024;
const MAX_TRANSCRIPT = 64_000;
const MAX_RESULT = 1400;
const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "ready", "done"]);

function failCall(status: number, code: string, message: string): never { throw new VoiceCallsError(status, code, message); }
const checkId = (value: unknown, name: string): string => parseVoiceToken(value, () => failCall(400, "invalid_voice_call", `${name}无效。`), 240);
const configId = (c: VoiceCallConfiguration) => JSON.stringify([c.provider, c.baseUrl ?? "", c.modelId, c.voice]);
const isVoiceMsg = (m: ChatDisplayItem) => Boolean((m as ChatDisplayItem & { voiceCallId?: string }).voiceCallId || m.meta?.voiceCallId);
const frameBuf = (d: RawData): Buffer => Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d);

export class KuloVoiceCalls {
  readonly #opts: KuloVoiceCallsOptions;
  readonly #calls = new Map<string, Call>();
  readonly #commands = new Map<string, { id: string; topicId: string; at: number }>();
  readonly #topicMessages = new Map<string, ChatDisplayItem[]>();
  readonly #topicTasks = new Map<string, Map<string, string>>();
  readonly #creatingTopics = new Set<string>();
  readonly #queue = new SerialQueue();
  #closed = false;

  constructor(options: KuloVoiceCallsOptions) { this.#opts = options; }
  #now = () => this.#opts.now?.() ?? Date.now();

  create(input: VoiceCallScope): Promise<VoiceCallSession> {
    const scope: VoiceCallScope = {
      topicId: checkId(input?.topicId, "会话"), clientId: checkId(input?.clientId, "客户端"),
      principalId: checkId(input?.principalId, "设备"), commandId: checkId(input?.commandId, "请求标识"),
    };
    return this.#queue.run(async () => {
      if (this.#closed) failCall(503, "voice_calls_closed", "语音服务已关闭。");
      const now = this.#now();
      for (const [k, v] of this.#commands) if (now - v.at > 10 * 60_000 && !this.#calls.has(v.id)) this.#commands.delete(k);
      const cmdKey = JSON.stringify([scope.principalId, scope.clientId, scope.commandId]);
      const prev = this.#commands.get(cmdKey);
      if (prev) {
        if (prev.topicId !== scope.topicId) failCall(409, "voice_call_command_conflict", "通话请求已用于其他会话。");
        const existing = this.#calls.get(prev.id);
        if (!existing || existing.closing || existing.sealed) failCall(410, "voice_call_ended", "通话已结束，请重新发起。");
        return { ...existing.session };
      }
      if ([...this.#calls.values()].some((c) => !c.closing && !c.sealed && c.scope.principalId === scope.principalId)) {
        failCall(409, "voice_call_active", "已有正在进行的通话。");
      }
      await Promise.all([...this.#calls.values()].filter((c) => (c.closing || c.sealed) && c.scope.principalId === scope.principalId).map((c) => c.finishing));
      await this.#opts.canCreateCall?.(scope.topicId);
      this.#creatingTopics.add(scope.topicId);
      let config: VoiceCallConfiguration, context: Awaited<ReturnType<KuloVoiceCallsOptions["context"]>>;
      try {
        config = await this.#opts.voice.liveConfig();
        context = await this.#opts.context(scope.topicId, scope.principalId);
      } finally { this.#creatingTopics.delete(scope.topicId); }
      if (this.#closed) failCall(503, "voice_calls_closed", "语音服务已关闭。");
      const id = `call_${randomUUID().replaceAll("-", "")}`, startedAt = this.#now();
      const inputSampleRate = config.provider === "openai" ? 24000 : 16000;
      const session: VoiceCallSession = { id, wsPath: `/api/voice/calls/${id}/socket`, inputSampleRate, outputSampleRate: 24000 };
      const topicTasks = this.#topicTasks.get(scope.topicId);
      const call: Call = {
        id, ...(context.conversationId !== undefined ? { conversationId: context.conversationId } : {}),
        startedAt, scope, configuration: configId(config), context, session, controller: new AbortController(),
        timer: setTimeout(() => { void this.#finish(call); }, this.#opts.pendingTimeoutMs ?? 30_000),
        closing: false, sealed: false, effects: Promise.resolve(), delegated: new Set(),
        initialTaskIds: new Set(topicTasks?.keys()), delegatedTicketIds: new Set(),
        seen: new Map((this.#topicMessages.get(scope.topicId) ?? []).map((m) => [String(m.id), m.text])),
        interimTranscripts: new Map(), finalTranscripts: new Map(), persistedTranscriptCount: 0,
        taskUpdates: new Map(topicTasks), routerUpdates: new Map(), pendingAudio: [], pendingAudioBytes: 0,
        muted: false, audioBudget: inputSampleRate * 2 * 4, audioBudgetAt: startedAt,
      };
      for (const entryId of context.messageIds ?? []) call.seen.set(String(entryId), "");
      if (context.priorFailureTaskId !== undefined) call.taskUpdates.set(`failure:${context.priorFailureTaskId}`, "failed");
      call.timer.unref?.();
      this.#calls.set(id, call);
      this.#commands.set(cmdKey, { id, topicId: scope.topicId, at: startedAt });
      return { ...session };
    });
  }

  async attach(id: string, principalId: string, socket: WebSocket): Promise<void> {
    const call = this.#calls.get(id);
    if (!call || call.closing || call.sealed) failCall(410, "voice_call_ended", "通话不存在或已经结束。");
    if (call.scope.principalId !== principalId) failCall(403, "voice_call_forbidden", "无权访问此通话。");
    if (call.socket) failCall(409, "voice_call_attached", "通话已连接。");
    clearTimeout(call.timer);
    call.socket = socket;
    socket.on("message", (data, binary) => this.#input(call, data, binary))
      .once("close", () => { void this.#finish(call); })
      .once("error", () => { void this.#finish(call); });
    this.#send(call, { type: "state", state: "connecting" });
    call.opening = (async () => {
      try {
        const config = await this.#opts.voice.liveConfig();
        if (call.closing || call.sealed) return;
        if (configId(config) !== call.configuration) failCall(409, "voice_call_settings_changed", "通话设置已变更，请重新连接。");
        const conn = await (this.#opts.openLive ?? openVoiceLive)({
          ...config, instructions: call.context.instructions, history: call.context.history, signal: call.controller.signal,
          onEvent: (e) => this.#event(call, e), onDelegate: (r) => this.#delegate(call, r),
        });
        call.connection = conn;
        if (call.closing || call.sealed) { conn.close(); return; }
        conn.setMuted(call.muted);
        for (const chunk of call.pendingAudio.splice(0)) if (!call.muted) conn.sendAudio(chunk);
        call.pendingAudioBytes = 0;
        void conn.closed.then(() => this.#finish(call), () => this.#fail(call, "语音连接已断开。", "voice_upstream_closed"));
      } catch (err) {
        if (call.closing || call.sealed) return;
        const known = err instanceof VoiceCallsError || (err instanceof Error && err.name === "VoiceLiveError" && typeof (err as { code?: unknown }).code === "string")
          ? (err as Error & { code: string }) : undefined;
        await this.#fail(call, known?.message ?? "语音连接失败，请检查通话配置后重试。", known?.code ?? "voice_connection_failed");
      }
    })();
    await call.opening;
  }

  #send(call: Call, event: VoiceCallEvent): void {
    const s = call.socket;
    if (call.closing || call.sealed || !s || s.readyState !== 1) return;
    if (s.bufferedAmount > MAX_SOCKET_BUFFER) { void this.#finish(call); return; }
    try { s.send(JSON.stringify(event)); } catch { void this.#finish(call); }
  }

  #enqueueEffect(call: Call, work: () => Promise<void>): void {
    call.effects = call.effects.then(work).catch(() => {
      this.#send(call, { type: "error", code: "voice_history_failed", message: "保存通话记录失败，请重试。" });
      queueMicrotask(() => { void this.#finish(call); });
    });
  }

  #enqueueTranscript(call: Call, event: Transcript): void {
    if (call.sealed) return;
    const text = event.text.trim().slice(0, MAX_TRANSCRIPT);
    if (!text) return;
    const itemId = event.id?.trim() || undefined;
    const interimKey = `${event.role}:${itemId ?? "__anon__"}`, finalKey = `${event.role}:${itemId ?? text}`;
    call.interimTranscripts.delete(interimKey);
    if (itemId ? call.finalTranscripts.has(finalKey) : call.finalTranscripts.get(finalKey) === text) return;
    call.finalTranscripts.set(finalKey, text);
    const normalized: Transcript = compact({ type: "transcript" as const, role: event.role, text, final: true, id: itemId, incomplete: event.incomplete ? true : undefined });
    this.#enqueueEffect(call, async () => {
      if (await this.#opts.transcript(call.scope.topicId, normalized, call.id, call.conversationId) !== false) call.persistedTranscriptCount++;
    });
  }

  #event(call: Call, event: VoiceCallEvent): void {
    if (call.sealed) return;
    if (event.type === "transcript" && event.text.trim()) {
      const text = event.text.trim().slice(0, MAX_TRANSCRIPT), itemId = event.id?.trim() || undefined;
      if (event.final) this.#enqueueTranscript(call, compact({ ...event, id: itemId, text }));
      else if (!call.finalTranscripts.has(`${event.role}:${itemId ?? text}`)) {
        call.interimTranscripts.set(`${event.role}:${itemId ?? "__anon__"}`, compact({ role: event.role, id: itemId, text }));
      }
    }
    if (!call.closing) {
      this.#send(call, event);
      if (event.type === "error") void this.#finish(call);
    }
  }

  #delegate(call: Call, req: { id: string; text: string }): void {
    if (call.sealed || call.delegated.has(req.id)) return;
    if (!req.id || req.id.length > 240 || !req.text.trim() || req.text.length > MAX_TRANSCRIPT) {
      this.#send(call, { type: "error", code: "invalid_voice_delegation", message: "没有听清任务要求，请再说一次。" });
      return;
    }
    call.delegated.add(req.id);
    this.#enqueueEffect(call, async () => {
      if (call.sealed) return;
      try {
        const res = await this.#opts.delegate(compact({
          topicId: call.scope.topicId, conversationId: call.conversationId,
          principalId: call.scope.principalId, callId: call.id, delegationId: req.id, text: req.text.trim(),
        }));
        if (isRecord(res)) {
          if (typeof res.ticketId === "string" && res.ticketId) call.delegatedTicketIds.add(res.ticketId);
          if (Array.isArray(res.ticketIds)) for (const tid of res.ticketIds) if (typeof tid === "string" && tid) call.delegatedTicketIds.add(tid);
        }
        this.#sendToLive(call, (c) => c.sendTaskResult(req.id, "请求已提交给当前 Kulo 会话处理，进展和结果将单独更新。", true));
      } catch {
        this.#sendToLive(call, (c) => c.sendTaskResult(req.id, "任务提交状态尚未确认，请查看当前会话。", true));
      }
    });
  }

  #input(call: Call, raw: RawData, binary: boolean): void {
    if (call.closing || call.sealed) return;
    const failAudio = () => { void this.#fail(call, "语音数据格式无效。", "invalid_voice_audio"); };
    const bytes = frameBuf(raw);
    if (binary || bytes.length > MAX_AUDIO_FRAME) return failAudio();
    let val: unknown;
    try { val = JSON.parse(bytes.toString("utf8")); } catch { return failAudio(); }
    if (!isRecord(val)) return failAudio();
    const keys = Object.keys(val);
    if (val.type === "close" && keys.length === 1) { void this.#finish(call); return; }
    if (val.type === "mute" && typeof val.muted === "boolean" && keys.every((k) => k === "type" || k === "muted")) {
      call.muted = val.muted;
      if (call.muted) { call.pendingAudio.length = 0; call.pendingAudioBytes = 0; }
      try { call.connection?.setMuted(call.muted); } catch { void this.#fail(call, "麦克风状态同步失败，请重新连接。", "voice_mute_failed"); }
      return;
    }
    if (val.type !== "audio" || keys.some((k) => k !== "type" && k !== "data")) return failAudio();
    const decoded = decodePcm16Base64(val.data);
    if (typeof decoded === "string") return failAudio();
    const audioData = val.data as string;
    if (call.muted) return;
    const now = this.#now(), rate = call.session.inputSampleRate * 2;
    call.audioBudget = Math.min(rate * 4, call.audioBudget + Math.max(0, now - call.audioBudgetAt) / 1000 * rate);
    call.audioBudgetAt = now;
    if (decoded.length > call.audioBudget) { void this.#fail(call, "语音发送过快，请重新连接。", "voice_audio_rate_exceeded"); return; }
    call.audioBudget -= decoded.length;
    try {
      if (call.connection) call.connection.sendAudio(audioData);
      else if (call.pendingAudioBytes + decoded.length <= rate * 2) { call.pendingAudio.push(audioData); call.pendingAudioBytes += decoded.length; }
      else void this.#fail(call, "语音连接尚未就绪，请重新连接。", "voice_audio_not_ready");
    } catch { void this.#fail(call, "语音发送失败，请重新连接。", "voice_audio_failed"); }
  }

  topicUpdated(topicId: string, messages: ChatDisplayItem[], live: LiveStreamState): void {
    if (this.#closed) return;
    this.#topicMessages.set(topicId, messages.slice(-100));
    if (this.#topicMessages.size > 128) this.#topicMessages.delete(this.#topicMessages.keys().next().value!);
    for (const call of this.#calls.values()) {
      if (call.closing || call.sealed || call.scope.topicId !== topicId) continue;
      for (const msg of messages) {
        const id = String(msg.id), prev = call.seen.get(id);
        call.seen.set(id, msg.text);
        if (msg.role !== "assistant" || isVoiceMsg(msg) || prev === "" || !msg.text.trim()) continue;
        if (!call.context.messageIds && prev === undefined && call.context.history.some((h) => h.role === "assistant" && h.text === msg.text)) continue;
        const upd = call.routerUpdates.get(id);
        if ((!upd && prev === msg.text) || (upd?.text === msg.text && (upd.spoken || live.busy))) continue;
        call.routerUpdates.set(id, { text: msg.text, spoken: !live.busy });
        this.#sendToLive(call, (c) => c.sendNotification(`当前会话的后端更新：\n${msg.text.trim().slice(0, MAX_RESULT)}`, !live.busy));
      }
      if (live.runFailure) {
        const key = `failure:${live.runFailure.taskId ?? "router"}`;
        if (!call.taskUpdates.has(key)) {
          call.taskUpdates.set(key, "failed");
          this.#sendToLive(call, (c) => c.sendNotification("当前会话处理遇到错误，详细信息已保留在聊天中。", true));
        }
      }
    }
  }

  taskUpdated(topicId: string, taskId: string, summary: string, status: string): void {
    if (this.#closed) return;
    const fp = JSON.stringify([status, summary]);
    let base = this.#topicTasks.get(topicId);
    if (!base) { base = new Map(); this.#topicTasks.set(topicId, base); }
    base.set(taskId, fp);
    for (const call of this.#calls.values()) {
      if (call.sealed || call.scope.topicId !== topicId) continue;
      if (call.delegated.size > 0 && !call.initialTaskIds.has(taskId)) call.delegatedTicketIds.add(taskId);
      if (call.closing || !summary.trim() || call.taskUpdates.get(taskId) === fp) continue;
      call.taskUpdates.set(taskId, fp);
      this.#sendToLive(call, (c) => c.sendNotification(`工单 ${taskId}（${status}）的更新：\n${summary.trim().slice(0, MAX_RESULT)}`, TERMINAL_STATUSES.has(status)));
    }
  }

  #sendToLive(call: Call, fn: (conn: VoiceLiveConnection) => void): void {
    if (call.closing || call.sealed || !call.connection) return;
    try { fn(call.connection); } catch { void this.#fail(call, "通话连接已中断，任务结果仍保留在当前会话。", "voice_result_delivery_failed"); }
  }

  async #fail(call: Call, message: string, code: string): Promise<void> {
    this.#send(call, { type: "error", message, code });
    await this.#finish(call);
  }

  #finish(call: Call): Promise<void> {
    if (call.finishing) return call.finishing;
    let release!: () => void;
    const start = new Promise<void>((r) => { release = r; });
    call.finishing = start.then(async () => {
      let timedOut = false;
      if (call.connection) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const outcome = await Promise.race([
            call.connection.closed.then(() => "closed" as const, () => "closed" as const),
            new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), this.#opts.drainTimeoutMs ?? 3_500); timer.unref?.(); }),
          ]);
          if (outcome === "timeout") { timedOut = true; call.controller.abort(); }
        } finally { if (timer) clearTimeout(timer); }
      }
      if (timedOut && !call.sealed) {
        for (const i of [...call.interimTranscripts.values()]) {
          this.#enqueueTranscript(call, compact({ type: "transcript" as const, role: i.role, id: i.id, text: i.text, final: true, incomplete: true }));
        }
        call.interimTranscripts.clear();
      }
      for (;;) { const cur = call.effects; await cur; if (call.effects === cur) break; }
      call.sealed = true; call.interimTranscripts.clear();
      if (call.persistedTranscriptCount > 0 && this.#opts.summary) {
        const endedAt = this.#now();
        try {
          await this.#opts.summary(compact({
            topicId: call.scope.topicId, conversationId: call.conversationId, callId: call.id, startedAt: call.startedAt, endedAt,
            durationMs: Math.max(0, endedAt - call.startedAt), turnCount: call.persistedTranscriptCount,
            delegatedTicketIds: [...call.delegatedTicketIds], hadDelegations: call.delegated.size > 0,
          }));
        } catch { /* Summary write failures must not prevent call teardown. */ }
      }
    }).finally(() => { call.sealed = true; this.#calls.delete(call.id); });
    this.#send(call, { type: "state", state: "ended" });
    call.closing = true; clearTimeout(call.timer); call.pendingAudio.length = 0; call.pendingAudioBytes = 0;
    if (call.connection) call.connection.close(); else call.controller.abort();
    if (call.socket && call.socket.readyState < 2) call.socket.close(1000, "Call ended");
    release();
    return call.finishing;
  }

  async end(id: string, principalId: string): Promise<void> {
    const call = this.#calls.get(id);
    if (!call) return;
    if (call.scope.principalId !== principalId) failCall(403, "voice_call_forbidden", "无权访问此通话。");
    await this.#finish(call);
  }

  hasActiveCalls(): boolean { return [...this.#calls.values()].some((c) => !c.closing && !c.sealed); }
  hasActiveOrPendingCallForTopic(topicId: string): boolean {
    return this.#creatingTopics.has(topicId) || [...this.#calls.values()].some((c) => c.scope.topicId === topicId && (!c.sealed || Boolean(c.finishing)));
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue.drain();
    await Promise.all([...this.#calls.values()].map((c) => this.#finish(c)));
    this.#commands.clear(); this.#topicMessages.clear(); this.#topicTasks.clear();
  }
}
