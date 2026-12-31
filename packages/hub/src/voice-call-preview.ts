import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { type ClientOptions, type RawData } from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import { resolveHttpProxyUrlForTarget } from "@earendil-works/pi-ai/utils/node-http-proxy";
import {
  STATIC_GEMINI_LIVE_PREVIEW_VOICES, STATIC_GPT_LIVE_PREVIEW_VOICES,
  openAiLiveVoiceWireValue, redactSecrets, redactSensitiveText,
} from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import { VoiceLiveError, safeFail } from "./voice-live-errors.js";

export type LiveVoicePreviewLang = "zh" | "en";

export interface LiveVoicePreviewOutput {
  bytes: Buffer;
  mimeType: "audio/mpeg" | "audio/wav";
  cached: boolean;
  source: "static" | "live";
}

const SAMPLE_RATE = 24_000;
const CHANNELS = 1;
const BYTES_PER_SAMPLE = 2;
const MAX_CACHE_ENTRIES = 64;
const PREVIEW_SCRIPTS: Readonly<Record<LiveVoicePreviewLang, { instructions: string; commentary: string }>> = {
  zh: {
    instructions: [
      "You are recording a single brief Mandarin Chinese voice preview clip for a settings menu.",
      "Speak in natural Mandarin Chinese, and pronounce the name 'Kulo' smoothly as 'Koo-loh'.",
      "Immediately say the exact sentence provided in commentary verbatim, in a warm, natural, friendly conversational tone.",
      "Do NOT translate the Chinese parts into English or any other language.",
      "Do NOT add any extra greeting, filler, explanation, or follow-up question.",
      "Stop speaking completely as soon as you finish that exact sentence.",
    ].join(" "),
    commentary: "Say this exact sentence verbatim right now, nothing else: 你好呀，我是Kulo，很高兴遇到你",
  },
  en: {
    instructions: [
      "You are recording a single brief English voice preview clip for a settings menu.",
      "Speak ONLY in English.",
      "Immediately say the exact English sentence provided in commentary verbatim, in a warm, natural, friendly conversational tone.",
      "Pronounce 'Kulo' smoothly as 'Koo-loh'.",
      "Do NOT translate it into any other language.",
      "Do NOT add any extra greeting, filler, explanation, or follow-up question.",
      "Stop speaking completely as soon as you finish that exact sentence.",
    ].join(" "),
    commentary: "Say this exact English sentence verbatim right now, nothing else: Hi there, I'm Kulo, nice to meet you.",
  },
};

const inflight = new Map<string, Promise<Buffer>>();

function staticAssetRoots(): string[] {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return [
    path.join(here, "assets", "voice-previews"),
    path.join(here, "..", "assets", "voice-previews"),
  ];
}

export function readStaticLiveVoicePreview(pack: string, lang: string, rawVoice: string): LiveVoicePreviewOutput | undefined {
  const allowed = pack === "gpt-live"
    ? STATIC_GPT_LIVE_PREVIEW_VOICES
    : pack === "gemini-live"
      ? STATIC_GEMINI_LIVE_PREVIEW_VOICES
      : undefined;
  if (!allowed) return undefined;
  if (lang !== "zh" && lang !== "en") return undefined;
  const voice = rawVoice.replace(/\.mp3$/i, "").trim().toLowerCase();
  if (!allowed.has(voice)) return undefined;
  for (const root of staticAssetRoots()) {
    const file = path.join(root, pack, lang, `${voice}.mp3`);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.size > 0 && stat.size <= 512 * 1024) {
        return { bytes: fs.readFileSync(file), mimeType: "audio/mpeg", cached: true, source: "static" };
      }
    } catch { /* try next root */ }
  }
  return undefined;
}

