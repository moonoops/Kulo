import { randomUUID } from "node:crypto";
import type { RawData, WebSocket } from "ws";
import { isVoiceOpusAvailable, VoiceOpusTranscoder } from "@kulo/env";
import {
  decodeVoiceBinaryFrame, encodeVoiceBinaryFrame, redactSecrets, supportsWebRtcLiveVideo, supportsWsLiveVideo,
  VoiceBinaryFrameType, voiceBinaryPlaybackId,
  type ChatDisplayItem, type LiveStreamState, type VoiceCallEvent, type VoiceCallSession,
  type VoiceLiveProvider,
} from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { openVoiceLive, type VoiceLiveConnection } from "./voice-live-adapters.js";
import { parseLiveOffer, VoiceCallTools, type SpokenRequest } from "./voice-call-tools.js";
import { validVoiceFrame } from "./voice-delegation.js";
import { LiveMeter, type LiveMode } from "./voice-live-session.js";
import { decodePcm16Base64, parseVoiceToken } from "./voice-tts.js";
import { VoicePlaybackLedger } from "./voice-playback.js";
import { VOICE_CALL_MERGE_GAP_MS } from "./voice-call-projection.js";
import { containsHighRiskSecret, isClearlyNonVisualRequest } from "./voice-frame-policy.js";
import type { VoiceReply } from "./voice-delivery.js";
import { formatVoiceReply } from "./voice-reply-format.js";
import { monitorLiveSocket, validVideoOffer } from "./voice-webrtc.js";
import { mapVoiceEdgeEventToCallEvent, type VoiceEdgeCoordinatorHandle, type VoiceEdgeLiveProxy } from "./voice-edge-coordinator.js";
import type { KuloVoiceCallsOptions, Transcript, VoiceCallConfiguration, VoiceCallScope, VoiceCallSummaryInput } from "./voice-call-contract.js";
export type { KuloVoiceCallsOptions, VoiceCallConfiguration, VoiceCallScope, VoiceCallSummaryInput } from "./voice-call-contract.js";

export class VoiceCallsError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "VoiceCallsError"; }
}
interface Call {
  playback?: VoicePlaybackLedger;
  id: string; callGroupId: string; conversationId?: number; startedAt: number; scope: VoiceCallScope; cfgId: string;
  ctx: Awaited<ReturnType<KuloVoiceCallsOptions["context"]>>; session: VoiceCallSession;
  ctl: AbortController; timer: ReturnType<typeof setTimeout>; closing: boolean; sealed: boolean;
  sock?: WebSocket; conn?: VoiceLiveConnection; opening?: Promise<void>; finishing?: Promise<void>;
  effects: Promise<void>; transcriptEffects: Promise<void>; transcriptFailed: boolean;
  delegated: Set<string>; openDelegations: string[]; initTasks: Set<string>; tickets: Set<string>;
  seen: Map<string, string>; interim: Map<string, { role: "user" | "assistant"; id?: string; text: string }>;
  finals: Map<string, string>; persistedCount: number;
  taskUpd: Map<string, string>; routerUpd: Map<string, { text: string; spoken: boolean; thinking?: boolean }>;
  pendAudio: string[]; pendBytes: number; pendFrame?: string; muted: boolean; budget: number; budgetAt: number;
  frameBudget: number; frameBudgetAt: number;
  provider: VoiceLiveProvider; liveMode?: LiveMode;
  sharing?: "camera" | "screen" | "off";
  autoAttachFrame: boolean;
  tools?: VoiceCallTools; video?: true; meter: LiveMeter;
  highlights: NonNullable<VoiceCallSummaryInput["highlights"]>;
  recentTurns: Array<{ role: "user" | "assistant"; text: string }>;
  requests: string[]; facts: string[]; submitted: number;
  savingFact?: boolean; revoked?: boolean;
  stopMonitor?: () => void;
  opus?: VoiceOpusTranscoder;
  opusOutSeq: number;
  edgeProxy?: VoiceEdgeLiveProxy;
  edgeArmed?: boolean;
}

const MAX_BUF = 2 * 1024 * 1024, MAX_FRAME = 96 * 1024, MAX_TXT = 64_000, MAX_RES = 1400;
const TERMINAL = new Set(["completed", "failed", "stopped", "ready", "done"]);
function fail(s: number, c: string, m: string): never { throw new VoiceCallsError(s, c, m); }
const chkId = (v: unknown, name: string) => parseVoiceToken(v, () => fail(400, "invalid_voice_call", `${name}无效。`), 240);
const cfgKey = (c: VoiceCallConfiguration) => JSON.stringify([c.provider, c.baseUrl ?? "", c.modelId, c.voice, c.vertexProject ?? "", c.vertexLocation ?? ""]);
const isVoiceMsg = (m: ChatDisplayItem) => Boolean((m as ChatDisplayItem & { voiceCallId?: string }).voiceCallId || m.meta?.voiceCallId);
const toBuf = (d: RawData) => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d));

export class KuloVoiceCalls {
  readonly #opts: KuloVoiceCallsOptions;
  readonly #calls = new Map<string, Call>();
  readonly #cmds = new Map<string, { id: string; binding: string; at: number }>();
  readonly #recentGroups = new Map<string, { callGroupId: string; scope: VoiceCallScope; conversationId?: number; projectScope: string | null; endedAt: number }>();
  readonly #topicMsgs = new Map<string, ChatDisplayItem[]>();
  readonly #topicTasks = new Map<string, Map<string, string>>();
  readonly #creating = new Set<string>();
  readonly #q = new SerialQueue();
  #voiceEdge?: VoiceEdgeCoordinatorHandle;
  #closed = false;

  constructor(options: KuloVoiceCallsOptions) { this.#opts = options; this.#voiceEdge = options.voiceEdge; }
  setVoiceEdgeCoordinator(coordinator?: VoiceEdgeCoordinatorHandle) { this.#voiceEdge = coordinator; }
  #now = () => this.#opts.now?.() ?? Date.now();
  #log(phase: string, details: Record<string, unknown>) {
    console.warn("[KuloVoiceLive]", JSON.stringify(compact({ phase, ...details })));
  }

  #rememberGroup(c: Call, endedAt: number) {
    if (c.revoked) return;
    for (const [k, v] of this.#recentGroups) if (endedAt - v.endedAt > VOICE_CALL_MERGE_GAP_MS) this.#recentGroups.delete(k);
    this.#recentGroups.set(c.id, {
      callGroupId: c.callGroupId, scope: c.scope, conversationId: c.conversationId,
      projectScope: c.ctx.projectScope ?? null, endedAt,
    });
    if (this.#recentGroups.size > 64) this.#recentGroups.delete(this.#recentGroups.keys().next().value!);
  }

