import { randomUUID } from "node:crypto";
import WebSocket, { type ClientOptions, type RawData } from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  isGoogleLiveDuplexModel, redactSecrets, redactSensitiveText,
  type VoiceCallEvent, type VoiceCallState,
} from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { VOICE_DELIVERIES, isVoiceDelivery, type VoiceDelivery } from "./voice-delivery.js";
import { VoiceLiveError, safeFail } from "./voice-live-errors.js";
import type { LiveMode } from "./voice-live-session.js";
import { decodePcm16Base64 } from "./voice-tts.js";

const DEFAULT_ORIGIN = "https://generativelanguage.googleapis.com";
const INPUT_RATE = 16_000;
const OUTPUT_RATE = 24_000;
const MAX_AUDIO_IN = 128 * 1024;
const MAX_BUF = 2 * 1024 * 1024;
const MAX_CTX = 32 * 1024;
const KEEPALIVE_INTERVAL_MS = 200;
const KEEPALIVE_SILENCE_B64 = Buffer.alloc((INPUT_RATE * 2 * KEEPALIVE_INTERVAL_MS) / 1000).toString("base64");
const VIDEO_MIN_INTERVAL_MS = 950;
const DELEGATE = "delegate_to_kulo";

const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown) => (isStr(v) && v.trim() ? v.trim() : undefined);
const liveErr = (c: string, m: string, s?: number) => new VoiceLiveError(c, m, s);
function fail(c: string, m: string): never { throw liveErr(c, m); }

function audioBytes(v: unknown): Buffer {
  const d = decodePcm16Base64(v, MAX_AUDIO_IN);
  return typeof d === "string"
    ? fail("voice_live_invalid_audio", d === "format" ? "实时音频格式无效。" : "实时音频需要完整的 PCM16 采样。")
    : d;
}

function ctxText(v: unknown): string {
  return typeof v === "string" && v.trim() && Buffer.byteLength(v) <= MAX_CTX
    ? v
    : fail("voice_live_invalid_context", "通话上下文为空或过长，请返回简短的任务结果。");
}

export function buildGoogleLiveInteractionsEndpoint(cfg: { baseUrl?: string }): string {
  const base = cfg.baseUrl ? new URL(cfg.baseUrl) : new URL(DEFAULT_ORIGIN);
  const wsProto = base.protocol === "http:" ? "ws:" : "wss:";
  const cleanPath = base.pathname.replace(/\/+$/, "");
  const wsPath = /\/interactions\/live$/i.test(cleanPath)
    ? cleanPath
    : /\/v\d+(?:beta\d*)?$/i.test(cleanPath)
      ? `${cleanPath}/interactions/live`
      : `${cleanPath}/v1beta/interactions/live`;
  return `${wsProto}//${base.host}${wsPath}`;
}

export interface GoogleLiveInteractionsParams {
  cfg: { baseUrl?: string; modelId: string; voice: string; apiKey: string };
  liveMode?: LiveMode;
  instructions: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  viewEpoch?: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
  closeTimeoutMs?: number;
  onEvent: (event: VoiceCallEvent) => void;
  onDelegate: (request: { id: string; text: string; delivery?: VoiceDelivery; viewEpoch?: number }) => void | Promise<void>;
}

export interface GoogleLiveInteractionsConnection {
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly closed: Promise<void>;
  sendAudio(data: string): void;
  sendVideoFrame(jpegBase64: string): void;
  clearVideoFrame(): void;
  setMuted(muted: boolean): void;
  sendTaskResult(id: string, text: string, final?: boolean, options?: { silent?: boolean }): void;
  sendContext(text: string): void;
  sendNotification(text: string, speak?: boolean): void;
  close(): void;
}

class GoogleLiveInteractionsConn implements GoogleLiveInteractionsConnection {
  readonly inputSampleRate = INPUT_RATE;
  readonly outputSampleRate = OUTPUT_RATE;
  readonly closed: Promise<void>;