function chunkRms(buf: Buffer): number {
  const samples = Math.floor(buf.length / 2);
  if (samples === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(i * 2) / 32_768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

function trimNormalizePcm16(pcm: Buffer): Buffer {
  const winSamples = Math.floor(SAMPLE_RATE * 0.01);
  const totalSamples = Math.floor(pcm.length / 2);
  const totalWindows = Math.floor(totalSamples / winSamples);
  let firstActive = -1;
  let lastActive = -1;
  for (let w = 0; w < totalWindows; w++) {
    if (chunkRms(pcm.subarray(w * winSamples * 2, (w + 1) * winSamples * 2)) >= 0.006) {
      if (firstActive === -1) firstActive = w;
      lastActive = w;
    }
  }
  const preSamples = Math.floor(SAMPLE_RATE * 0.10);
  const postSamples = Math.floor(SAMPLE_RATE * 0.18);
  const startSample = firstActive === -1 ? 0 : Math.max(0, firstActive * winSamples - preSamples);
  const endSample = firstActive === -1 ? totalSamples : Math.min(totalSamples, (lastActive + 1) * winSamples + postSamples);
  const out = Buffer.from(pcm.subarray(startSample * 2, endSample * 2));
  const outSamples = Math.floor(out.length / 2);
  if (!outSamples) return out;

  // Gentle peak normalization toward -3 dBFS (~0.708) so custom previews match static clips
  let peak = 0;
  for (let i = 0; i < outSamples; i++) {
    const a = Math.abs(out.readInt16LE(i * 2));
    if (a > peak) peak = a;
  }
  if (peak > 256) {
    const gain = Math.min(2.5, (0.708 * 32_767) / peak);
    for (let i = 0; i < outSamples; i++) {
      const v = Math.round(out.readInt16LE(i * 2) * gain);
      out.writeInt16LE(Math.max(-32_768, Math.min(32_767, v)), i * 2);
    }
  }
  const fadeSamples = Math.min(Math.floor(SAMPLE_RATE * 0.012), Math.floor(outSamples / 4));
  for (let i = 0; i < fadeSamples; i++) {
    const g = i / fadeSamples;
    out.writeInt16LE(Math.round(out.readInt16LE(i * 2) * g), i * 2);
    const tail = outSamples - 1 - i;
    out.writeInt16LE(Math.round(out.readInt16LE(tail * 2) * g), tail * 2);
  }
  return out;
}

function encodeWav24kMono(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE;
  const blockAlign = CHANNELS * BYTES_PER_SAMPLE;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function openAiLiveWsEndpoint(baseUrl?: string): string {
  const parsed = new URL(baseUrl?.trim() || "https://api.openai.com");
  const isDefault = parsed.origin === "https://api.openai.com";
  const proto = parsed.protocol === "http:" ? "ws:" : "wss:";
  const basePath = isDefault ? "/v1" : (parsed.pathname.replace(/\/+$/, "") || "/v1");
  return `${proto}//${parsed.host}${basePath}/live/sessions`;
}

function cachePathFor(cacheDir: string, key: string): string {
  return path.join(cacheDir, "voice-previews", `${key}.wav`);
}

function prunePreviewCache(dir: string): void {
  try {
    const files = fs.readdirSync(dir)
      .filter((name) => name.endsWith(".wav"))
      .map((name) => {
        const full = path.join(dir, name);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_CACHE_ENTRIES)) {
      fs.rmSync(stale.full, { force: true });
    }
  } catch { /* best-effort cache cleanup */ }
}

function captureOpenAiLivePreviewWav(input: {
  baseUrl?: string; apiKey: string; modelId: string; voice: string; lang: LiveVoicePreviewLang;
  signal?: AbortSignal; timeoutMs?: number;
}): Promise<Buffer> {
  const { baseUrl, apiKey, modelId, voice, lang, signal, timeoutMs = 16_000 } = input;
  const endpoint = openAiLiveWsEndpoint(baseUrl);
  const script = PREVIEW_SCRIPTS[lang];
  const redact = (raw: string) => redactSecrets(redactSensitiveText(raw, [apiKey])).slice(0, 300);

  return new Promise<Buffer>((resolve, reject) => {
    if (signal?.aborted) return reject(new VoiceLiveError("voice_live_cancelled", "试听已取消。"));
    let sock: WebSocket;
    try {
      const target = new URL(endpoint);
      target.protocol = target.protocol === "ws:" ? "http:" : "https:";
      target.search = "";
      const proxy = resolveHttpProxyUrlForTarget(target);
      const wsOpts: ClientOptions = {
        headers: { Authorization: `Bearer ${apiKey}` },
        handshakeTimeout: Math.min(timeoutMs, 15_000),
        maxPayload: 8 * 1024 * 1024,
        ...(proxy ? { agent: new HttpsProxyAgent(proxy) } : {}),
      };
      sock = new WebSocket(endpoint, wsOpts);
    } catch (err) {
      return reject(new VoiceLiveError("voice_live_connection_failed", redact(err instanceof Error ? err.message : "无法建立试听连接。")));
    }

    const pcmChunks: Buffer[] = [];
    let totalBytes = 0;
    let started = false;
    let closing = false;
    let finished = false;
    let speechStartedAt = 0;
    let lastSpeechAt = 0;
    let lastTranscriptAt = 0;
    let silenceTimer: ReturnType<typeof setInterval> | undefined;
    let checkTimer: ReturnType<typeof setInterval> | undefined;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const silentFrameB64 = Buffer.alloc((SAMPLE_RATE * BYTES_PER_SAMPLE) / 10).toString("base64");

    const cleanup = () => {
      clearInterval(silenceTimer);
      clearInterval(checkTimer);
      clearTimeout(hardTimer);
      clearTimeout(closeTimer);
      if (abortHandler) signal?.removeEventListener("abort", abortHandler);
    };

    const done = (err?: Error) => {
      if (finished) return;
      finished = true;
      cleanup();
      try { if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) sock.terminate(); } catch { /* ignore */ }
      if (err) return reject(err instanceof VoiceLiveError ? err : new VoiceLiveError("voice_live_preview_failed", redact(err.message)));
      if (!pcmChunks.length) return reject(new VoiceLiveError("voice_live_preview_empty", "未收到可播放的试听音频。"));
      resolve(encodeWav24kMono(trimNormalizePcm16(Buffer.concat(pcmChunks))));
    };

    const requestClose = () => {
      if (closing || finished) return;
      closing = true;
      clearInterval(silenceTimer);
      clearInterval(checkTimer);
      if (started && sock.readyState === WebSocket.OPEN) {
        try { sock.send(JSON.stringify({ type: "session.close", event_id: randomUUID() })); } catch { return done(); }
        closeTimer = setTimeout(() => done(), 2500);
        closeTimer.unref?.();
      } else {
        done();
      }
    };

    const abortHandler = () => {
      closing = true;
      done(new VoiceLiveError("voice_live_cancelled", "试听已取消。"));
    };
    signal?.addEventListener("abort", abortHandler, { once: true });

    hardTimer = setTimeout(() => {
      if (speechStartedAt > 0) requestClose();
      else done(new VoiceLiveError("voice_live_timeout", "音色试听超时，请稍后重试。"));
    }, timeoutMs);
    hardTimer.unref?.();

    sock.on("open", () => {
      sock.send(JSON.stringify({
        type: "session.start",
        event_id: randomUUID(),
        session: {
          model: modelId,
          store: false,
          speech_eagerness: "high",
          delegation: { type: "client" },
          instructions: script.instructions,
          audio: {
            format: { type: "audio/pcm", rate: SAMPLE_RATE },
            output: { voice: openAiLiveVoiceWireValue(voice) },
          },
          input: [],
        },
      }));
    });

    sock.on("message", (raw: RawData) => {
      let msg: unknown;
      try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!isRecord(msg)) return;
      if (msg.type === "error") {
        const errObj = isRecord(msg.error) ? msg.error : msg;
        const reason = typeof errObj.message === "string" ? errObj.message : "";
        return done(safeFail("openai", undefined, reason));
      }
      if (msg.type === "session.started" && !started) {
        started = true;
        silenceTimer = setInterval(() => {
          if (!closing && sock.readyState === WebSocket.OPEN) {
            sock.send(JSON.stringify({ type: "session.input_audio.append", audio: silentFrameB64 }));
          }
        }, 100);
        silenceTimer.unref?.();
        sock.send(JSON.stringify({
          type: "session.commentary.append",
          event_id: randomUUID(),
          delegation_id: null,
          content: script.commentary,
        }));
        checkTimer = setInterval(() => {
          const now = Date.now();
          if (speechStartedAt > 0) {
            const spokenMs = lastSpeechAt - speechStartedAt;
            const quietMs = now - lastSpeechAt;
            const transcriptQuietMs = lastTranscriptAt ? now - lastTranscriptAt : quietMs;
            if (spokenMs >= 350 && quietMs >= 1000 && transcriptQuietMs >= 700) requestClose();
          }
        }, 100);
        checkTimer.unref?.();
      } else if (msg.type === "session.output_audio.delta" && typeof msg.delta === "string") {
        if (closing) return;
        const buf = Buffer.from(msg.delta, "base64");
        if (totalBytes + buf.length > 4 * 1024 * 1024) return requestClose();
        pcmChunks.push(buf);
        totalBytes += buf.length;
        if (chunkRms(buf) >= 0.008) {
          const now = Date.now();
          if (!speechStartedAt) speechStartedAt = now;
          lastSpeechAt = now;
        }
      } else if (msg.type === "session.output_transcript.delta" && typeof msg.delta === "string") {
        lastTranscriptAt = Date.now();
      } else if (msg.type === "session.closed") {
        done();
      }
    });

    sock.on("unexpected-response", (_req, res) => {
      const chunks: Buffer[] = [];
      let n = 0;
      res.on("data", (c: Buffer) => { if ((n += c.length) <= 16 * 1024) chunks.push(c); })
        .on("end", () => {
          let reason = "";
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") reason = parsed.error.message;
          } catch { /* ignore */ }
          done(safeFail("openai", res.statusCode, reason));
        })
        .on("error", () => done(safeFail("openai", res.statusCode)));
      res.resume();
    });

    sock.on("error", (err) => { if (!closing) done(err); });
    sock.on("close", (code, reason) => {
      if (!finished) {
        if (closing || speechStartedAt > 0) done();
        else done(safeFail("openai", undefined, reason.toString("utf8") || `code ${code}`));
      }
    });
  });
}