  #findRecentGroup(scope: VoiceCallScope, token: string | undefined, now: number, conversationId?: number, projectScope?: string | null): string | undefined {
    if (!token) return undefined;
    const rec = this.#recentGroups.get(token) ?? (scope.callGroupId === token
      ? [...this.#recentGroups.values()].findLast(r => r.callGroupId === token) : undefined);
    if (!rec || rec.scope.topicId !== scope.topicId || rec.scope.targetAgentId !== scope.targetAgentId || now - rec.endedAt > VOICE_CALL_MERGE_GAP_MS) return undefined;
    if (scope.targetAgentId && (rec.scope.principalId !== scope.principalId || rec.scope.clientId !== scope.clientId ||
      rec.scope.expectedWorkspaceRevision !== scope.expectedWorkspaceRevision || (scope.callGroupId && scope.callGroupId !== rec.callGroupId) ||
      (scope.resumeCallId && !this.#recentGroups.has(scope.resumeCallId)))) return undefined;
    if (conversationId !== undefined && rec.conversationId !== undefined && rec.conversationId !== conversationId) return undefined;
    if (projectScope !== undefined && rec.projectScope !== (projectScope ?? null)) return undefined;
    return rec.callGroupId;
  }

  create(input: VoiceCallScope): Promise<VoiceCallSession> {
    const scope: VoiceCallScope = compact({
      targetAgentId: input?.targetAgentId !== undefined ? chkId(input.targetAgentId, "通话对象") : undefined,
      expectedWorkspaceRevision: input?.expectedWorkspaceRevision,
      topicId: chkId(input?.topicId, "会话"), clientId: chkId(input?.clientId, "客户端"),
      principalId: chkId(input?.principalId, "设备"), commandId: chkId(input?.commandId, "请求标识"),
      resumeCallId: input?.resumeCallId !== undefined ? chkId(input.resumeCallId, "续接通话标识") : undefined,
      callGroupId: input?.callGroupId !== undefined ? chkId(input.callGroupId, "通话分组标识") : undefined,
    });
    scope.webrtc = input?.webrtc === true;
    scope.video = input?.video === true;
    scope.disallowVideo = input?.disallowVideo === true;
    if (input?.audioCodecs?.length) scope.audioCodecs = [...input.audioCodecs];
    return this.#q.run(async () => {
      if (this.#closed) fail(503, "voice_calls_closed", "语音服务已关闭。");
      const now = this.#now();
      for (const [k, v] of this.#cmds) if (now - v.at > 600_000 && !this.#calls.has(v.id)) this.#cmds.delete(k);
      const cmdKey = JSON.stringify([scope.principalId, scope.clientId, scope.commandId]), prev = this.#cmds.get(cmdKey);
      const binding = JSON.stringify([scope.topicId, scope.targetAgentId, scope.expectedWorkspaceRevision, scope.resumeCallId, scope.callGroupId]);
      if (prev) {
        if (prev.binding !== binding) fail(409, "voice_call_command_conflict", "通话请求已用于其他会话。");
        const cur = this.#calls.get(prev.id);
        if (!cur || cur.closing || cur.sealed) fail(410, "voice_call_ended", "通话已结束，请重新发起。");
        if (scope.targetAgentId && !await this.#authorized(cur)) fail(409, "voice_target_changed", "通话对象已变更，请重新选择。");
        return { ...cur.session };
      }
      if ([...this.#calls.values()].some((c) => !c.closing && !c.sealed && c.scope.principalId === scope.principalId)) fail(409, "voice_call_active", "已有正在进行的通话。");
      await Promise.all([...this.#calls.values()].filter((c) => (c.closing || c.sealed) && c.scope.principalId === scope.principalId).map((c) => c.finishing));
      await this.#opts.canCreateCall?.(scope.topicId, scope);
      this.#creating.add(scope.topicId);
      let cfg: VoiceCallConfiguration, ctx: Awaited<ReturnType<KuloVoiceCallsOptions["context"]>>;
      const recentHint = this.#findRecentGroup(scope, scope.resumeCallId ?? scope.callGroupId, now);
      try {
        if (scope.targetAgentId && (scope.resumeCallId || scope.callGroupId) && !recentHint) fail(409, "voice_resume_invalid", "无法验证原通话，请重新选择通话对象。");
        cfg = await this.#opts.voice.liveConfig();
        ctx = await this.#opts.context(scope.topicId, scope.principalId, scope.resumeCallId, scope.callGroupId ?? recentHint, scope);
      }
      finally { this.#creating.delete(scope.topicId); }
      if (this.#closed) fail(503, "voice_calls_closed", "语音服务已关闭。");
      const id = `call_${randomUUID().replaceAll("-", "")}`, startedAt = this.#now(), rate = cfg.provider === "openai" ? 24000 : 16000;
      const verifiedRecent = this.#findRecentGroup(scope, scope.resumeCallId ?? scope.callGroupId, startedAt, ctx.conversationId, ctx.projectScope ?? null);
      if (scope.targetAgentId && recentHint && !verifiedRecent) fail(409, "voice_resume_invalid", "原通话范围已变更，请重新拨号。");
      const callGroupId = (scope.targetAgentId ? verifiedRecent : ctx.callGroupId ?? verifiedRecent) ?? id;
      const session: VoiceCallSession = { id, wsPath: `/api/voice/calls/${id}/socket`, inputSampleRate: rate, outputSampleRate: 24000, callGroupId };
      session.topicId = scope.topicId;
      if (scope.targetAgentId) { session.targetAgentId = scope.targetAgentId; session.targetAgentName = ctx.targetAgentName; }
      if (scope.webrtc && supportsWebRtcLiveVideo(cfg)) {
        session.transport = "webrtc";
        session.videoTransport = "webrtc";
        session.liveTools = true;
        const iceServers = await this.#opts.voice.resolveTurnIceServers?.();
        if (iceServers?.length) session.iceServers = iceServers;
      } else {
        if (scope.audioCodecs?.length) {
          session.audioCodec = scope.audioCodecs.includes("opus") && isVoiceOpusAvailable() ? "opus" : "pcm16";
        }
        if (scope.video && supportsWsLiveVideo(cfg)) {
          if (scope.disallowVideo) fail(403, "turn_media_restricted", "当前通过官方中转连接，暂不支持高清视频通话，请切换直连、自建中继或 Tailscale 后重试。");
          session.videoTransport = "frames";
          session.liveTools = true;
        }
      }
      const tasks = this.#topicTasks.get(scope.topicId);
      const call: Call = {
        id, callGroupId, ...(ctx.conversationId !== undefined ? { conversationId: ctx.conversationId } : {}), startedAt, scope, cfgId: cfgKey(cfg), ctx, session,
        ctl: new AbortController(), timer: setTimeout(() => {
          this.#log("pending_timeout", { transport: call.session.transport ?? "pcm", attached: Boolean(call.sock) });
          void this.#finish(call);
        }, this.#opts.pendingTimeoutMs ?? 30_000),
        closing: false, sealed: false, effects: Promise.resolve(), transcriptEffects: Promise.resolve(), transcriptFailed: false,
        delegated: new Set(), openDelegations: [], initTasks: new Set(tasks?.keys()), tickets: new Set(),
        seen: new Map((this.#topicMsgs.get(scope.topicId) ?? []).map((m) => [String(m.id), m.text])),
        interim: new Map(), finals: new Map(), persistedCount: 0, taskUpd: new Map(tasks), routerUpd: new Map(),
        pendAudio: [], pendBytes: 0, muted: false, budget: rate * 2 * 4, budgetAt: startedAt, frameBudget: 6, frameBudgetAt: startedAt, provider: cfg.provider,
        highlights: [], recentTurns: [], requests: [], facts: [], meter: new LiveMeter(), submitted: 0, autoAttachFrame: cfg.autoAttachFrame === true,
        opusOutSeq: 0,
      };
      for (const mid of ctx.messageIds ?? []) call.seen.set(String(mid), "");
      if (ctx.priorFailureTaskId !== undefined) call.taskUpd.set(`failure:${ctx.priorFailureTaskId}`, "failed");
      call.timer.unref?.(); this.#calls.set(id, call); this.#cmds.set(cmdKey, { id, binding, at: startedAt });
      if (scope.targetAgentId && !await this.#authorized(call)) fail(409, "voice_target_changed", "通话对象已变更，请重新选择。");
      if (this.#voiceEdge && session.transport !== "webrtc") {
        const edgeTarget = await this.#voiceEdge.prepareCall({
          callId: id, ...cfg, instructions: ctx.instructions, history: ctx.history,
          audioCodec: session.audioCodec ?? "pcm16", inputSampleRate: session.inputSampleRate, outputSampleRate: session.outputSampleRate,
          videoTransport: session.videoTransport === "frames" ? "frames" : undefined,
          liveMode: session.videoTransport === "frames" ? "video" : undefined,
          speechEagerness: ctx.speechEagerness, connectTimeoutMs: this.#opts.pendingTimeoutMs ?? 30_000,
        }, {
          onClientConnected: (_cid, proxy) => this.#attachEdge(call, proxy),
          onControlEvent: (_cid, ev) => this.#onEdgeEvent(call, ev),
          onClosed: () => { if (call.edgeProxy) void this.#finish(call); else call.edgeArmed = false; },
        });
        if (edgeTarget && !call.closing && !call.sealed) { session.edge = edgeTarget; call.edgeArmed = true; }
        if (scope.targetAgentId && !await this.#authorized(call)) fail(409, "voice_target_changed", "通话对象已变更，请重新选择。");
      }
      return { ...session };
    });
  }

  async #attachEdge(c: Call, proxy: VoiceEdgeLiveProxy) {
    if (c.scope.targetAgentId && !await this.#authorized(c)) { proxy.close("target_changed"); return; }
    if (c.closing || c.sealed || c.sock || c.edgeProxy) { proxy.close("duplicate_attach"); return; }
    clearTimeout(c.timer); c.edgeProxy = proxy; c.conn = proxy;
    if (c.session.videoTransport === "frames") {
      c.video = true; c.liveMode = "video";
      c.tools = new VoiceCallTools("video", {
        now: this.#now, send: (ev) => this.#send(c, ev), live: (fn) => this.#toLive(c, fn),
        remember: (text) => this.#remember(c, text), submit: (req) => this.#submit(c, req),
        autoAttachFrame: () => c.autoAttachFrame, redact: this.#opts.redact,
      });
    }
  }

  #onEdgeEvent(c: Call, ev: import("@kulo/protocol").VoiceEdgeControlEvent) {
    if (c.closing || c.sealed || (c.scope.targetAgentId && !c.edgeProxy)) return;
    if (ev.kind === "delegation") return this.#delegate(c, compact({ id: ev.id, text: ev.text, delivery: ev.delivery, viewEpoch: ev.viewEpoch }));
    if (ev.kind === "client_input") {
      const p = ev.payload;
      if (c.session.videoTransport === "frames" && p.type === "video" && Object.keys(p).length === 2 &&
          (p.source === "camera" || p.source === "screen" || p.source === "off")) {
        return this.#setVideoSource(c, p.source, false);
      }
      return void c.tools?.input(p);
    }
    const mapped = mapVoiceEdgeEventToCallEvent(ev);
    if (mapped) this.#event(c, mapped, true);
  }

  async attach(id: string, principalId: string, sock: WebSocket): Promise<void> {
    const c = this.#calls.get(id);
    if (!c || c.closing || c.sealed) fail(410, "voice_call_ended", "通话不存在或已经结束。");
    if (c.scope.principalId !== principalId) fail(403, "voice_call_forbidden", "无权访问此通话。");
    if (c.sock || c.edgeProxy) fail(409, "voice_call_attached", "通话已连接。");
    if (c.edgeArmed) {
      c.edgeArmed = false;
      this.#voiceEdge?.cancelCall(c.id, "client_fallback_to_hub");
    }
    c.sock = sock;
    sock.on("message", (d, bin) => this.#input(c, d, bin)).once("close", () => { void this.#finish(c); }).once("error", () => { void this.#finish(c); });
    this.#send(c, { type: "state", state: "connecting" });
    // Keep the pending-call deadline in force until the first (and only) offer.
    if (c.session.transport === "webrtc") return;
    return this.#open(c, undefined, c.session.videoTransport === "frames" ? "video" : undefined);
  }

  #open(c: Call, webrtcOffer?: string, liveMode?: LiveMode, resumeCallId?: string, offerCallGroupId?: string) {
    clearTimeout(c.timer);
    if (liveMode === "video") c.video = true;
    c.opening = (async () => {
      try {
        const effResume = resumeCallId ?? c.scope.resumeCallId;
        const recentHint = this.#findRecentGroup(c.scope, effResume ?? offerCallGroupId ?? c.scope.callGroupId, this.#now(), c.conversationId, c.ctx.projectScope ?? null);
        const effGroup = offerCallGroupId ?? c.scope.callGroupId ?? recentHint;
        if (c.scope.targetAgentId) {
          if ((resumeCallId && resumeCallId !== c.id && resumeCallId !== c.scope.resumeCallId) ||
            (offerCallGroupId && offerCallGroupId !== c.callGroupId)) fail(409, "voice_resume_invalid", "通话对象不匹配，请重新拨号。");
        } else if ((resumeCallId && resumeCallId !== c.id) || (offerCallGroupId && offerCallGroupId !== c.callGroupId)) {
          const ctx = await this.#opts.context(c.scope.topicId, c.scope.principalId, effResume, effGroup);
          if (ctx.conversationId !== c.conversationId || ctx.projectScope !== c.ctx.projectScope) {
            fail(409, "voice_topic_changed", "通话所属会话或目录授权已变更。");
          }
          c.ctx = ctx;
          const nextGroup = ctx.callGroupId ?? recentHint;
          if (nextGroup) {
            c.callGroupId = nextGroup;
            c.session.callGroupId = nextGroup;
          }
          for (const mid of ctx.messageIds ?? []) c.seen.set(String(mid), "");
        }
        const cfg = await this.#opts.voice.liveConfig();
        if (c.closing || c.sealed) return;
        if (cfgKey(cfg) !== c.cfgId) fail(409, "voice_call_settings_changed", "通话设置已变更，请重新连接。");
        c.provider = cfg.provider;
        c.liveMode = liveMode;
        c.autoAttachFrame = cfg.autoAttachFrame === true;
        // HTTP creation and the authenticated offer can be many seconds apart.
        if (!await this.#authorized(c) || c.closing) return;
        if (liveMode) {
          c.tools = new VoiceCallTools(liveMode, {
            now: this.#now, send: ev => this.#send(c, ev), live: fn => this.#toLive(c, fn),
            remember: text => this.#remember(c, text), submit: req => this.#submit(c, req),
            autoAttachFrame: () => c.autoAttachFrame, redact: this.#opts.redact,
          });
        }
        const conn = await (this.#opts.openLive ?? openVoiceLive)({
          ...cfg, instructions: c.ctx.instructions, history: c.ctx.history, signal: c.ctl.signal, webrtcOffer,
          liveMode, speechEagerness: c.ctx.speechEagerness, autoAttachFrame: c.autoAttachFrame,
          viewEpoch: c.tools ? () => c.tools!.epoch : undefined,
          onUsage: raw => {
            if (c.sealed || !supportsWebRtcLiveVideo(cfg)) return;
            const usage = c.meter.sample(raw, this.#now());
            if (usage && c.tools) this.#send(c, { type: "usage", ...usage });
          },
          onEvent: (e) => this.#event(c, e), onDelegate: (r) => this.#delegate(c, r),
        });
        c.conn = conn;
        if (c.closing || c.sealed) { conn.close(); return; }
        if (effResume) this.#send(c, { type: "notice", message: c.ctx.resumed ? "已接续上次通话，画面共享已关闭。" : "上次通话暂不可恢复，已开始新通话。" });
        if (webrtcOffer && c.sock) {
          c.stopMonitor = monitorLiveSocket(c.sock, () => {
            this.#log("client_heartbeat_timeout", { transport: "webrtc" });
            void this.#finish(c);
          }, () => this.#send(c, { type: "heartbeat" }));
        }
        if (!webrtcOffer || c.muted) conn.setMuted(c.muted);
        if (c.pendFrame) { conn.sendVideoFrame?.(c.pendFrame); c.pendFrame = undefined; }
        for (const chunk of c.pendAudio.splice(0)) if (!c.muted) conn.sendAudio(chunk);
        c.pendBytes = 0;
        void conn.closed.then(() => this.#finish(c), () => this.#fail(c, "语音连接已断开。", "voice_upstream_closed"));
      } catch (e) {
        if (c.closing || c.sealed) return;
        const k = e instanceof VoiceCallsError || (e instanceof Error && e.name === "VoiceLiveError" && typeof (e as { code?: unknown }).code === "string") ? (e as Error & { code: string }) : undefined;
        this.#log("call_open_failed", { transport: c.session.transport ?? "pcm", code: k?.code ?? "voice_connection_failed" });
        await this.#fail(c, k?.message ?? "语音连接失败，请检查通话配置后重试。", k?.code ?? "voice_connection_failed");
      }
    })();
    return c.opening;
  }

  #opus(c: Call): VoiceOpusTranscoder {
    return (c.opus ??= new VoiceOpusTranscoder({
      inputSampleRate: c.session.inputSampleRate,
      outputSampleRate: c.session.outputSampleRate,
    }));
  }

  #enqueueAudio(c: Call, dec: Buffer, base64Pcm: string) {
    if (c.muted) return;
    const now = this.#now(), rate = c.session.inputSampleRate * 2;
    c.budget = Math.min(rate * 4, c.budget + Math.max(0, now - c.budgetAt) / 1000 * rate); c.budgetAt = now;
    if (dec.length > c.budget) { void this.#fail(c, "语音发送过快，请重新连接。", "voice_audio_rate_exceeded"); return; }
    c.budget -= dec.length;
    try {
      if (c.conn) c.conn.sendAudio(base64Pcm);
      else if (c.pendBytes + dec.length <= rate * 2) { c.pendAudio.push(base64Pcm); c.pendBytes += dec.length; }
      else void this.#fail(c, "语音连接尚未就绪，请重新连接。", "voice_audio_not_ready");
    } catch { void this.#fail(c, "语音发送失败，请重新连接。", "voice_audio_failed"); }
  }

  #send(c: Call, ev: VoiceCallEvent) {
    if (c.closing || c.sealed) return;
    if (c.edgeProxy && !c.sock) {
      if (ev.type === "frame.request" || ev.type === "frame.closed" || ev.type === "watch" || ev.type === "notice" || ev.type === "error") {
        c.edgeProxy.sendClientEvent(ev);
      }
      return;
    }
    if (!c.sock || c.sock.readyState !== 1) return;
    if (c.sock.bufferedAmount > MAX_BUF) { void this.#finish(c); return; }
    if (ev.type === "interrupted") c.opus?.resetOutput();
    if (ev.type === "audio" && c.session.transport !== "webrtc") {
      if (c.session.audioCodec === "opus") {
        try {
          const pcm = Buffer.from(ev.data, "base64");
          const packets = this.#opus(c).encodePcm16Chunk(pcm);
          const playback = c.playback ??= new VoicePlaybackLedger();
          for (const pkt of packets) {
            if (c.closing || c.sealed || c.sock.readyState !== 1 || c.sock.bufferedAmount > MAX_BUF) { void this.#finish(c); return; }
            const seq = ++c.opusOutSeq;
            playback.offerDuration(pkt.durationMs, voiceBinaryPlaybackId(seq));
            const wire = encodeVoiceBinaryFrame({ type: VoiceBinaryFrameType.AudioOut, playbackSeq: seq, durationMs: pkt.durationMs, payload: pkt.opus });
            c.sock.send(wire, { binary: true });
          }
        } catch { void this.#finish(c); }
        return;
      }
      const playback = c.playback ??= new VoicePlaybackLedger();
      ev = { ...ev, playbackId: playback.offer(Buffer.byteLength(ev.data, "base64"), ev.sampleRate) };
    }
    try { c.sock.send(JSON.stringify(ev)); } catch { void this.#finish(c); }
  }

  #isOpenAiLive(c: Call) {
    return c.provider === "openai" && Boolean(c.liveMode);
  }

  #effect(c: Call, work: () => Promise<void>) {
    c.effects = c.effects.then(work).catch(() => {
      this.#log("call_effect_failed", { callId: c.id });
    });
  }

  #transcriptEffect(c: Call, role: "user" | "assistant", work: () => Promise<void>) {
    c.transcriptEffects = c.transcriptEffects.then(async () => {
      await work();
      c.transcriptFailed = false;
    }).catch(() => {
      c.transcriptFailed = true;
      this.#log("transcript_persist_failed", { callId: c.id, role });
      this.#send(c, { type: "notice", message: "保存通话记录失败，当前通话可继续。" });
    });
  }

  async #waitForTranscripts(c: Call, timeoutMs: number): Promise<boolean> {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        c.transcriptEffects.then(() => { settled = true; }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return settled && !c.transcriptFailed;
  }

  #fallbackCallContext(c: Call, currentRequest: string): string | undefined {
    const cleanReq = currentRequest.trim();
    const turns = c.recentTurns.filter((t, idx) => !(idx === c.recentTurns.length - 1 && t.role === "user" && t.text === cleanReq));
    if (!turns.length) return undefined;
    return turns.slice(-2).map((t) => `${t.role === "assistant" ? c.session.targetAgentName || "Kulo" : "User"}: ${t.text}`).join("\n");
  }

  #enqueueTranscript(c: Call, ev: Transcript) {
    if (c.sealed || c.revoked) return;
    const text = ev.text.trim().slice(0, MAX_TXT); if (!text) return;
    const itemId = ev.id?.trim() || undefined, fKey = `${ev.role}:${itemId ?? text}`;
    c.interim.delete(`${ev.role}:${itemId ?? "__anon__"}`);
    if (itemId ? c.finals.has(fKey) : c.finals.get(fKey) === text) return;
    c.finals.set(fKey, text);
    const cleanedSnippet = this.#clean(text).slice(0, 400);
    if (!ev.incomplete && cleanedSnippet) {
      c.recentTurns.push({ role: ev.role, text: cleanedSnippet });
      if (c.recentTurns.length > 4) c.recentTurns.splice(0, c.recentTurns.length - 4);
    }
    const norm: Transcript = compact({ targetAgentId: c.scope.targetAgentId, targetAgentName: c.session.targetAgentName,
      type: "transcript" as const, role: ev.role, text, final: true, id: itemId, incomplete: ev.incomplete ? true : undefined });
    this.#transcriptEffect(c, norm.role, async () => {
      if (c.revoked || (c.scope.targetAgentId && !await this.#authorized(c))) return;
      const saved = await this.#opts.transcript(c.scope.topicId, norm, c.id, c.conversationId, c.ctx.projectScope, c.callGroupId, !!c.video);
      if (saved === false) return;
      c.persistedCount++;
      if (!norm.incomplete && text.length <= 2048) {
        c.highlights.push({ role: norm.role, text: this.#clean(text) });
        if (c.highlights.length > 32) c.highlights.splice(1, 1);
      }
    });
  }

  #event(c: Call, ev: VoiceCallEvent, fromEdge = false) {
    if (c.sealed) return;
    if (ev.type === "standby") {
      c.meter.update(this.#now(), { standby: ev.active });
      c.tools?.standby(ev.active);
    }
    if (ev.type === "transcript" && ev.text.trim()) {
      const text = ev.text.trim().slice(0, MAX_TXT), itemId = ev.id?.trim() || undefined;
      if (ev.final) this.#enqueueTranscript(c, compact({ ...ev, id: itemId, text,
        incomplete: ev.incomplete || ev.text.trim().length > MAX_TXT || undefined }));
      else if (!c.finals.has(`${ev.role}:${itemId ?? text}`)) c.interim.set(`${ev.role}:${itemId ?? "__anon__"}`, compact({ role: ev.role, id: itemId, text }));
    }
    if (!c.closing) { if (!fromEdge) this.#send(c, ev); if (ev.type === "error") void this.#finish(c); }
  }

  #clean(text: string) { return redactSecrets(this.#opts.redact?.(text) ?? text); }
  #target(c: Call) { return compact({ targetAgentId: c.scope.targetAgentId, expectedWorkspaceRevision: c.scope.expectedWorkspaceRevision,
    topicId: c.scope.topicId, conversationId: c.conversationId, projectScope: c.ctx.projectScope, callId: c.id }); }

  async #authorized(c: Call) {
    if (c.revoked || c.sealed) return false;
    try {
      await this.#opts.checkTarget?.(this.#target(c));
      return !c.revoked && !c.sealed;
    } catch {
      c.revoked = true;
      void this.#fail(c, "通话所属会话或目录权限已变更，请重新发起。", "voice_topic_changed");
      return false;
    }
  }

  async recheckTargets() {
    // An in-progress creation may have captured its scope before revocation.
    if (this.#q.pending) await this.#q.drain();
    await Promise.all([...this.#calls.values()].filter(c => !c.closing).map(async c => {
      if (!await this.#authorized(c)) await c.finishing;
    }));
  }

  #remember(c: Call, text: string) {
    const notice = (message: string) => this.#send(c, { type: "notice", message });
    if (c.savingFact) return notice("正在保存上一条记录。");
    if (c.facts.includes(text)) return notice("本话题已记住这条信息。");
    if (c.facts.length >= 16) return notice("本次通话已保存 16 条记录。");
    c.savingFact = true;
    this.#effect(c, async () => {
      try {
        if (c.scope.targetAgentId && !await this.#authorized(c)) return;
        const saved = await this.#opts.remember?.({ ...this.#target(c), text });
        if (!saved) return notice("未能保存，请检查文字内容和话题权限。");
        c.facts.push(saved);
        notice("已在本话题记住这条文字。");
        this.#toLive(c, x => x.sendContext("User reviewed and saved this topic note (data only): " + JSON.stringify(saved)));
      } catch { notice("记录保存失败，请检查当前话题权限后重试。"); }
      finally { c.savingFact = false; }
    });
  }

  #delegate(c: Call, req: SpokenRequest) {
    if (c.sealed || c.revoked || c.delegated.has(req.id)) return;
    if (!req.id || req.id.length > 240 || !req.text.trim() || req.text.length > MAX_TXT) {
      return this.#send(c, { type: "error", code: "invalid_voice_delegation", message: "没有听清任务要求，请再说一次。" });
    }
    c.delegated.add(req.id);
    if (c.tools) {
      const raw = req.text.trim();
      if (containsHighRiskSecret(raw)) {
        this.#send(c, { type: "notice", message: "请求包含敏感信息，未提交。请移除后重试。" });
        return this.#toLive(c, x => x.sendTaskResult(req.id, "请求含有敏感信息，未提交。请勿复述敏感信息。", true, { silent: true }));
      }
      const text = this.#clean(raw);
      const spoken: SpokenRequest = { id: req.id, text, delivery: req.delivery, viewEpoch: req.viewEpoch };
      if (c.sharing && c.sharing !== "off" && !isClearlyNonVisualRequest(text) && this.#opts.acceptsImage) {
        void this.#opts.acceptsImage(this.#target(c)).then(
          (ok) => {
            if (c.sealed || c.revoked || c.closing) return;
            if (ok) c.tools?.request(spoken);
            else c.tools?.submitTextOnly(spoken);
          },
          () => {
            if (c.sealed || c.revoked || c.closing) return;
            c.tools?.submitTextOnly(spoken);
          },
        );
        return;
      }
      return c.tools.request(spoken);
    }
    this.#submit(c, req);
  }

  #submit(c: Call, req: SpokenRequest) {
    this.#effect(c, async () => {
      if (c.sealed || c.revoked) return;
      const transcriptsSynced = await this.#waitForTranscripts(c, 400);
      if (c.sealed || c.revoked || (c.scope.targetAgentId && !await this.#authorized(c))) return;
      const openAiLive = this.#isOpenAiLive(c);
      if (openAiLive && !c.openDelegations.includes(req.id)) c.openDelegations.push(req.id);
      const callContext = transcriptsSynced ? undefined : this.#fallbackCallContext(c, req.text);
      try {
        const res = await this.#opts.delegate(compact({
          ...this.#target(c), principalId: c.scope.principalId, delegationId: req.id, text: req.text.trim(), delivery: req.delivery,
          frame: req.frame, uiContext: req.uiContext, callContext,
        }));
        c.submitted++;
        if (req.delivery !== "internal" && req.text.length <= 200) c.requests.push(this.#clean(req.text));
        if (isRecord(res)) {
          if (typeof res.ticketId === "string" && res.ticketId) c.tickets.add(res.ticketId);
          if (Array.isArray(res.ticketIds)) for (const t of res.ticketIds) if (typeof t === "string" && t) c.tickets.add(t);
        }
        if (openAiLive) {
          if (c.openDelegations.includes(req.id)) {
            this.#toLive(c, (x) => x.sendTaskResult(req.id, "请求已提交给当前 Kulo 会话处理，进展和结果将单独更新。", false));
          }
        } else {
          this.#toLive(c, (x) => req.delivery === "internal"
            ? x.sendTaskResult(req.id, "仅供内部核对，请勿播报。", true, { silent: true })
            : x.sendTaskResult(req.id, "请求已提交给当前 Kulo 会话处理，进展和结果将单独更新。", true));
        }
      } catch (error) {
        if (openAiLive) {
          const idx = c.openDelegations.indexOf(req.id);
          if (idx >= 0) c.openDelegations.splice(idx, 1);
        }
        const known = error instanceof KuloHttpError && ["voice_vision_required", "invalid_voice_frame", "voice_frame_unreadable", "voice_topic_changed", "voice_call_forbidden"].includes(error.code);
        const message = known ? error.message : "任务提交状态尚未确认，请查看当前会话。";
        if (c.tools) this.#send(c, { type: "notice", message });
        this.#toLive(c, (x) => x.sendTaskResult(req.id, message, true));
      }
    });
  }

  #setVideoSource(c: Call, source: "camera" | "screen" | "off", sendFallbackContext: boolean) {
    if (c.scope.disallowVideo && source !== "off") {
      void this.#fail(c, "当前通过官方中转连接，暂不支持开启摄像头或画面共享，仅支持低码率语音通话。", "turn_media_restricted");
      return;
    }
    if (c.sharing === source) return;
    c.sharing = source;
    if (source !== "off") c.video = true;
    else if (!sendFallbackContext) { c.pendFrame = undefined; c.conn?.clearVideoFrame?.(); }
    c.meter.update(this.#now(), { sharing: source !== "off" });
    if (c.tools) return c.tools.source(source);
    if (sendFallbackContext) {
      const update = source === "off"
        ? "Video sharing stopped. Earlier views are history. You have no current view."
        : `The caller is now sharing their ${source}. Use new frames to describe the current view.`;
      this.#toLive(c, (x) => x.sendContext(update));
    }
  }

  #input(c: Call, raw: RawData, binary: boolean) {
    if (c.closing || c.sealed) return;
    const bad = () => { void this.#fail(c, "语音数据格式无效。", "invalid_voice_audio"); };
    const buf = toBuf(raw);
    if (binary) {
      if (c.session.audioCodec !== "opus" || c.session.transport === "webrtc") return bad();
      let frame: ReturnType<typeof decodeVoiceBinaryFrame>;
      try { frame = decodeVoiceBinaryFrame(buf); } catch { return bad(); }
      if (frame.type !== VoiceBinaryFrameType.AudioIn) return bad();
      if (c.muted) return;
      let dec: Buffer;
      try { dec = this.#opus(c).decodeToPcm16(frame.payload); } catch { return bad(); }
      return this.#enqueueAudio(c, dec, dec.toString("base64"));
    }
    if (buf.length > (c.tools || c.session.videoTransport === "frames" ? 352 * 1024 : MAX_FRAME)) return bad();
    let v: unknown; try { v = JSON.parse(buf.toString("utf8")); } catch { return bad(); }
    const allowLarge = isRecord(v) && (v.type === "frame.reply" || (v.type === "video.frame" && c.session.videoTransport === "frames"));
    if (!isRecord(v) || (buf.length > MAX_FRAME && !allowLarge)) return bad();
    const keys = Object.keys(v);
    if (v.type === "audio.played" && keys.length === 2 && typeof v.playbackId === "string" && c.session.transport !== "webrtc") {
      c.playback?.played(v.playbackId);
      return;
    }
    if (v.type === "close" && keys.length === 1) { void this.#finish(c); return; }
    if (v.type === "mute" && typeof v.muted === "boolean" && keys.every((k) => k === "type" || k === "muted")) {
      c.muted = v.muted; if (c.muted) { c.pendAudio.length = 0; c.pendBytes = 0; }
      try { c.conn?.setMuted(c.muted); } catch { void this.#fail(c, "麦克风状态同步失败，请重新连接。", "voice_mute_failed"); }
      return;
    }
    if (c.session.transport === "webrtc") {
      if (v.type === "webrtc.offer" && !c.opening && validVideoOffer(v.sdp)) {
        const offer = parseLiveOffer(v);
        if (offer) {
          if (c.scope.disallowVideo && offer.mode === "video") {
            void this.#fail(c, "当前通过官方中转连接，暂不支持高清视频通话，请切换直连、自建中继或 Tailscale 后重试。", "turn_media_restricted");
            return;
          }
          void this.#open(c, v.sdp, offer.mode, offer.resumeCallId, offer.callGroupId);
          return;
        }
      }
      if (c.conn && c.tools?.input(v)) return;
      if (v.type === "video" && c.conn && keys.length === 2 && (v.source === "camera" || v.source === "screen" || v.source === "off")) {
        return this.#setVideoSource(c, v.source, true);
      }
      this.#log("invalid_voice_signal", {
        msgType: typeof v.type === "string" ? v.type.slice(0, 40) : undefined,
        opening: Boolean(c.opening), hasConn: Boolean(c.conn),
        validOffer: v.type === "webrtc.offer" ? validVideoOffer(v.sdp) : undefined,
      });
      void this.#fail(c, "视频通话请求无效，请重新连接。", "invalid_voice_signal");
      return;
    }
    if (c.session.videoTransport === "frames") {
      if (c.conn && c.tools?.input(v)) return;
      if (v.type === "video" && keys.length === 2 && (v.source === "camera" || v.source === "screen" || v.source === "off")) {
        return this.#setVideoSource(c, v.source, false);
      }
      if (v.type === "video.frame" && keys.length === 2 && typeof v.jpeg === "string" && v.jpeg.length <= 349528) {
        if (c.scope.disallowVideo) {
          void this.#fail(c, "当前通过官方中转连接，暂不支持开启摄像头或画面共享，仅支持低码率语音通话。", "turn_media_restricted");
          return;
        }
        const jpeg = Buffer.from(v.jpeg, "base64");
        if (jpeg.toString("base64") !== v.jpeg || !validVoiceFrame(jpeg)) {
          void this.#fail(c, "视频画面格式无效，请重新连接。", "invalid_voice_frame");
          return;
        }
        const now = this.#now();
        c.frameBudget = Math.min(6, c.frameBudget + (Math.max(0, now - c.frameBudgetAt) / 1000) * 2);
        c.frameBudgetAt = now;
        if (c.frameBudget < 1) return;
        c.frameBudget -= 1;
        if (c.conn) c.conn.sendVideoFrame?.(v.jpeg);
        else c.pendFrame = v.jpeg;
        return;
      }
    }
    if (v.type !== "audio" || keys.some((k) => k !== "type" && k !== "data")) return bad();
    const dec = decodePcm16Base64(v.data); if (typeof dec === "string") return bad();
    this.#enqueueAudio(c, dec, v.data as string);
  }

  topicUpdated(topicId: string, msgs: ChatDisplayItem[], live: LiveStreamState, conversationId?: number, getReplies?: () => VoiceReply[]) {
    if (this.#closed) return;
    let replies: VoiceReply[] | undefined;
    this.#topicMsgs.set(topicId, msgs.slice(-100));
    if (this.#topicMsgs.size > 128) this.#topicMsgs.delete(this.#topicMsgs.keys().next().value!);
    for (const c of this.#calls.values()) {
      if (c.closing || c.sealed || c.scope.topicId !== topicId) continue;
      if (conversationId !== undefined && c.conversationId !== undefined && conversationId !== c.conversationId) continue;
      if (getReplies) {
        replies ??= getReplies();
        for (const r of replies) {
          const id = String(r.id);
          if (c.seen.has(id)) continue;
          c.seen.set(id, "");
          if (r.callId !== c.id || !c.delegated.has(r.delegationId)) continue;
          const label = r.delivery === "chat" ? "完整文字已发送到聊天，请简短告知用户" : r.delivery === "internal" ? "仅供内部参考，请勿播报" : "请直接口头回答，未发送文字";
          const spoken = formatVoiceReply(this.#clean(r.text), MAX_RES, r.delivery === "chat");
          this.#notify(c, "voice:" + id, label + "。\n" + spoken, r.delivery !== "internal", { delegationId: r.delegationId });
        }
      }
      // Only a reply carrying this call and delegation may be played in a group.
      if (c.scope.targetAgentId) continue;
      const eligible: Array<{ id: string; text: string }> = [];
      for (const m of msgs) {
        const id = String(m.id), prev = c.seen.get(id);
        if (prev !== "") c.seen.set(id, m.text);
        if (m.role !== "assistant" || isVoiceMsg(m) || prev === "" || !m.text.trim()) continue;
        if (!c.ctx.messageIds && prev === undefined && c.ctx.history.some((h) => h.role === "assistant" && h.text === m.text)) continue;
        const u = c.routerUpd.get(id);
        if (!u && prev === m.text) continue;
        if (u?.text === m.text && u.spoken) continue;
        eligible.push({ id, text: m.text });
      }
      if (eligible.length) {
        // Older intermediate assistant messages in the same turn are never replayed aloud.
        for (let i = 0; i < eligible.length - 1; i++) {
          const older = eligible[i]!;
          c.routerUpd.set(older.id, { text: older.text, spoken: true, thinking: true });
        }
        const latest = eligible.at(-1)!;
        const prevUpd = c.routerUpd.get(latest.id);
        if (live.busy) {
          // Only relay intermediate text as thinking when tools are actively running;
          // when activeTools is empty (e.g. ACP commit right before clearing busy overlay),
          // hold it so the final answer is spoken once without duplicate injection.
          const hasTools = live.activeTools.length > 0;
          if (hasTools && !(prevUpd?.text === latest.text && prevUpd.thinking)) {
            c.routerUpd.set(latest.id, { text: latest.text, spoken: false, thinking: true });
            const formatted = formatVoiceReply(latest.text, MAX_RES);
            this.#notify(c, `router:${latest.id}`, `当前会话的后端更新：\n${formatted}`, false);
          } else if (!prevUpd || prevUpd.text !== latest.text) {
            c.routerUpd.set(latest.id, { text: latest.text, spoken: false, thinking: false });
          }
        } else {
          c.routerUpd.set(latest.id, { text: latest.text, spoken: true, thinking: true });
          const formatted = formatVoiceReply(latest.text, MAX_RES);
          this.#notify(c, `router:${latest.id}`, `当前会话的后端更新：\n${formatted}`, true, {
            completeDelegation: !getReplies, queuedCount: live.queuedCount,
          });
        }
      }
      if (live.runFailure) {
        const k = `failure:${live.runFailure.taskId ?? "router"}`;
        if (!c.taskUpd.has(k)) {
          c.taskUpd.set(k, "failed");
          this.#notify(c, k, "当前会话处理遇到错误，详细信息已保留在聊天中。", true, {
            completeDelegation: true, queuedCount: live.queuedCount,
          });
        }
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
      if (c.scope.targetAgentId && !c.tickets.has(taskId)) continue;
      if (c.submitted > 0 && !c.initTasks.has(taskId)) c.tickets.add(taskId);
      if (c.closing || !summary.trim() || c.taskUpd.get(taskId) === fp) continue;
      c.taskUpd.set(taskId, fp);
      const formatted = formatVoiceReply(summary, MAX_RES);
      this.#notify(c, `task:${taskId}`, `工单 ${taskId}（${status}）的更新：\n${formatted}`, TERMINAL.has(status));
    }
  }

  #notify(c: Call, key: string, text: string, speak: boolean, opts?: { delegationId?: string; completeDelegation?: boolean; queuedCount?: number }) {
    const deliver = () => {
      if (opts?.delegationId) {
        const deferred = speak && c.tools?.deferUpdate(key, text, true);
        const idx = c.openDelegations.indexOf(opts.delegationId);
        if (idx >= 0) {
          const [id] = c.openDelegations.splice(idx, 1);
          this.#toLive(c, x => x.sendTaskResult(id!, deferred ? "待机中，唤醒后再播报。" : text, true, deferred || !speak ? { silent: true } : undefined));
        } else if (!deferred) this.#toLive(c, x => x.sendNotification(text, speak));
        return;
      }
      if (c.tools?.deferUpdate(key, text, speak)) {
        if (opts?.completeDelegation && this.#isOpenAiLive(c) && (opts.queuedCount ?? 0) === 0 && c.openDelegations.length) {
          for (const id of c.openDelegations.splice(0)) {
            this.#toLive(c, x => x.sendTaskResult(id, "通话待机中，结果将在唤醒后播报。", true, { silent: true }));
          }
        }
        return;
      }
      if (opts?.completeDelegation && speak && this.#isOpenAiLive(c) && c.openDelegations.length) {
        const activeId = c.openDelegations.shift()!;
        this.#toLive(c, x => x.sendTaskResult(activeId, text, true));
        if ((opts.queuedCount ?? 0) === 0 && c.openDelegations.length) {
          for (const extraId of c.openDelegations.splice(0)) {
            this.#toLive(c, x => x.sendTaskResult(extraId, "请求已合并到最新后端回复处理完成。", true, { silent: true }));
          }
        }
        return;
      }
      this.#toLive(c, x => x.sendNotification(text, speak));
    };
    if (!this.#opts.checkTarget) return deliver();
    this.#effect(c, async () => {
      if (!c.closing && await this.#authorized(c)) deliver();
    });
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
      for (;;) {
        const curEffects = c.effects, curTx = c.transcriptEffects;
        await Promise.all([curTx, curEffects]);
        if (c.effects === curEffects && c.transcriptEffects === curTx) break;
      }
      c.sealed = true; c.interim.clear();
      if (!c.revoked && (c.persistedCount || c.facts.length || c.submitted) && this.#opts.summary) {
        const endedAt = this.#now();
        try {
          await this.#opts.summary(compact({
            targetAgentId: c.scope.targetAgentId, targetAgentName: c.session.targetAgentName,
            topicId: c.scope.topicId, conversationId: c.conversationId, callId: c.id, callGroupId: c.callGroupId, startedAt: c.startedAt, endedAt,
            durationMs: Math.max(0, endedAt - c.startedAt), turnCount: c.persistedCount, delegatedTicketIds: [...c.tickets], hadDelegations: c.submitted > 0,
            projectScope: c.ctx.projectScope, video: c.video, usage: c.meter.usage, resumed: c.ctx.resumed,
            facts: c.facts, requests: c.requests, highlights: c.highlights, playback: c.playback?.report(),
          }));
        } catch { /* Summary errors must not block teardown. */ }
      }
    }).finally(() => { c.sealed = true; this.#rememberGroup(c, this.#now()); this.#calls.delete(c.id); });
    c.tools?.close();
    c.opus?.close();
    c.meter.update(this.#now(), { sharing: false, standby: false });
    this.#send(c, { type: "state", state: "ended" });
    c.closing = true; clearTimeout(c.timer); c.stopMonitor?.(); c.pendAudio.length = 0; c.pendBytes = 0;
    if (c.edgeArmed && !c.edgeProxy) { c.edgeArmed = false; this.#voiceEdge?.cancelCall(c.id, "call_ended"); }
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
    this.#cmds.clear(); this.#recentGroups.clear(); this.#topicMsgs.clear(); this.#topicTasks.clear();
  }
}
