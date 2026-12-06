import { randomUUID } from "node:crypto";
import WebSocket, { type ClientOptions, type RawData } from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import { redactSecrets, redactSensitiveText, type VoiceCallEvent, type VoiceCallState, type VoiceLiveProvider } from "@kulo/protocol";
import { compact, isRecord } from "./core/validation.js";
import { VOICE_FALLBACK_INSTRUCTIONS } from "./prompts.js";
import { decodePcm16Base64 } from "./voice-tts.js";

const MAX_AUDIO_BYTES = 128 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_CONTEXT_BYTES = 32 * 1024;
const OPENAI_MAX_INPUT_TOKENS = 6_000;
const OPENAI_MAX_INPUT_ITEM_TOKENS = 1_500;
const OPENAI_MAX_INSTRUCTIONS_TOKENS = 12_000;
const DELEGATE_TOOL = "delegate_to_kulo";

export class VoiceLiveError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus?: number) { super(message); this.name = "VoiceLiveError"; }
}
export interface VoiceLiveConfig { provider: VoiceLiveProvider; baseUrl?: string; modelId: string; voice: string; apiKey: string }
export interface VoiceLiveOpenInput extends VoiceLiveConfig {
  instructions?: string; history?: Array<{ role: "user" | "assistant"; text: string }>;
  signal?: AbortSignal; onEvent: (event: VoiceCallEvent) => void;
  onDelegate: (request: { id: string; text: string }) => void | Promise<void>;
}
export interface VoiceLiveOptions { signal?: AbortSignal; timeoutMs?: number; closeTimeoutMs?: number }
export interface VoiceLiveConnection {
  readonly inputSampleRate: number; readonly outputSampleRate: number; readonly closed: Promise<void>;
  sendAudio(data: string): void; setMuted(muted: boolean): void;
  sendTaskResult(id: string, text: string, final?: boolean): void;
  sendContext(text: string): void; sendNotification(text: string, speak?: boolean): void; close(): void;
}
type Json = Record<string, unknown>;
type HistoryItem = { role: "user" | "assistant"; text: string };

const DEFAULT_ORIGINS: Record<VoiceLiveProvider, string> = {
  openai: "https://api.openai.com", vertex: "https://aiplatform.googleapis.com", gemini: "https://generativelanguage.googleapis.com",
};

const FAILURE_RULES: ReadonlyArray<readonly [(p: VoiceLiveProvider, s?: number, r?: string) => boolean, string, string]> = [
  [(p, _s, r = "") => p === "vertex" && /(?:project|location).*(?:required|missing|must|invalid)|(?:required|missing).*(?:project|location)/i.test(r), "voice_vertex_resource_required", "Vertex Live 要求额外的资源参数，当前仅 API Key 的连接未通过。"],
  [(p, _s, r = "") => p === "vertex" && /express|api.?key.{0,40}(?:not supported|unsupported)|(?:not supported|unsupported).{0,40}api.?key/i.test(r), "voice_vertex_key_unsupported", "该 Vertex API Key 渠道不支持当前 Live 会话。"],
  [(_p, s, r = "") => s === 401 || s === 403 || /unauthenticated|permission.?denied|invalid.{0,20}(?:key|credential)|api.?key.{0,20}(?:invalid|expired|not valid)/i.test(r), "voice_live_auth_failed", "语音服务拒绝了 API Key 或当前模型权限。"],
  [(_p, s, r = "") => s === 429 || /resource.?exhausted|quota exceeded|rate limit/i.test(r), "voice_live_rate_limited", "实时语音服务额度不足或请求过多，请稍后重试。"],
  [(_p, s) => s !== undefined && s >= 500, "voice_live_service_error", "实时语音服务暂时不可用，请稍后重试。"],
  [(_p, s, r = "") => s === 404 || /model.{0,80}(?:not found|not supported|unsupported|unavailable)|(?:not found|unsupported).{0,80}model/i.test(r), "voice_live_model_unavailable", "所选 Live 模型在当前渠道不可用。"],
  [(_p, _s, r = "") => /(?:exceed|exceeds|limit|too long|max(?:imum)?).{0,60}(?:token|context|input|instruction|length)|(?:token|context|input|instruction).{0,60}(?:exceed|exceeds|limit|too long|maximum)/i.test(r), "voice_live_context_too_large", "通话上下文超出实时语音模型上限，请重试或开启新对话。"],
  [(p) => p === "vertex", "voice_vertex_live_unavailable", "Vertex API Key 未能建立 Live 会话，请检查模型与渠道支持。"],
];

const liveErr = (code: string, msg: string, status?: number) => new VoiceLiveError(code, msg, status);
function failLive(code: string, msg: string): never { throw liveErr(code, msg); }