export async function synthesizeOpenAiLiveCustomPreview(input: {
  baseUrl?: string; apiKey: string; modelId: string; voice: string; lang: LiveVoicePreviewLang;
  cacheDir?: string; signal?: AbortSignal; timeoutMs?: number;
}): Promise<LiveVoicePreviewOutput> {
  const origin = new URL(input.baseUrl?.trim() || "https://api.openai.com").origin;
  const cacheKey = createHash("sha256")
    .update(`v1\0${origin}\0${input.modelId.trim()}\0${input.voice.trim()}\0${input.lang}`)
    .digest("hex");

  const filePath = input.cacheDir ? cachePathFor(input.cacheDir, cacheKey) : undefined;
  if (filePath) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size > 44 && stat.size <= 4 * 1024 * 1024) {
        const now = new Date();
        try { fs.utimesSync(filePath, now, now); } catch { /* ignore */ }
        return { bytes: fs.readFileSync(filePath), mimeType: "audio/wav", cached: true, source: "live" };
      }
    } catch { /* cache miss */ }
  }

  let pending = inflight.get(cacheKey);
  if (!pending) {
    pending = captureOpenAiLivePreviewWav(input).then((wav) => {
      if (filePath) {
        try {
          const dir = path.dirname(filePath);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          const tmp = `${filePath}.${randomUUID()}.tmp`;
          fs.writeFileSync(tmp, wav, { mode: 0o600 });
          fs.renameSync(tmp, filePath);
          prunePreviewCache(dir);
        } catch { /* cache write is best-effort */ }
      }
      return wav;
    }).finally(() => {
      inflight.delete(cacheKey);
    });
    inflight.set(cacheKey, pending);
  }

  const bytes = await pending;
  return { bytes, mimeType: "audio/wav", cached: false, source: "live" };
}