  readonly #p: GoogleLiveInteractionsParams;
  readonly #duplex: boolean;
  readonly #tasks = new Map<string, { callId: string; responded: boolean; completed: boolean }>();
  readonly #transcripts = new Map<string, { id: string; role: "user" | "assistant"; text: string }>();
  readonly #pendCmds: Record<string, unknown>[] = [];
  #resolveClosed!: () => void;
  #sock?: WebSocket;
  #state?: VoiceCallState;
  #interactionId?: string;
  #ready = false;
  #closing = false;
  #finishing = false;
  #ended = false;
  #muted = false;
  #reconnecting = false;
  #speakUntil = 0;
  #lastAudioAt = 0;
  #lastVideoAt = 0;
  #keepaliveT?: ReturnType<typeof setInterval>;
  #speechT?: ReturnType<typeof setTimeout>;
  #connT?: ReturnType<typeof setTimeout>;
  #closeT?: ReturnType<typeof setTimeout>;
  #connRej?: (e: VoiceLiveError) => void;
  #abort?: () => void;

  constructor(params: GoogleLiveInteractionsParams) {
    this.#p = params;
    this.#duplex = isGoogleLiveDuplexModel(params.cfg.modelId);
    this.closed = new Promise((r) => { this.#resolveClosed = r; });
  }

  #ev = (e: VoiceCallEvent) => this.#p.onEvent(e);
  #setSt(s: VoiceCallState) { if (this.#state !== s) { this.#state = s; this.#ev({ type: "state", state: s }); } }
  #log(phase: string, details: Record<string, unknown>, raw = "") {
    const reason = raw
      ? redactSecrets(redactSensitiveText(raw, [this.#p.cfg.apiKey])).replace(/\s+/g, " ").trim().slice(0, 240)
      : "";
    console.warn("[KuloVoiceLive]", JSON.stringify(compact({
      provider: "gemini", transport: "live-interactions", modelId: this.#p.cfg.modelId, phase, ...details, reason: reason || undefined,
    })));
  }

  async open(): Promise<GoogleLiveInteractionsConnection> {
    const sig = this.#p.signal;
    if (sig?.aborted) fail("voice_live_cancelled", "通话连接已取消。");
    this.#abort = () => {
      if (!this.#ready) this.#fail(liveErr("voice_live_cancelled", "通话连接已取消。"));
      else if (this.#closing) { this.#sock?.terminate(); this.#finish(true); }
      else this.close();
    };
    sig?.addEventListener("abort", this.#abort, { once: true });
    this.#setSt("connecting");
    try {
      await this.#connect(false);
      return this;
    } catch (e) {
      if (e instanceof VoiceLiveError) this.#fail(e);
      else this.#finish(true);
      throw e;
    }
  }

  #systemInstruction(): string {
    const base = this.#p.instructions;
    if (!this.#p.history.length) return base;
    const lines = this.#p.history.map((h) => `${h.role === "user" ? "User" : "Assistant"}: ${h.text}`).join("\n");
    return `${base}\n\nPrior conversation context (reference only):\n${lines}`;
  }

  #createPayload(): Record<string, unknown> {
    const { modelId, voice } = this.#p.cfg;
    return {
      event_type: "interaction.create",
      model: modelId,
      store: false,
      system_instruction: this.#systemInstruction(),
      tools: [{
        type: "function",
        name: DELEGATE,
        description: "Ask Kulo to search, use tools or another configured model, produce reports/files, or update an existing task. State the full current request and corrections.",
        parameters: {
          type: "object",
          properties: {
            request: { type: "string", description: "The complete task or correction for Kulo." },
            delivery: {
              type: "string",
              enum: [...VOICE_DELIVERIES],
              description: "voice for spoken answers, chat to send a complete written result, internal for a private check.",
            },
          },
          required: ["request", "delivery"],
        },
      }],
      generation_config: {
        thinking_level: this.#duplex ? "medium" : "low",
        speech_config: [{ voice }],
        audio_config: {
          input_stream: `audio/pcm;rate=${INPUT_RATE}`,
          vad_mode: "auto",
        },
      },
    };
  }

  #connect(resume: boolean) {
    this.#ready = false;
    const endpoint = buildGoogleLiveInteractionsEndpoint(this.#p.cfg);
    const timeoutMs = this.#p.timeoutMs ?? 15_000;
    const custom = Boolean(this.#p.cfg.baseUrl && new URL(this.#p.cfg.baseUrl).origin !== DEFAULT_ORIGIN);
    return new Promise<void>((resolve, reject) => {
      if (this.#ended || this.#closing) return reject(liveErr("voice_live_cancelled", "通话连接已取消。"));
      this.#connRej = reject;
      let sock: WebSocket;
      try {
        const tgt = new URL(endpoint);
        tgt.protocol = tgt.protocol === "ws:" ? "http:" : "https:";
        tgt.search = "";
        const proxy = resolveHttpProxyUrlForTarget(tgt);
        const headers: Record<string, string> = custom
          ? { "x-goog-api-key": this.#p.cfg.apiKey, Authorization: `Bearer ${this.#p.cfg.apiKey}` }
          : { "x-goog-api-key": this.#p.cfg.apiKey };
        const opts: ClientOptions = {
          headers,
          maxPayload: 8 * 1024 * 1024,
          handshakeTimeout: timeoutMs,
          ...(proxy ? { agent: new HttpsProxyAgent(proxy) } : {}),
        };
        sock = new WebSocket(endpoint, opts);
        this.#sock = sock;
      } catch (e) {
        this.#log("ws_init", { resume }, e instanceof Error ? e.message : String(e));
        this.#fail(liveErr("voice_live_connection_failed", "无法建立实时语音连接，请检查网络与代理配置。"));
        return;
      }

      this.#connT = setTimeout(() => {
        this.#log("connect_timeout", { resume, timeoutMs });
        this.#fail(liveErr("voice_live_timeout", "实时语音连接超时，请重试。"));
      }, timeoutMs);
      this.#connT.unref?.();

      const markReady = () => {
        clearTimeout(this.#connT);
        this.#connRej = undefined;
        this.#ready = true;
        this.#reconnecting = false;
        this.#lastAudioAt = Date.now();
        for (const cmd of this.#pendCmds.splice(0)) this.#send(cmd);
        if (this.#duplex) this.#startKeepalive();
        this.#setSt("listening");
        resolve();
      };

      sock.on("open", () => {
        if (sock !== this.#sock || this.#closing || this.#ended) return;
        if (resume && this.#interactionId) {
          this.#send({ event_type: "interaction.connect", id: this.#interactionId });
        } else {
          this.#send(this.#createPayload());
        }
      });

      sock.on("message", (data: RawData) => {
        if (sock !== this.#sock || this.#ended) return;
        let msg: unknown;
        try { msg = JSON.parse(data.toString()); }
        catch { return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的会话数据。")); }
        if (!isRecord(msg)) return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的会话数据。"));
        const type = optStr(msg.event_type);
        if (!type) return;

        if (!this.#ready && (type === "interaction.created" || type === "interaction.connected")) {
          const id = optStr(msg.interaction_id) ?? optStr(msg.id);
          if (id) this.#interactionId = id;
          if (!this.#closing) markReady();
          return;
        }
        if (type === "error") {
          const errObj = isRecord(msg.error) ? msg.error : msg;
          const code = typeof errObj.code === "number" ? errObj.code : undefined;
          const reason = optStr(errObj.message) ?? "";
          this.#log("google_interactions_error", compact({ ready: this.#ready, code }), reason);
          const err = safeFail("gemini", code, reason);
          if (!this.#ready) return this.#fail(err);
          if (!this.#closing) {
            this.#interrupt();
            this.#ev({ type: "error", code: err.code, message: err.message });
          }
          return;
        }
        if (!this.#ready) {
          if (type === "interaction.completed" || type === "interaction.cancelled") {
            this.#fail(liveErr("voice_live_startup_closed", "语音服务在会话建立前关闭了连接。"));
          }
          return;
        }
        this.#onEvent(type, msg);
      });

      sock.on("unexpected-response", (_req, res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on("data", (c: Buffer) => { if ((n += c.length) <= 16 * 1024) chunks.push(c); })
          .on("end", () => {
            if (sock !== this.#sock) return;
            let reason = "";
            if (n <= 16 * 1024) {
              try {
                const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                if (isRecord(body) && isRecord(body.error)) reason = optStr(body.error.message) ?? "";
              } catch { /* ignore */ }
            }
            this.#log("http_upgrade", { status: res.statusCode }, reason);
            this.#fail(safeFail("gemini", res.statusCode, reason));
          })
          .on("error", () => {
            if (sock !== this.#sock) return;
            this.#log("http_upgrade_stream", { status: res.statusCode });
            this.#fail(safeFail("gemini", res.statusCode));
          });
        res.resume();
      });

      sock.on("error", (err) => {
        if (sock !== this.#sock || this.#closing || this.#reconnecting) return;
        this.#log("socket_error", { ready: this.#ready }, err instanceof Error ? err.message : "");
        this.#fail(liveErr("voice_live_network_error", "实时语音网络连接中断，请重试。"));
      });

      sock.on("close", (code, reason) => {
        if (sock !== this.#sock || this.#ended) return;
        if (this.#reconnecting) return;
        if (this.#closing) return this.#finish(false);
        const text = reason.toString();
        this.#log("socket_close", { code, ready: this.#ready }, text);
        this.#fail(code === 1008 || code === 1007 ? safeFail("gemini", undefined, text) : liveErr("voice_live_disconnected", "实时语音连接已断开，可重新连接。"));
      });
    });
  }

  #startKeepalive() {
    this.#stopKeepalive();
    this.#keepaliveT = setInterval(() => {
      if (!this.#ready || this.#closing || this.#ended || this.#reconnecting) return;
      if (!this.#sock || this.#sock.readyState !== WebSocket.OPEN) return;
      if (this.#sock.bufferedAmount > MAX_BUF / 2) return;
      if (this.#muted || Date.now() - this.#lastAudioAt >= KEEPALIVE_INTERVAL_MS - 20) {
        this.#send({ event_type: "input.audio.append", data: KEEPALIVE_SILENCE_B64 });
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.#keepaliveT.unref?.();
  }

  #stopKeepalive() {
    clearInterval(this.#keepaliveT);
    this.#keepaliveT = undefined;
  }

  #send(msg: Record<string, unknown>) {
    if (!this.#sock || this.#sock.readyState !== WebSocket.OPEN) fail("voice_live_not_connected", "实时语音尚未连接。");
    if (this.#sock.bufferedAmount > MAX_BUF) return this.#fail(liveErr("voice_live_backpressure", "实时语音网络速度不足，请重新连接。"));
    this.#sock.send(JSON.stringify(msg), (e) => {
      if (e && !this.#closing && !this.#reconnecting) this.#fail(liveErr("voice_live_network_error", "实时语音数据发送失败，请重新连接。"));
    });
  }

  #sendApp(msg: Record<string, unknown>) {
    if (this.#closing || this.#ended) return;
    if (this.#ready) return this.#send(msg);
    if (this.#pendCmds.length >= 64 || Buffer.byteLength(JSON.stringify([...this.#pendCmds, msg])) > 64 * 1024) {
      return this.#fail(liveErr("voice_live_backpressure", "通话待发送结果过多，请重新连接。"));
    }
    this.#pendCmds.push(msg);
  }

  sendAudio(data: string) {
    audioBytes(data);
    if (this.#closing || this.#ended || !this.#ready || this.#muted) return;
    this.#lastAudioAt = Date.now();
    this.#send({ event_type: "input.audio.append", data });
  }

  sendVideoFrame(jpegBase64: string) {
    if (this.#closing || this.#ended || !this.#ready || this.#reconnecting) return;
    if (!this.#sock || this.#sock.readyState !== WebSocket.OPEN || this.#sock.bufferedAmount > MAX_BUF / 2) return;
    const now = Date.now();
    if (now - this.#lastVideoAt < VIDEO_MIN_INTERVAL_MS) return;
    this.#lastVideoAt = now;
    this.#send({ event_type: "input.video.append", mime_type: "image/jpeg", data: jpegBase64 });
  }

  clearVideoFrame() {
    this.#lastVideoAt = 0;
  }

  setMuted(muted: boolean) {
    this.#muted = muted;
    if (!this.#ready || this.#closing || this.#ended) return;
    // Never send input.audio.stop on duplex-1 (keepalive continues with zero-PCM).
    if (!this.#duplex && muted) this.#send({ event_type: "input.audio.stop" });
  }

  #speaking(until: number) {
    this.#setSt("speaking");
    this.#speakUntil = until;
    clearTimeout(this.#speechT);
    this.#speechT = setTimeout(() => {
      if (!this.#closing && !this.#ended && this.#state === "speaking") this.#setSt("listening");
    }, Math.max(20, this.#speakUntil - Date.now()));
    this.#speechT.unref?.();
  }

  #interrupt() {
    clearTimeout(this.#speechT);
    this.#speakUntil = 0;
    for (const [tid, entry] of [...this.#transcripts.entries()]) {
      if (entry.role !== "assistant") continue;
      this.#transcripts.delete(tid);
      if (entry.text) this.#ev({ type: "transcript", id: entry.id, role: "assistant", text: entry.text, final: true, incomplete: true });
    }
    this.#ev({ type: "interrupted" });
    if (!this.#closing && !this.#ended) this.#setSt("listening");
  }

  #finalizeAll(incomplete: boolean) {
    for (const [tid, entry] of [...this.#transcripts.entries()]) {
      this.#transcripts.delete(tid);
      if (!entry.text) continue;
      this.#ev(compact({
        type: "transcript" as const, id: entry.id, role: entry.role, text: entry.text,
        final: true, incomplete: incomplete ? true : undefined,
      }));
    }
  }

  #onEvent(type: string, msg: Record<string, unknown>) {
    if (type === "output.audio.append" && isStr(msg.data)) {
      if (this.#closing) return;
      let bytes: Buffer;
      try { bytes = audioBytes(msg.data); }
      catch { return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的音频数据。")); }
      this.#speaking(Math.max(this.#speakUntil, Date.now()) + (bytes.length / (OUTPUT_RATE * 2)) * 1000);
      this.#ev({ type: "audio", data: msg.data, sampleRate: OUTPUT_RATE });
      return;
    }
    if (type === "output.audio.stop") {
      if (!this.#closing && this.#speakUntil <= Date.now()) this.#setSt("listening");
      return;
    }
    if (type === "output.interrupted") {
      if (!this.#closing) this.#interrupt();
      return;
    }
    if (type === "output.transcript.start") {
      const tid = optStr(msg.transcript_id);
      if (!tid) return;
      const role = msg.source === "user" ? "user" : "assistant";
      this.#transcripts.set(tid, { id: randomUUID(), role, text: "" });
      return;
    }
    if (type === "output.transcript.delta") {
      if (msg.transcription_type === "interim" || !isStr(msg.text) || !msg.text) return;
      const tid = optStr(msg.transcript_id);
      if (!tid) return;
      let entry = this.#transcripts.get(tid);
      if (!entry) {
        entry = { id: randomUUID(), role: msg.source === "user" ? "user" : "assistant", text: "" };
        this.#transcripts.set(tid, entry);
      }
      if (Buffer.byteLength(entry.text) + Buffer.byteLength(msg.text) > MAX_CTX) {
        this.#ev({ type: "transcript", id: entry.id, role: entry.role, text: entry.text, final: true });
        entry = { id: randomUUID(), role: entry.role, text: "" };
        this.#transcripts.set(tid, entry);
      }
      entry.text += msg.text;
      this.#ev({ type: "transcript", id: entry.id, role: entry.role, text: entry.text, final: false });
      return;
    }
    if (type === "output.transcript.stop") {
      const tid = optStr(msg.transcript_id);
      if (!tid) return;
      const entry = this.#transcripts.get(tid);
      this.#transcripts.delete(tid);
      if (entry?.text) this.#ev({ type: "transcript", id: entry.id, role: entry.role, text: entry.text, final: true });
      return;
    }
    if (type === "function_call") {
      const callId = optStr(msg.call_id);
      const name = optStr(msg.name);
      const args = isRecord(msg.arguments) ? msg.arguments : undefined;
      const request = args && isStr(args.request) ? args.request.trim() : "";
      const delivery = args?.delivery;
      if (!callId || callId.length > 256 || name !== DELEGATE || !request || Buffer.byteLength(request) > MAX_CTX
        || (delivery !== undefined && !isVoiceDelivery(delivery))) {
        if (!this.#closing && callId) {
          this.#sendApp({
            event_type: "function_result",
            call_id: callId,
            name: name ?? DELEGATE,
            is_error: true,
            result: { error: "Unsupported tool or invalid task request." },
          });
        }
        return;
      }
      if (this.#tasks.has(callId) || this.#tasks.size >= 128) return;
      this.#tasks.set(callId, { callId, responded: false, completed: false });
      if (!this.#closing) this.#setSt("working");
      const viewEpoch = this.#p.viewEpoch?.();
      const onFail = () => {
        if (!this.#closing && !this.#ended) this.sendTaskResult(callId, "Kulo 未能完成这次请求，请查看聊天中的任务状态。", true);
      };
      try {
        void Promise.resolve(this.#p.onDelegate(compact({ id: callId, text: request, delivery, viewEpoch }))).catch(onFail);
      } catch {
        onFail();
      }
      return;
    }
    if (type === "interaction.requires_reconnection" && !this.#closing) {
      if (!this.#interactionId) return this.#fail(liveErr("voice_live_session_expiring", "语音会话即将到期，请重新连接。"));
      this.#reconnecting = true;
      this.#stopKeepalive();
      this.#setSt("reconnecting");
      const old = this.#sock;
      this.#sock = undefined;
      try {
        if (old?.readyState === WebSocket.OPEN) old.send(JSON.stringify({ event_type: "interaction.disconnect" }));
      } catch { /* ignore */ }
      old?.close(1000);
      void this.#connect(true).catch(() => undefined);
      return;
    }
    if (type === "interaction.status_update") {
      const status = optStr(msg.status);
      if (status === "idle" && !this.#closing && this.#speakUntil <= Date.now()) this.#setSt("listening");
      else if (status === "failed") this.#fail(liveErr("voice_live_service_error", "实时语音服务异常中止，请重试。"));
      else if (status === "completed" || status === "cancelled") {
        this.#closing = true;
        this.#sock?.close(1000);
        this.#finish(false);
      }
      return;
    }
    if (type === "interaction.completed" || type === "interaction.cancelled") {
      this.#closing = true;
      this.#sock?.close(1000);
      this.#finish(false);
    }
  }

  sendTaskResult(id: string, text: string, final = true, options?: { silent?: boolean }) {
    if (this.#closing || this.#ended) return;
    const task = this.#tasks.get(id);
    if (!task) fail("voice_live_unknown_task", "通话任务标识无效。");
    const res = ctxText(text);
    // Live Interactions resolves a function_call once via function_result; wait for final on duplex-1.
    if (!final) return;
    if (!task.responded) {
      task.responded = true;
      task.completed = true;
      this.#sendApp({
        event_type: "function_result",
        call_id: task.callId,
        name: DELEGATE,
        is_error: false,
        result: compact({ output: res, status: "completed", silent: options?.silent ? true : undefined }),
      });
    } else if (!this.#duplex) {
      this.#sendApp({
        event_type: "input",
        content: [{ type: "text", text: `[Kulo task ${id}; completed]\n${res}` }],
      });
    }
    if (this.#state === "working" && [...this.#tasks.values()].every((t) => t.completed)) {
      this.#setSt("listening");
    }
  }

  sendContext(text: string) {
    this.sendNotification(text, false);
  }

  sendNotification(text: string, speak = true) {
    const val = ctxText(text);
    if (this.#closing || this.#ended || this.#duplex) return;
    this.#sendApp({
      event_type: "input",
      content: [{ type: "text", text: `[Kulo task update${speak ? "" : "; context only, do not announce"}]\n${val}` }],
    });
  }

  #fail(err: VoiceLiveError) {
    if (this.#ended) return;
    const rej = this.#connRej;
    this.#connRej = undefined;
    rej?.(err);
    this.#ev({ type: "error", code: err.code, message: err.message });
    this.#closing = true;
    this.#stopKeepalive();
    this.#sock?.terminate();
    this.#finish(true);
  }

  #finish(incomplete = false) {
    if (this.#ended || this.#finishing) return;
    this.#finishing = true;
    this.#closing = true;
    this.#reconnecting = false;
    this.#stopKeepalive();
    clearTimeout(this.#connT);
    clearTimeout(this.#closeT);
    clearTimeout(this.#speechT);
    this.#finalizeAll(incomplete);
    this.#ended = true;
    this.#ready = false;
    this.#pendCmds.length = 0;
    if (this.#abort) this.#p.signal?.removeEventListener("abort", this.#abort);
    this.#setSt("ended");
    this.#resolveClosed();
  }

  close() {
    if (this.#closing || this.#ended) return;
    this.#closing = true;
    this.#stopKeepalive();
    if (!this.#ready) return this.#fail(liveErr("voice_live_cancelled", "通话连接已取消。"));
    try {
      this.#send({ event_type: "interaction.complete" });
    } catch {
      this.#sock?.terminate();
      this.#finish(true);
      return;
    }
    this.#closeT = setTimeout(() => {
      this.#sock?.terminate();
      this.#finish(true);
    }, this.#p.closeTimeoutMs ?? 2500);
    this.#closeT.unref?.();
  }
}

export async function openGoogleLiveInteractions(params: GoogleLiveInteractionsParams): Promise<GoogleLiveInteractionsConnection> {
  return new GoogleLiveInteractionsConn(params).open();
}