function safeFailure(provider: VoiceLiveProvider, status?: number, reason = ""): VoiceLiveError {
  const hit = FAILURE_RULES.find(([match]) => match(provider, status, reason));
  return hit ? liveErr(hit[1], hit[2], status) : liveErr("voice_live_unavailable", "实时语音连接失败，请检查模型、音色与服务权限。", status);
}

function validConfig(input: VoiceLiveConfig): VoiceLiveConfig {
  if (!input || !["openai", "gemini", "vertex"].includes(input.provider)) failLive("voice_live_invalid_provider", "请选择有效的通话服务。");
  const modelId = typeof input.modelId === "string" ? input.modelId.trim() : "";
  const voice = typeof input.voice === "string" ? input.voice.trim() : "";
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(modelId)) failLive("voice_live_invalid_model", "通话模型名称无效。");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(voice)) failLive("voice_live_invalid_voice", "请选择有效的通话音色。");
  if (!apiKey || apiKey.length > 8192 || /[\x00-\x20\x7f]/.test(apiKey)) failLive("voice_live_missing_credential", "通话服务需要有效的 API Key。");
  let baseUrl: string | undefined;
  if (input.baseUrl?.trim()) {
    let parsed: URL;
    try { parsed = new URL(input.baseUrl.trim()); } catch { failLive("voice_live_invalid_endpoint", "通话服务地址无效。"); }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      failLive("voice_live_invalid_endpoint", "通话服务地址无效。");
    }
    baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
  }
  return compact({ provider: input.provider, baseUrl, modelId, voice, apiKey });
}

function audioBytes(value: unknown): Buffer {
  const decoded = decodePcm16Base64(value, MAX_AUDIO_BYTES);
  if (typeof decoded === "string") {
    failLive("voice_live_invalid_audio", decoded === "format" ? "实时音频格式无效。" : "实时音频需要完整的 PCM16 采样。");
  }
  return decoded;
}

function contextText(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > MAX_CONTEXT_BYTES) {
    failLive("voice_live_invalid_context", "通话上下文为空或过长，请返回简短的任务结果。");
  }
  return value;
}

function contextChunks(value: string): string[] {
  const chunks: string[] = []; let chunk = "", bytes = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > 450) { chunks.push(chunk); chunk = ""; bytes = 0; }
    chunk += ch; bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function charTokenWeight(ch: string): number {
  const c = ch.codePointAt(0)!;
  if (c <= 0x7f) return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x20 ? 0.5 : 1;
  return (c >= 0x3000 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef) ? 2 : Buffer.byteLength(ch);
}

const estimateOpenAiTokens = (text: string): number => {
  let w = 0; for (const ch of text) w += charTokenWeight(ch); return Math.ceil(w);
};

function truncateCodePoints(text: string, maxChars: number, maxTokens?: number, suffix = "..."): string {
  if (text.length <= maxChars && (maxTokens === undefined || estimateOpenAiTokens(text) <= maxTokens)) return text;
  const charBudget = Math.max(0, maxChars - suffix.length);
  const tokBudget = maxTokens === undefined ? undefined : Math.max(0, maxTokens - estimateOpenAiTokens(suffix));
  let res = "", chars = 0, w = 0;
  for (const ch of text) {
    const nc = chars + ch.length, nw = tokBudget === undefined ? 0 : w + charTokenWeight(ch);
    if (nc > charBudget || (tokBudget !== undefined && Math.ceil(nw) > tokBudget)) break;
    res += ch; chars = nc; w = nw;
  }
  return res ? `${res}${suffix}` : suffix.slice(0, maxChars);
}

const supportsAsyncFunction = (modelId: string) =>
  /(?:^gemini-(?:3\.8|(?:[4-9]|[1-9]\d)(?:\.\d+)?)-live(?:-|$)|^gemini-live-(?:2\.5|(?:[4-9]|[1-9]\d)(?:\.\d+)?)(?:-|$)|2\.5.*(?:native-audio|live))/i.test(modelId);

function buildHistory(input: VoiceLiveOpenInput): HistoryItem[] {
  const items = input.history ?? [];
  if (!Array.isArray(items) || items.length > 100 || items.some((i) => !i || !["user", "assistant"].includes(i.role) || typeof i.text !== "string")) {
    failLive("voice_live_invalid_context", "通话历史格式无效。");
  }
  const isOpenAi = input.provider === "openai", maxBytes = isOpenAi ? 32 * 1024 : 64 * 1024;
  const out: HistoryItem[] = []; let usedBytes = 0, usedTokens = 0;
  for (let i = items.length - 1; i >= 0 && out.length < 24; i--) {
    const trimmed = items[i]!.text.trim();
    if (!trimmed) continue;
    const text = truncateCodePoints(trimmed, 4_000, isOpenAi ? OPENAI_MAX_INPUT_ITEM_TOKENS : undefined);
    const bytes = Buffer.byteLength(text), tokens = isOpenAi ? estimateOpenAiTokens(text) + 16 : 0;
    if (usedBytes + bytes > maxBytes || (isOpenAi && usedTokens + tokens > OPENAI_MAX_INPUT_TOKENS)) break;
    out.push({ role: items[i]!.role, text }); usedBytes += bytes; usedTokens += tokens;
  }
  return out.reverse();
}

