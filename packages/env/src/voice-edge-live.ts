import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import {
  isOfficialVertexBaseUrl, isValidLiveVoiceToken, normalizeVertexConfig,
  openAiLiveVoiceWireValue, redactSecrets, redactSensitiveText,
  type VoiceCallState, type VoiceEdgeControlEvent, type VoiceLiveProvider,
} from "@kulo/protocol";

export type VoiceEdgeCloudProvider = Exclude<VoiceLiveProvider, "minicpmo">;

export interface VoiceEdgeUpstreamInput {
  provider: VoiceEdgeCloudProvider;
  modelId: string;
  voice: string;
  apiKey: string;
  baseUrl?: string;
  vertexProject?: string;
  vertexLocation?: string;
  instructions: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  inputSampleRate: number;
  outputSampleRate: number;
  liveMode?: "voice" | "video";
  speechEagerness?: "low" | "medium" | "high";
  signal?: AbortSignal;
  timeoutMs?: number;
  onAudio: (pcmBase64: string, sampleRate: number) => void;
  onInterrupted: () => void;
  onEvent: (event: VoiceEdgeControlEvent) => void;
}

export interface VoiceEdgeUpstreamConnection {
  readonly closed: Promise<void>;
  sendAudio(pcmBase64: string): void;
  sendVideoFrame(jpegBase64: string): void;
  setMuted(muted: boolean): void;
  sendTaskResult(delegationId: string, text: string, final?: boolean, silent?: boolean): void;
  sendNotification(text: string, speak?: boolean): void;
  sendContext(text: string): void;
  close(): void;
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const MAX_BUF = 1024 * 1024;
const MAX_CTX = 32 * 1024;
const DELEGATE = "delegate_to_kulo";

const LIVE_SPEC: Record<VoiceEdgeCloudProvider, {
  origin: string;
  modelPfx: string;
  wsPath: (custom: boolean, basePath: string, key: string) => string;
  headers: (custom: boolean, key: string) => Record<string, string>;
}> = {
  openai: {
    origin: "https://api.openai.com",
    modelPfx: "",
    wsPath: (c, p) => `${c ? p.replace(/\/+$/, "") || "/v1" : "/v1"}/live/sessions`,
    headers: (_c, k) => ({ Authorization: `Bearer ${k}` }),
  },
  vertex: {
    origin: "https://aiplatform.googleapis.com",
    modelPfx: "publishers/google/models/",
    wsPath: () => "/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent",
    headers: (_c, k): Record<string, string> => (/^ya29\./.test(k) ? { Authorization: `Bearer ${k}` } : { "x-goog-api-key": k }),
  },
  gemini: {
    origin: "https://generativelanguage.googleapis.com",
    modelPfx: "models/",
    wsPath: (c, _p, k) => `/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent${c ? "" : `?key=${encodeURIComponent(k)}`}`,
    headers: (c, k): Record<string, string> => (c ? { Authorization: `Bearer ${k}`, "x-goog-api-key": k } : {}),
  },
};

const asyncFnOk = (m: string) => /(?:^gemini-(?:3\.8|(?:[4-9]|[1-9]\d)(?:\.\d+)?)-live(?:-|$)|^gemini-live-(?:1(?:\.\d+)?|2\.5|(?:[3-9]|[1-9]\d)(?:\.\d+)?|duplex-\d+(?:\.\d+)?)(?:-|$)|2\.5.*(?:native-audio|live))/i.test(m);

function resolveEndpoint(input: VoiceEdgeUpstreamInput): { url: string; headers: Record<string, string> } {
  const spec = LIVE_SPEC[input.provider];
  const parsed = input.baseUrl ? new URL(input.baseUrl) : undefined;
  if (input.provider === "vertex" && input.vertexLocation && (!parsed || isOfficialVertexBaseUrl(parsed.origin))) {
    const host = input.vertexLocation === "global"
      ? "aiplatform.googleapis.com"
      : input.vertexLocation === "us" || input.vertexLocation === "eu"
        ? `aiplatform.${input.vertexLocation}.rep.googleapis.com`
        : `${input.vertexLocation}-aiplatform.googleapis.com`;
    return { url: `wss://${host}${spec.wsPath(false, parsed?.pathname ?? "", input.apiKey)}`, headers: spec.headers(false, input.apiKey) };
  }
  const custom = Boolean(parsed && parsed.origin !== spec.origin);
  const origin = custom ? `${parsed!.protocol === "http:" ? "ws:" : "wss:"}//${parsed!.host}` : spec.origin.replace(/^https:/, "wss:");
  return { url: origin + spec.wsPath(custom, parsed?.pathname ?? "", input.apiKey), headers: spec.headers(custom, input.apiKey) };
}

class EdgeUpstreamSession implements VoiceEdgeUpstreamConnection {
  readonly closed: Promise<void>;
  readonly #in: VoiceEdgeUpstreamInput;
  readonly #groups: Partial<Record<"user" | "assistant", { id: string; text: string; endMs?: number }>> = {};
  readonly #tasks = new Map<string, { upstreamId?: string; responded: boolean; cancelled: boolean }>();
  readonly #segs: Array<{ startMs: number; endMs: number; text: string }> = [];
  readonly #offsets = new Map<string, number>();
  readonly #pendDel = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #pendCmds: Json[] = [];
  #apiKey: string;
  #sock?: WebSocket;
  #state?: VoiceCallState;
  #ready = false;
  #closing = false;
  #ended = false;
  #muted = false;
  #speakUntil = 0;
  #resume?: string;
  #speechT?: NodeJS.Timeout;
  #connT?: NodeJS.Timeout;
  #closeT?: NodeJS.Timeout;
  #resolveClosed!: () => void;
  #connRej?: (e: Error) => void;
  #abort?: () => void;