function buildInstructions(input: VoiceLiveOpenInput): string {
  const base = input.instructions?.trim() ?? VOICE_FALLBACK_INSTRUCTIONS;
  if (Buffer.byteLength(base) > 48 * 1024) failLive("voice_live_invalid_context", "通话指令过长。");
  const legacy = input.provider === "openai" && /^gpt-live-1(?:$|-)/i.test(input.modelId.trim());
  const verb = legacy ? "Generate <|SpawnThinking|>" : "Delegate to the backend";
  const neg = legacy ? "Do not generate <|SpawnThinking|>" : "Do not delegate";
  const policy = input.provider === "openai"
    ? `Delegation policy:\nBackend tools:\n- Kulo: retrieve personal or project memories and earlier conversations, search, use configured models and tools, create reports or files, and manage existing tasks.\n${verb} when:\n- The user requests any backend capability, careful reasoning, or a correction to a running task.\n${neg} when:\n- A short conversational reply or a clarification is sufficient.\n${verb} before answering anything that depends on backend work.`
    : `Use ${DELEGATE_TOOL} to retrieve personal or project memories and earlier conversations, or for searches, reports, files, configured models, tools, and corrections to existing tasks. Continue conversing while Kulo works.`;
  const suffix = `\n\n${policy}\nKeep spoken replies brief. Stop speaking when interrupted. Interruptions and hanging up do not cancel backend tasks. Report an action as complete only after Kulo returns a verified result.`;
  const bounded = input.provider === "openai"
    ? truncateCodePoints(base, 48 * 1024, Math.max(512, OPENAI_MAX_INSTRUCTIONS_TOKENS - estimateOpenAiTokens(suffix)), "\n[Instructions truncated]")
    : base;
  return `${bounded}${suffix}`;
}

class LiveConnection implements VoiceLiveConnection {
  readonly inputSampleRate: number;
  readonly outputSampleRate = 24_000;
  readonly closed: Promise<void>;
  readonly #cfg: VoiceLiveConfig;
  readonly #input: VoiceLiveOpenInput;
  readonly #opts: VoiceLiveOptions;
  readonly #instructions: string;
  readonly #history: HistoryItem[];
  readonly #groups: Partial<Record<"user" | "assistant", { id: string; text: string; endMs?: number }>> = {};
  readonly #tasks = new Map<string, { upstreamId?: string; responded: boolean; cancelled: boolean }>();
  readonly #inputSegments: Array<{ startMs: number; endMs: number; text: string }> = [];
  readonly #delegationOffsets = new Map<string, number>();
  readonly #pendingCmds: Json[] = [];
  readonly #pendingDelegations = new Map<string, { timer: ReturnType<typeof setTimeout>; offsetMs: number; previousOffset: number }>();
  #resolveClosed!: () => void;
  #socket?: WebSocket;
  #ready = false; #closing = false; #finishing = false; #ended = false; #muted = false;
  #state?: VoiceCallState; #speakingUntil = 0;
  #speechTimer?: ReturnType<typeof setTimeout>; #closeTimer?: ReturnType<typeof setTimeout>; #connectTimer?: ReturnType<typeof setTimeout>;
  #resumptionHandle?: string; #connectReject?: (err: VoiceLiveError) => void; #abort?: () => void;

  constructor(input: VoiceLiveOpenInput, options: VoiceLiveOptions) {
    this.#cfg = validConfig(input); this.#input = input; this.#opts = options;
    for (const t of [options.timeoutMs, options.closeTimeoutMs]) {
      if (t !== undefined && (!Number.isFinite(t) || t <= 0 || t > 60_000)) failLive("voice_live_invalid_timeout", "通话连接超时设置无效。");
    }
    this.#instructions = buildInstructions(input); this.#history = buildHistory(input);
    this.inputSampleRate = input.provider === "openai" ? 24_000 : 16_000;
    this.closed = new Promise((r) => { this.#resolveClosed = r; });
  }

  #event = (e: VoiceCallEvent) => this.#input.onEvent(e);
  #setState(state: VoiceCallState): void { if (this.#state !== state) { this.#state = state; this.#event({ type: "state", state }); } }
  #logFailure(phase: string, details: Record<string, unknown>, rawReason = ""): void {
    const reason = rawReason ? redactSecrets(redactSensitiveText(rawReason, [this.#cfg.apiKey])).replace(/\s+/g, " ").trim().slice(0, 240) : "";
    console.warn("[KuloVoiceLive]", JSON.stringify(compact({ provider: this.#cfg.provider, modelId: this.#cfg.modelId, phase, ...details, reason: reason || undefined })));
  }

  async open(): Promise<VoiceLiveConnection> {
    const signal = this.#opts.signal ?? this.#input.signal;
    if (signal?.aborted) failLive("voice_live_cancelled", "通话连接已取消。");
    this.#abort = () => {
      if (!this.#ready) this.#fail(liveErr("voice_live_cancelled", "通话连接已取消。"));
      else if (this.#closing) { this.#socket?.terminate(); this.#finish(true); }
      else this.close();
    };
    signal?.addEventListener("abort", this.#abort, { once: true });
    this.#setState("connecting");
    try { await this.#connect(); return this; } catch (err) { this.#finish(true); throw err; }
  }

  #connect(resume = false): Promise<void> {
    this.#ready = false;
    const { provider, baseUrl, apiKey } = this.#cfg;
    const parsedBase = baseUrl ? new URL(baseUrl) : undefined;
    const isCustom = Boolean(parsedBase && parsedBase.origin !== DEFAULT_ORIGINS[provider]);
    const origin = isCustom
      ? `${parsedBase!.protocol === "http:" ? "ws:" : "wss:"}//${parsedBase!.host}`
      : DEFAULT_ORIGINS[provider].replace(/^https:/, "wss:");
    const wsPath = provider === "openai"
      ? `${isCustom ? parsedBase!.pathname.replace(/\/+$/, "") || "/v1" : "/v1"}/live/sessions`
      : provider === "vertex" ? "/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent"
        : `/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent${isCustom ? "" : `?key=${encodeURIComponent(apiKey)}`}`;
    const endpoint = `${origin}${wsPath}`;
    return new Promise<void>((resolve, reject) => {
      this.#connectReject = reject;
      let socket: WebSocket;
      try {
        const target = new URL(endpoint); target.protocol = target.protocol === "ws:" ? "http:" : "https:"; target.search = "";
        const proxy = resolveHttpProxyUrlForTarget(target);
        const headers: Record<string, string> = provider === "openai" ? { Authorization: `Bearer ${apiKey}` }
          : provider === "vertex" ? { "x-goog-api-key": apiKey }
            : isCustom ? { Authorization: `Bearer ${apiKey}`, "x-goog-api-key": apiKey } : {};
        const opts: ClientOptions = {
          headers, maxPayload: 4 * 1024 * 1024, handshakeTimeout: this.#opts.timeoutMs ?? 15_000,
          ...(proxy ? { agent: new HttpsProxyAgent(proxy) } : {}),
        };
        socket = new WebSocket(endpoint, opts); this.#socket = socket;
      } catch { this.#fail(liveErr("voice_live_connection_failed", "无法建立实时语音连接，请检查网络与代理配置。")); return; }
      this.#connectTimer = setTimeout(() => this.#fail(liveErr("voice_live_timeout", "实时语音连接超时，请重试。")), this.#opts.timeoutMs ?? 15_000);
      this.#connectTimer.unref?.();
      socket.on("open", () => { if (socket === this.#socket && !this.#closing && !this.#ended) this.#send(this.#setup(resume)); });
      socket.on("message", (data: RawData) => {
        if (socket !== this.#socket || this.#ended) return;
        let msg: unknown;
        try { msg = JSON.parse(data.toString()); } catch { return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的会话数据。")); }
        if (!isRecord(msg)) return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的会话数据。"));
        const started = provider === "openai" ? msg.type === "session.started" : isRecord(msg.setupComplete);
        if (started && !this.#ready && !this.#closing) {
          clearTimeout(this.#connectTimer); this.#connectReject = undefined; this.#ready = true;
          if (!resume && provider !== "openai" && this.#history.length) {
            this.#send({ clientContent: { turns: this.#history.map((h) => ({ role: h.role === "assistant" ? "model" : "user", parts: [{ text: h.text }] })), turnComplete: false } });
          }
          if (this.#muted) this.setMuted(true);
          for (const cmd of this.#pendingCmds.splice(0)) this.#send(cmd);
          this.#setState("listening"); resolve();
        }
        if (!this.#ready && msg.type !== "error" && !isRecord(msg.error)) {
          if (msg.type === "session.closed") this.#fail(liveErr("voice_live_startup_closed", "语音服务在会话建立前关闭了连接。"));
          return;
        }
        if (provider === "openai") this.#openaiMessage(msg); else this.#googleMessage(msg);
      });
      socket.on("unexpected-response", (_req, res) => {
        const chunks: Buffer[] = []; let bytes = 0;
        res.on("data", (c: Buffer) => { if ((bytes += c.length) <= 16 * 1024) chunks.push(c); })
          .on("end", () => {
            if (socket !== this.#socket) return;
            let reason = "";
            if (bytes <= 16 * 1024) {
              try { const b: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (isRecord(b) && isRecord(b.error) && typeof b.error.message === "string") reason = b.error.message; }
              catch { /* Non-JSON error body. */ }
            }
            this.#logFailure("http_upgrade", { status: res.statusCode }, reason);
            this.#fail(safeFailure(provider, res.statusCode, reason));
          })
          .on("error", () => { if (socket === this.#socket) { this.#logFailure("http_upgrade_stream", { status: res.statusCode }); this.#fail(safeFailure(provider, res.statusCode)); } });
        res.resume();
      });
      socket.on("error", () => {
        if (socket === this.#socket && !this.#closing) { this.#logFailure("socket_error", { ready: this.#ready }); this.#fail(liveErr("voice_live_network_error", "实时语音网络连接中断，请重试。")); }
      });
      socket.on("close", (code, reason) => {
        if (socket !== this.#socket || this.#ended) return;
        if (this.#closing) return this.#finish(false);
        const text = reason.toString();
        this.#logFailure("socket_close", { code, ready: this.#ready }, text);
        this.#fail(code === 1008 || code === 1007 ? safeFailure(provider, undefined, text) : liveErr("voice_live_disconnected", "实时语音连接已断开，可重新连接。"));
      });
    });
  }

  #setup(resume: boolean): Json {
    const { provider, modelId, voice } = this.#cfg;
    if (provider === "openai") return {
      type: "session.start", event_id: randomUUID(),
      session: {
        model: modelId, instructions: this.#instructions, store: false,
        audio: { format: { type: "audio/pcm", rate: this.inputSampleRate }, output: { voice } },
        delegation: { type: "client" },
        input: this.#history.map((h) => ({ type: "message", role: h.role, content: [{ type: h.role === "user" ? "input_text" : "output_text", text: h.text }] })),
      },
    };
    return {
      setup: {
        model: `${provider === "vertex" ? "publishers/google/models" : "models"}/${modelId}`,
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
        systemInstruction: { parts: [{ text: this.#instructions }] },
        inputAudioTranscription: {}, outputAudioTranscription: {},
        sessionResumption: resume && this.#resumptionHandle ? { handle: this.#resumptionHandle } : {},
        contextWindowCompression: { slidingWindow: {} },
        tools: [{ functionDeclarations: [{
          name: DELEGATE_TOOL,
          description: "Ask Kulo to search, use tools or another configured model, produce reports/files, or update an existing task. State the full current request and corrections.",
          parameters: { type: "OBJECT", properties: { request: { type: "STRING", description: "The user's complete task or correction for Kulo." } }, required: ["request"] },
          ...(supportsAsyncFunction(modelId) ? { behavior: "NON_BLOCKING" } : {}),
        }] }],
      },
    };
  }

  #send(msg: Json): void {
    if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) failLive("voice_live_not_connected", "实时语音尚未连接。");
    if (this.#socket.bufferedAmount > MAX_BUFFERED_BYTES) return this.#fail(liveErr("voice_live_backpressure", "实时语音网络速度不足，请重新连接。"));
    this.#socket.send(JSON.stringify(msg), (err) => { if (err && !this.#closing) this.#fail(liveErr("voice_live_network_error", "实时语音数据发送失败，请重新连接。")); });
  }

  #sendApp(msg: Json): void {
    if (this.#closing || this.#ended) return;
    if (this.#ready) return this.#send(msg);
    if (this.#pendingCmds.length >= 64 || Buffer.byteLength(JSON.stringify([...this.#pendingCmds, msg])) > 64 * 1024) {
      return this.#fail(liveErr("voice_live_backpressure", "通话待发送结果过多，请重新连接。"));
    }
    this.#pendingCmds.push(msg);
  }

  sendAudio(data: string): void {
    audioBytes(data);
    if (this.#closing || this.#ended || !this.#ready || this.#muted) return;
    this.#send(this.#cfg.provider === "openai" ? { type: "session.input_audio.append", audio: data } : { realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${this.inputSampleRate}` } } });
  }

  setMuted(muted: boolean): void {
    this.#muted = muted;
    if (!this.#ready || this.#closing || this.#ended) return;
    if (this.#cfg.provider === "openai") this.#send({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute", event_id: randomUUID() });
    else if (muted) this.#send({ realtimeInput: { audioStreamEnd: true } });
  }

  #transcript(role: "user" | "assistant", delta: string, startMs?: number, endMs?: number): void {
    if (!delta) return;
    let g = this.#groups[role];
    if (g && startMs !== undefined && g.endMs !== undefined && startMs - g.endMs > 1800) { this.#finalize(role); g = undefined; }
    if (!g || Buffer.byteLength(g.text) + Buffer.byteLength(delta) > MAX_CONTEXT_BYTES) {
      if (g) this.#finalize(role);
      g = { id: randomUUID(), text: "" }; this.#groups[role] = g;
    }
    g.text += delta; if (endMs !== undefined) g.endMs = endMs;
    this.#event({ type: "transcript", id: g.id, role, text: g.text, final: false });
  }

  #finalize(role: "user" | "assistant", incomplete = false): void {
    const g = this.#groups[role];
    if (!g) return;
    delete this.#groups[role];
    this.#event(compact({ type: "transcript" as const, id: g.id, role, text: g.text, final: true, incomplete: incomplete ? true : undefined }));
  }

  #interrupt(): void { clearTimeout(this.#speechTimer); this.#speakingUntil = 0; this.#event({ type: "interrupted" }); this.#setState("listening"); }

  #audio(data: string): void {
    let bytes: Buffer;
    try { bytes = audioBytes(data); } catch { return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的音频数据。")); }
    this.#setState("speaking"); this.#event({ type: "audio", data, sampleRate: this.outputSampleRate });
    this.#speakingUntil = Math.max(this.#speakingUntil, Date.now()) + bytes.length / (this.outputSampleRate * 2) * 1000;
    clearTimeout(this.#speechTimer);
    this.#speechTimer = setTimeout(() => { if (!this.#closing && !this.#ended) this.#setState("listening"); }, Math.max(20, this.#speakingUntil - Date.now()));
    this.#speechTimer.unref?.();
  }

  #delegate(id: string, request: string, upstreamId?: string, allowClosing = false): void {
    if (this.#tasks.has(id) || this.#ended || (this.#closing && !allowClosing)) return;
    if (this.#tasks.size >= 128) return this.#fail(liveErr("voice_live_task_limit", "本次通话的任务数量已达上限，请重新连接。"));
    this.#tasks.set(id, { upstreamId, responded: false, cancelled: false });
    if (!this.#closing) this.#setState("working");
    const onFail = () => { if (!this.#closing && !this.#ended) this.sendTaskResult(id, "Kulo 未能完成这次请求，请查看聊天中的任务状态。", true); };
    try { void Promise.resolve(this.#input.onDelegate({ id, text: request })).catch(onFail); } catch { onFail(); }
  }

  #openaiMessage(msg: Json): void {
    if (msg.type === "session.output_audio.delta" && typeof msg.delta === "string") {
      if (!this.#closing) this.#audio(msg.delta);
    } else if ((msg.type === "session.input_transcript.delta" || msg.type === "session.output_transcript.delta") && typeof msg.delta === "string") {
      const role = msg.type === "session.input_transcript.delta" ? "user" : "assistant";
      if (role === "user" && this.#state === "speaking" && !this.#closing) this.#interrupt();
      const s = typeof msg.start_ms === "number" ? msg.start_ms : undefined, e = typeof msg.end_ms === "number" ? msg.end_ms : undefined;
      if (role === "user" && s !== undefined && e !== undefined && Number.isFinite(s) && Number.isFinite(e) && s >= 0 && e >= s) {
        this.#inputSegments.push({ startMs: s, endMs: e, text: msg.delta });
        if (this.#inputSegments.length > 512) this.#inputSegments.splice(0, this.#inputSegments.length - 512);
      }
      this.#transcript(role, msg.delta, s, e);
    } else if (msg.type === "session.delegation.created" && isRecord(msg.delegation) && msg.delegation.target === "client" && typeof msg.delegation.id === "string") {
      const id = msg.delegation.id;
      if (this.#tasks.has(id) || this.#pendingDelegations.has(id) || this.#delegationOffsets.has(id)) return;
      if (id.length > 256 || /[\x00-\x1f\x7f]/.test(id)) return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的任务标识。"));
      if (typeof msg.offset_ms !== "number" || !Number.isFinite(msg.offset_ms) || msg.offset_ms < 0) return this.#fail(liveErr("voice_live_invalid_response", "语音服务返回了无效的任务时间位置。"));
      if (this.#delegationOffsets.size >= 128) return this.#fail(liveErr("voice_live_task_limit", "本次通话的任务数量已达上限，请重新连接。"));
      const offsetMs = msg.offset_ms, previousOffset = Math.max(-1, ...[...this.#delegationOffsets.values()].filter((o) => o < offsetMs));
      this.#delegationOffsets.set(id, offsetMs);
      const timer = setTimeout(() => {
        if (this.#ended) { this.#pendingDelegations.delete(id); return; }
        if (this.#closing) return;
        this.#pendingDelegations.delete(id);
        const req = this.#requestAt(offsetMs, previousOffset);
        if (req.trim()) this.#delegate(id, req);
        else this.#appendOpenAI("session.thinking.append", id, "No clear user request was received. Ask the caller to repeat the task before executing it.");
      }, 150);
      timer.unref?.(); this.#pendingDelegations.set(id, { timer, offsetMs, previousOffset });
    } else if (msg.type === "session.closed") {
      this.#closing = true; this.#socket?.close(1000); this.#finish(false);
    } else if (msg.type === "error") {
      const u = isRecord(msg.error) ? msg.error : {}, reason = typeof u.message === "string" ? u.message : "";
      this.#logFailure("openai_error", compact({
        ready: this.#ready, errorType: typeof u.type === "string" ? u.type : undefined,
        errorCode: typeof u.code === "string" ? u.code : undefined, param: typeof u.param === "string" ? u.param : undefined,
      }), reason);
      const err = safeFailure(this.#cfg.provider, undefined, reason);
      if (!this.#ready) this.#fail(err);
      else if (!this.#closing) { this.#interrupt(); this.#event({ type: "error", code: err.code, message: err.message }); }
    }
  }

  #requestAt(offsetMs: number, previousOffset: number): string {
    const cands = this.#inputSegments.filter((s) => s.endMs <= offsetMs && s.endMs > Math.min(previousOffset, offsetMs));
    let first = cands.length - 1;
    while (first > 0 && cands[first]!.startMs - cands[first - 1]!.endMs <= 1800) first--;
    return cands.slice(Math.max(0, first)).map((s) => s.text).join("");
  }

  #googleMessage(msg: Json): void {
    if (isRecord(msg.error)) {
      const code = typeof msg.error.code === "number" ? msg.error.code : undefined;
      const reason = typeof msg.error.message === "string" ? msg.error.message : "";
      this.#logFailure("google_error", compact({ ready: this.#ready, code }), reason);
      return this.#fail(safeFailure(this.#cfg.provider, code, reason));
    }
    if (isRecord(msg.sessionResumptionUpdate) && msg.sessionResumptionUpdate.resumable === true && typeof msg.sessionResumptionUpdate.newHandle === "string") {
      this.#resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }
    if (isRecord(msg.serverContent)) {
      const c = msg.serverContent;
      if (c.interrupted === true) { if (!this.#closing) this.#interrupt(); this.#finalize("assistant"); }
      if (isRecord(c.inputTranscription) && typeof c.inputTranscription.text === "string") this.#transcript("user", c.inputTranscription.text);
      if (isRecord(c.outputTranscription) && typeof c.outputTranscription.text === "string") this.#transcript("assistant", c.outputTranscription.text);
      if (!this.#closing && isRecord(c.modelTurn) && Array.isArray(c.modelTurn.parts)) {
        for (const p of c.modelTurn.parts) {
          if (!isRecord(p) || !isRecord(p.inlineData) || typeof p.inlineData.data !== "string") continue;
          if (typeof p.inlineData.mimeType !== "string" || !/^audio\/pcm(?:\s*;\s*rate=24000)?$/i.test(p.inlineData.mimeType)) {
            return this.#fail(liveErr("voice_live_unsupported_audio", "语音服务返回了不支持的音频编码。"));
          }
          this.#audio(p.inlineData.data);
        }
      }
      if (c.turnComplete === true) { this.#finalize("user"); this.#finalize("assistant"); if (!this.#closing && this.#speakingUntil <= Date.now()) this.#setState("listening"); }
    }
    if (isRecord(msg.toolCall) && Array.isArray(msg.toolCall.functionCalls)) {
      for (const call of msg.toolCall.functionCalls) {
        if (!isRecord(call)) continue;
        const id = typeof call.id === "string" && call.id.length <= 256 ? call.id : randomUUID();
        const upstreamId = typeof call.id === "string" ? call.id : undefined;
        if (call.name !== DELEGATE_TOOL || !isRecord(call.args) || typeof call.args.request !== "string" || !call.args.request.trim() || Buffer.byteLength(call.args.request) > MAX_CONTEXT_BYTES) {
          if (!this.#closing) this.#send({ toolResponse: { functionResponses: [compact({ id: upstreamId, name: typeof call.name === "string" ? call.name : DELEGATE_TOOL, response: { error: "Unsupported tool or invalid task request." } })] } });
          continue;
        }
        this.#delegate(id, call.args.request, upstreamId, true);
      }
    }
    if (isRecord(msg.toolCallCancellation) && Array.isArray(msg.toolCallCancellation.ids)) {
      for (const id of msg.toolCallCancellation.ids) { const t = typeof id === "string" ? this.#tasks.get(id) : undefined; if (t) t.cancelled = true; }
    }
    if (isRecord(msg.goAway) && !this.#closing) {
      if (!this.#resumptionHandle) return this.#fail(liveErr("voice_live_session_expiring", "语音会话即将到期，请重新连接。"));
      this.#interrupt(); this.#setState("reconnecting");
      const old = this.#socket; this.#socket = undefined; old?.close(1000);
      void this.#connect(true).catch(() => undefined);
    }
  }

  #appendOpenAI(type: "session.thinking.append" | "session.commentary.append", id: string | null, text: string): void {
    for (const content of contextChunks(contextText(text))) this.#sendApp({ type, event_id: randomUUID(), delegation_id: id, content });
  }

  sendTaskResult(id: string, text: string, final = true): void {
    if (this.#closing || this.#ended) return;
    const task = this.#tasks.get(id);
    if (!task) failLive("voice_live_unknown_task", "通话任务标识无效。");
    const result = contextText(text), asyncFn = supportsAsyncFunction(this.#cfg.modelId);
    if (this.#cfg.provider === "openai") this.#appendOpenAI(final ? "session.commentary.append" : "session.thinking.append", id, result);
    else if (!task.cancelled && (!task.responded || (this.#cfg.provider === "gemini" && asyncFn))) {
      this.#sendApp({ toolResponse: { functionResponses: [compact({
        id: task.upstreamId, name: DELEGATE_TOOL, response: { output: result, status: final ? "completed" : "running" },
        scheduling: asyncFn ? (final ? "WHEN_IDLE" : "SILENT") : undefined,
        willContinue: this.#cfg.provider === "gemini" && asyncFn ? !final : undefined,
      })] } });
      task.responded = true;
    } else this.#sendApp({ clientContent: { turns: [{ role: "user", parts: [{ text: `[Kulo task ${id}; ${final ? "completed" : "progress"}]\n${result}` }] }], turnComplete: final } });
  }

  sendContext(text: string): void { this.sendNotification(text, false); }
  sendNotification(text: string, speak = true): void {
    const value = contextText(text);
    if (this.#closing || this.#ended) return;
    if (this.#cfg.provider === "openai") this.#appendOpenAI(speak ? "session.commentary.append" : "session.thinking.append", null, value);
    else this.#sendApp({ clientContent: { turns: [{ role: "user", parts: [{ text: `[Kulo task update${speak ? "" : "; context only, do not announce"}]\n${value}` }] }], turnComplete: speak } });
  }

  #fail(err: VoiceLiveError): void {
    if (this.#ended) return;
    const reject = this.#connectReject; this.#connectReject = undefined; reject?.(err);
    this.#event({ type: "error", code: err.code, message: err.message });
    this.#closing = true; this.#socket?.terminate(); this.#finish(true);
  }

  #finish(incomplete = false): void {
    if (this.#ended || this.#finishing) return;
    this.#finishing = true; this.#closing = true;
    clearTimeout(this.#connectTimer); clearTimeout(this.#closeTimer); clearTimeout(this.#speechTimer);
    this.#finalize("user", incomplete); this.#finalize("assistant", incomplete);
    const pending = [...this.#pendingDelegations.entries()]; this.#pendingDelegations.clear();
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      if (!incomplete) { const req = this.#requestAt(entry.offsetMs, entry.previousOffset); if (req.trim()) this.#delegate(id, req, undefined, true); }
    }
    this.#ended = true; this.#ready = false; this.#pendingCmds.length = 0;
    const signal = this.#opts.signal ?? this.#input.signal;
    if (this.#abort) signal?.removeEventListener("abort", this.#abort);
    this.#setState("ended"); this.#resolveClosed();
  }

  close(): void {
    if (this.#closing || this.#ended) return;
    this.#closing = true;
    if (!this.#ready) return this.#fail(liveErr("voice_live_cancelled", "通话连接已取消。"));
    if (this.#cfg.provider === "openai") {
      try { this.#send({ type: "session.close", event_id: randomUUID() }); }
      catch { this.#socket?.terminate(); this.#finish(true); return; }
    } else this.#socket?.close(1000);
    this.#closeTimer = setTimeout(() => { this.#socket?.terminate(); this.#finish(true); }, this.#opts.closeTimeoutMs ?? 3000);
    this.#closeTimer.unref?.();
  }
}

export async function openVoiceLive(input: VoiceLiveOpenInput, options: VoiceLiveOptions = {}): Promise<VoiceLiveConnection> {
  return new LiveConnection(input, options).open();
}

export async function probeVoiceLive(config: VoiceLiveConfig, options: VoiceLiveOptions = {}): Promise<void> {
  const conn = await openVoiceLive({ ...config, onEvent: () => undefined, onDelegate: () => undefined }, options);
  conn.close(); await conn.closed;
}