  constructor(input: VoiceEdgeUpstreamInput) {
    this.#in = input;
    this.#apiKey = input.apiKey;
    this.closed = new Promise((r) => { this.#resolveClosed = r; });
  }

  #setState(state: VoiceCallState) {
    if (this.#state !== state) {
      this.#state = state;
      this.#in.onEvent({ kind: "state", state });
    }
  }

  async open(): Promise<VoiceEdgeUpstreamConnection> {
    if (!Object.hasOwn(LIVE_SPEC, this.#in.provider)) throw new Error("Unsupported voice edge provider");
    if (!isValidLiveVoiceToken(this.#in.voice)) throw new Error("Invalid voice edge voice token");
    if (!this.#apiKey.trim()) throw new Error("Missing voice edge credential");
    if (this.#in.provider === "vertex" && (this.#in.vertexProject || this.#in.vertexLocation)) {
      normalizeVertexConfig({ vertexProject: this.#in.vertexProject, vertexLocation: this.#in.vertexLocation });
    }
    const sig = this.#in.signal;
    if (sig?.aborted) throw new Error("Voice edge upstream cancelled");
    this.#abort = () => {
      if (!this.#ready) this.#fail("voice_live_cancelled", "通话连接已取消。");
      else this.close();
    };
    sig?.addEventListener("abort", this.#abort, { once: true });
    this.#setState("connecting");
    await this.#connect(false);
    return this;
  }

  #connect(resume: boolean): Promise<void> {
    this.#ready = false;
    const { url, headers } = resolveEndpoint({ ...this.#in, apiKey: this.#apiKey });
    const timeoutMs = this.#in.timeoutMs ?? 15_000;
    return new Promise<void>((resolve, reject) => {
      if (this.#ended || this.#closing) return reject(new Error("Voice edge closed"));
      this.#connRej = reject;
      let sock: WebSocket;
      try {
        sock = new WebSocket(url, { headers, maxPayload: 4 * 1024 * 1024, handshakeTimeout: timeoutMs });
        this.#sock = sock;
      } catch {
        this.#fail("voice_live_connection_failed", "边缘节点无法建立上游实时语音连接。");
        return;
      }
      this.#connT = setTimeout(() => this.#fail("voice_live_timeout", "边缘实时语音连接超时，请重试。"), timeoutMs).unref();
      const markReady = () => {
        clearTimeout(this.#connT);
        this.#connRej = undefined;
        this.#ready = true;
        if (!resume && this.#in.provider !== "openai" && this.#in.history.length) {
          this.#send({
            clientContent: {
              turns: this.#in.history.map((h) => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.text }] })),
              turnComplete: false,
            },
          });
        }
        if (this.#muted) this.setMuted(true);
        for (const cmd of this.#pendCmds.splice(0)) this.#send(cmd);
        this.#setState("listening");
        resolve();
      };
      sock.on("open", () => {
        if (sock !== this.#sock || this.#closing || this.#ended) return;
        this.#send(this.#setup(resume));
      });
      sock.on("message", (data: RawData) => {
        if (sock !== this.#sock || this.#ended) return;
        let msg: unknown;
        try { msg = JSON.parse(data.toString("utf8")); } catch { return this.#fail("voice_live_invalid_response", "上游语音服务返回了无效数据。"); }
        if (!isRecord(msg)) return;
        if ((this.#in.provider === "openai" ? msg.type === "session.started" : isRecord(msg.setupComplete)) && !this.#ready && !this.#closing) {
          markReady();
        }
        if (!this.#ready && msg.type !== "error" && !isRecord(msg.error)) return;
        if (this.#in.provider === "openai") this.#onOpenAi(msg);
        else this.#onGoogle(msg);
      });
      sock.on("error", () => {
        if (sock !== this.#sock || this.#closing) return;
        this.#fail("voice_live_network_error", "边缘节点实时语音网络连接中断。");
      });
      sock.on("close", () => {
        if (sock !== this.#sock || this.#ended) return;
        if (this.#closing) return this.#finish(false);
        this.#fail("voice_live_disconnected", "边缘实时语音连接已断开。");
      });
    });
  }

  #setup(resume: boolean): Json {
    const { provider: p, modelId, voice, vertexProject, vertexLocation } = this.#in;
    if (p === "openai") {
      return {
        type: "session.start",
        event_id: randomUUID(),
        session: {
          model: modelId,
          instructions: this.#in.instructions,
          store: false,
          delegation: { type: "client", ...(this.#in.liveMode ? { acknowledgement_delay_ms: 800 } : {}) },
          audio: {
            format: { type: "audio/pcm", rate: this.#in.inputSampleRate },
            output: { voice: openAiLiveVoiceWireValue(voice) },
          },
          input: this.#in.history.map((h) => ({
            type: "message", role: h.role,
            content: [{ type: h.role === "user" ? "input_text" : "output_text", text: h.text }],
          })),
        },
      };
    }
    const model = p === "vertex" && vertexProject && vertexLocation
      ? `projects/${vertexProject}/locations/${vertexLocation}/publishers/google/models/${modelId}`
      : `${LIVE_SPEC[p].modelPfx}${modelId}`;
    return {
      setup: {
        model,
        systemInstruction: { parts: [{ text: this.#in.instructions }] },
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} },
        sessionResumption: resume && this.#resume ? { handle: this.#resume } : {},
        tools: [{
          functionDeclarations: [{
            name: DELEGATE,
            description: "Ask Kulo to search, use tools or another configured model, produce reports/files, or update an existing task.",
            parameters: {
              type: "OBJECT",
              properties: {
                request: { type: "STRING", description: "The complete task or correction for Kulo." },
                delivery: { type: "STRING", enum: ["voice", "chat", "internal"] },
              },
              required: ["request", "delivery"],
            },
            ...(asyncFnOk(modelId) ? { behavior: "NON_BLOCKING" } : {}),
          }],
        }],
      },
    };
  }

  #send(msg: Json) {
    if (!this.#sock || this.#sock.readyState !== WebSocket.OPEN) return;
    if (this.#sock.bufferedAmount > MAX_BUF) return this.#fail("voice_live_backpressure", "边缘上游网络拥塞，请重新连接。");
    this.#sock.send(JSON.stringify(msg), (err) => { if (err && !this.#closing) this.#fail("voice_live_network_error", "边缘上游数据发送失败。"); });
  }

  #sendApp(msg: Json) {
    if (this.#closing || this.#ended) return;
    if (this.#ready) return this.#send(msg);
    if (this.#pendCmds.length < 64) this.#pendCmds.push(msg);
  }

  sendAudio(pcmBase64: string) {
    if (this.#closing || this.#ended || !this.#ready || this.#muted) return;
    this.#send(this.#in.provider === "openai"
      ? { type: "session.input_audio.append", audio: pcmBase64 }
      : { realtimeInput: { audio: { data: pcmBase64, mimeType: `audio/pcm;rate=${this.#in.inputSampleRate}` } } });
  }

  sendVideoFrame(jpegBase64: string) {
    if (this.#in.provider === "openai" || this.#closing || this.#ended || !this.#ready) return;
    if (!this.#sock || this.#sock.readyState !== WebSocket.OPEN || this.#sock.bufferedAmount > MAX_BUF / 2) return;
    this.#send({ realtimeInput: { video: { data: jpegBase64, mimeType: "image/jpeg" } } });
  }

  setMuted(muted: boolean) {
    this.#muted = muted;
    if (!this.#ready || this.#closing || this.#ended) return;
    if (this.#in.provider === "openai") this.#send({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute", event_id: randomUUID() });
    else if (muted) this.#send({ realtimeInput: { audioStreamEnd: true } });
  }

  #oaiAppend(type: "session.thinking.append" | "session.commentary.append", id: string | null, text: string) {
    const val = text.slice(0, MAX_CTX);
    if (!val.trim()) return;
    let chunk = "", bytes = 0;
    const flush = () => { if (chunk) { this.#sendApp({ type, event_id: randomUUID(), delegation_id: id, content: chunk }); chunk = ""; bytes = 0; } };
    for (const ch of val) {
      const n = Buffer.byteLength(ch);
      if (bytes + n > 450) flush();
      chunk += ch;
      bytes += n;
    }
    flush();
  }

  sendTaskResult(id: string, text: string, final = true, silent = false) {
    if (this.#closing || this.#ended) return;
    const task = this.#tasks.get(id);
    if (this.#in.provider === "openai") {
      this.#oaiAppend(final && !silent ? "session.commentary.append" : "session.thinking.append", id, text);
      return;
    }
    const asyncFn = asyncFnOk(this.#in.modelId);
    if (task && !task.cancelled && (!task.responded || (this.#in.provider === "gemini" && asyncFn))) {
      this.#sendApp({
        toolResponse: {
          functionResponses: [{
            ...(task.upstreamId ? { id: task.upstreamId } : {}),
            name: DELEGATE,
            response: { output: text.slice(0, MAX_CTX), status: final ? "completed" : "running" },
            ...(asyncFn ? { scheduling: final && !silent ? "WHEN_IDLE" : "SILENT" } : {}),
            ...(this.#in.provider === "gemini" && asyncFn ? { willContinue: !final } : {}),
          }],
        },
      });
      task.responded = true;
    } else {
      this.#sendApp({ clientContent: { turns: [{ role: "user", parts: [{ text: `[Kulo task ${id}]\n${text.slice(0, MAX_CTX)}` }] }], turnComplete: final && !silent } });
    }
  }

  sendNotification(text: string, speak = true) {
    if (this.#closing || this.#ended || !text.trim()) return;
    if (this.#in.provider === "openai") this.#oaiAppend(speak ? "session.commentary.append" : "session.thinking.append", null, text);
    else this.#sendApp({ clientContent: { turns: [{ role: "user", parts: [{ text: `[Kulo task update${speak ? "" : "; context only"}]\n${text.slice(0, MAX_CTX)}` }] }], turnComplete: speak } });
  }

  sendContext(text: string) { this.sendNotification(text, false); }

  #transcript(role: "user" | "assistant", delta: string, s?: number, e?: number) {
    if (!delta) return;
    let g = this.#groups[role];
    if (g && s !== undefined && g.endMs !== undefined && s - g.endMs > 1800) { this.#finalize(role); g = undefined; }
    if (!g || Buffer.byteLength(g.text) + Buffer.byteLength(delta) > MAX_CTX) { if (g) this.#finalize(role); g = this.#groups[role] = { id: randomUUID(), text: "" }; }
    g.text += delta;
    if (e !== undefined) g.endMs = e;
    this.#in.onEvent({ kind: "transcript", id: g.id, role, text: g.text, final: false });
  }

  #finalize(role: "user" | "assistant", incomplete = false) {
    const g = this.#groups[role];
    if (!g) return;
    delete this.#groups[role];
    this.#in.onEvent({ kind: "transcript", id: g.id, role, text: g.text, final: true, ...(incomplete ? { incomplete: true } : {}) });
  }

  #interrupt() {
    clearTimeout(this.#speechT);
    this.#speakUntil = 0;
    this.#finalize("assistant", true);
    this.#in.onInterrupted();
    this.#setState("listening");
  }

  #audio(data: string) {
    const bytes = Buffer.byteLength(data, "base64");
    const durationMs = (bytes / (this.#in.outputSampleRate * 2)) * 1000;
    this.#setState("speaking");
    this.#speakUntil = Math.max(this.#speakUntil, Date.now()) + durationMs;
    clearTimeout(this.#speechT);
    this.#speechT = setTimeout(() => {
      if (!this.#closing && !this.#ended && this.#state === "speaking") this.#setState("listening");
    }, Math.max(20, this.#speakUntil - Date.now())).unref();
    this.#in.onAudio(data, this.#in.outputSampleRate);
  }

  #delegate(id: string, text: string, upstreamId?: string, delivery?: "voice" | "chat" | "internal") {
    if (this.#tasks.has(id) || this.#ended || !text.trim()) return;
    this.#finalize("assistant");
    this.#finalize("user");
    this.#tasks.set(id, { upstreamId, responded: false, cancelled: false });
    if (!this.#closing) this.#setState("working");
    this.#in.onEvent({ kind: "delegation", id, text: text.trim(), ...(delivery ? { delivery } : {}) });
  }

  #onOpenAi(m: Json) {
    if (m.type === "session.paused" || m.type === "session.resumed") {
      this.#in.onEvent({ kind: "standby", active: m.type === "session.paused" });
      return;
    }
    if (m.type === "session.output_audio.delta" && isStr(m.delta)) {
      if (!this.#closing) this.#audio(m.delta);
    } else if ((m.type === "session.input_transcript.delta" || m.type === "session.output_transcript.delta") && isStr(m.delta)) {
      const role = m.type === "session.input_transcript.delta" ? "user" : "assistant";
      if (role === "user" && this.#state === "speaking" && !this.#closing) this.#interrupt();
      const s = typeof m.start_ms === "number" ? m.start_ms : undefined;
      const e = typeof m.end_ms === "number" ? m.end_ms : undefined;
      if (role === "user" && s !== undefined && e !== undefined) {
        this.#segs.push({ startMs: s, endMs: e, text: m.delta });
        if (this.#segs.length > 512) this.#segs.splice(0, this.#segs.length - 512);
      }
      this.#transcript(role, m.delta, s, e);
    } else if (m.type === "session.delegation.created" && isRecord(m.delegation) && m.delegation.target === "client" && isStr(m.delegation.id)) {
      const id = m.delegation.id;
      const off = typeof m.offset_ms === "number" ? m.offset_ms : 0;
      if (this.#tasks.has(id) || this.#pendDel.has(id)) return;
      const prev = Math.max(-1, ...[...this.#offsets.values()].filter((o) => o < off));
      this.#offsets.set(id, off);
      const timer = setTimeout(() => {
        this.#pendDel.delete(id);
        if (this.#ended || this.#closing) return;
        const text = this.#segs.filter((s) => s.endMs <= off && s.endMs > Math.min(prev, off)).map((s) => s.text).join("").trim();
        if (text) this.#delegate(id, text);
      }, 150).unref();
      this.#pendDel.set(id, timer);
    } else if (m.type === "session.closed") {
      this.#closing = true;
      this.#sock?.close(1000);
      this.#finish(false);
    } else if (m.type === "error") {
      const reason = isRecord(m.error) && isStr(m.error.message) ? redactSecrets(redactSensitiveText(m.error.message, [this.#apiKey])) : "上游实时语音服务返回错误。";
      if (!this.#ready) this.#fail("voice_live_upstream_error", reason);
      else this.#in.onEvent({ kind: "error", code: "voice_live_upstream_error", message: reason });
    }
  }

  #onGoogle(m: Json) {
    if (isRecord(m.error)) {
      const reason = isStr(m.error.message) ? redactSecrets(redactSensitiveText(m.error.message, [this.#apiKey])) : "上游实时语音服务返回错误。";
      return this.#fail("voice_live_upstream_error", reason);
    }
    if (isRecord(m.sessionResumptionUpdate) && m.sessionResumptionUpdate.resumable === true && isStr(m.sessionResumptionUpdate.newHandle)) {
      this.#resume = m.sessionResumptionUpdate.newHandle;
    }
    if (isRecord(m.serverContent)) {
      const c = m.serverContent;
      if (isRecord(c.inputTranscription) && isStr(c.inputTranscription.text)) this.#transcript("user", c.inputTranscription.text);
      if (isRecord(c.outputTranscription) && isStr(c.outputTranscription.text)) this.#transcript("assistant", c.outputTranscription.text);
      if (c.interrupted === true) {
        if (this.#closing) this.#finalize("assistant", true);
        else this.#interrupt();
      } else if (!this.#closing && isRecord(c.modelTurn) && Array.isArray(c.modelTurn.parts)) {
        for (const p of c.modelTurn.parts) {
          if (isRecord(p) && isRecord(p.inlineData) && isStr(p.inlineData.data)) this.#audio(p.inlineData.data);
        }
      }
      if (c.turnComplete === true) {
        this.#finalize("user");
        this.#finalize("assistant");
        if (!this.#closing && this.#speakUntil <= Date.now()) this.#setState("listening");
      }
    }
    if (isRecord(m.toolCall) && Array.isArray(m.toolCall.functionCalls)) {
      for (const c of m.toolCall.functionCalls) {
        if (!isRecord(c) || c.name !== DELEGATE || !isRecord(c.args) || !isStr(c.args.request)) continue;
        const upId = isStr(c.id) ? c.id : undefined;
        const id = upId && upId.length <= 256 ? upId : randomUUID();
        const del = c.args.delivery === "voice" || c.args.delivery === "chat" || c.args.delivery === "internal" ? c.args.delivery : undefined;
        this.#delegate(id, c.args.request, upId, del);
      }
    }
    if (isRecord(m.toolCallCancellation) && Array.isArray(m.toolCallCancellation.ids)) {
      for (const id of m.toolCallCancellation.ids) { const t = isStr(id) ? this.#tasks.get(id) : undefined; if (t) t.cancelled = true; }
    }
    if (isRecord(m.goAway) && !this.#closing) {
      if (!this.#resume) return this.#fail("voice_live_session_expiring", "语音会话即将到期，请重新连接。");
      this.#interrupt();
      this.#setState("reconnecting");
      const old = this.#sock;
      this.#sock = undefined;
      old?.close(1000);
      void this.#connect(true).catch(() => undefined);
    }
  }

  #fail(code: string, message: string) {
    if (this.#ended) return;
    const rej = this.#connRej;
    this.#connRej = undefined;
    rej?.(new Error(message));
    this.#in.onEvent({ kind: "error", code, message });
    this.#closing = true;
    this.#sock?.terminate();
    this.#finish(true);
  }

  #finish(incomplete: boolean) {
    if (this.#ended) return;
    this.#ended = true;
    this.#closing = true;
    this.#ready = false;
    clearTimeout(this.#connT);
    clearTimeout(this.#closeT);
    clearTimeout(this.#speechT);
    for (const t of this.#pendDel.values()) clearTimeout(t);
    this.#pendDel.clear();
    this.#finalize("user", incomplete);
    this.#finalize("assistant", incomplete);
    this.#pendCmds.length = 0;
    this.#segs.length = 0;
    this.#apiKey = "";
    if (this.#abort) this.#in.signal?.removeEventListener("abort", this.#abort);
    this.#setState("ended");
    this.#resolveClosed();
  }

  close() {
    if (this.#closing || this.#ended) return;
    this.#closing = true;
    if (!this.#ready) return this.#fail("voice_live_cancelled", "通话连接已取消。");
    if (this.#in.provider === "openai") this.#send({ type: "session.close", event_id: randomUUID() });
    else this.#sock?.close(1000);
    this.#closeT = setTimeout(() => { this.#sock?.terminate(); this.#finish(true); }, 3_000).unref();
  }
}

export function openVoiceEdgeUpstream(input: VoiceEdgeUpstreamInput): Promise<VoiceEdgeUpstreamConnection> {
  return new EdgeUpstreamSession(input).open();
}
