import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createModels, createProvider, type Api, type AssistantMessage, type Context, type Model, type StreamOptions } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { buildAcpCapabilityHints, setWireHints } from "../packages/env/src/external-agent-evidence.js";
import { buildAcpPromptBlocks, isExternalAgentResponse } from "../packages/env/src/external-agent-validation.js";
import { buildMainBrainAttachmentPromptContext, selectMainBrainInlineAudioIds } from "../packages/hub/src/main-brain-delta-sync.js";
import {
  clearMediaTranscodeCachesForTest, extractVideoAudioTrack, extractVideoFallbackFrames,
  resolveFfmpegBinary, transcodeAudioForModel,
} from "../packages/hub/src/media-transcode.js";
import { clearModelMediaUploadCachesForTest, uploadGeminiFile, uploadOpenAIFile } from "../packages/hub/src/model-media-upload.js";
import {
  clearNativeMediaRejectionCacheForTest, hasActiveFunctionTools, isRetryableMediaRejection,
  resolveModelInputModalities, resolveNativeAudioTransport, resolveNativeVideoTransport,
  withNativeMediaModels,
} from "../packages/hub/src/model-native-media.js";
import { toProviderModelItem } from "../packages/hub/src/provider-connections.js";
import { KuloUploadStore, type LoadedUpload, type StoredUploadRecord } from "../packages/hub/src/uploads.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { autoCleanup, useTempDir } from "./helpers/temp-env.js";

autoCleanup();

const WAV_FIXTURE = Buffer.concat([
  Buffer.from("UklGRqQMAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YYAMAAA=", "base64"),
  Buffer.alloc(3200),
]);

function makeAssistant(model: Model<Api>, text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: "stop",
    timestamp: Date.now(),
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function makeErrorAssistant(model: Model<Api>, errorMessage: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

function buildWirePayloadForModel(model: Model<Api>, context: Context): Record<string, unknown> {
  const userMsgs = context.messages.filter((m) => m.role === "user");
  if (model.api === "google-generative-ai" || model.api === "google-vertex") {
    return {
      contents: userMsgs.map((m) => ({
        role: "user",
        parts: Array.isArray(m.content)
          ? m.content.map((p) => (p.type === "text" ? { text: p.text } : { inlineData: { mimeType: p.mimeType, data: p.data } }))
          : [{ text: m.content }],
      })),
    };
  }
  if (model.api === "openai-responses" || model.api === "azure-openai-responses" || model.api === "openai-codex-responses") {
    return {
      model: model.id,
      input: userMsgs.map((m) => ({
        role: "user",
        content: Array.isArray(m.content)
          ? m.content.map((p) => (p.type === "text" ? { type: "input_text", text: p.text } : { type: "input_image", image_url: `data:${p.mimeType};base64,${p.data}` }))
          : [{ type: "input_text", text: m.content }],
      })),
      ...(hasActiveFunctionTools(context) ? { tools: [{ type: "function", name: "kulo_tool" }] } : {}),
    };
  }
  return {
    model: model.id,
    messages: userMsgs.map((m) => ({
      role: "user",
      content: Array.isArray(m.content)
        ? m.content.map((p) => (p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: `data:${p.mimeType};base64,${p.data}` } }))
        : m.content,
    })),
  };
}

function createCapturingModels(
  modelDef: Model<Api>,
  responder: (payload: Record<string, unknown>, context: Context, attempt: number) => AssistantMessage,
) {
  const payloads: Array<{ payload: Record<string, unknown>; context: Context }> = [];
  const models = createModels();
  const handleStream = (model: Model<Api>, context: Context, options?: StreamOptions) => {
    const stream = new AssistantMessageEventStream();
    void (async () => {
      const base = buildWirePayloadForModel(model, context);
      const finalPayload = ((await options?.onPayload?.(base, model)) ?? base) as Record<string, unknown>;
      const attempt = payloads.length;
      payloads.push({ payload: finalPayload, context });
      const msg = responder(finalPayload, context, attempt);
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        stream.push({ type: "error", reason: msg.stopReason, error: msg });
      } else {
        stream.push({ type: "start", partial: { ...msg, content: [] } });
        stream.push({ type: "done", reason: "stop", message: msg });
      }
      stream.end(msg);
    })();
    return stream;
  };
  models.setProvider(createProvider({
    id: modelDef.provider,
    name: modelDef.provider,
    baseUrl: modelDef.baseUrl,
    auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "test-key" } }) } },
    models: [modelDef],
    api: { stream: handleStream, streamSimple: handleStream },
  }));
  return { models, payloads };
}

function makeModel(overrides: Partial<Model<Api>> & Pick<Model<Api>, "id" | "provider" | "api" | "baseUrl">): Model<Api> {
  return {
    name: overrides.id,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
    ...overrides,
  };
}

function generateMediaFixtures(dir: string) {
  const ffmpeg = resolveFfmpegBinary();
  if (!ffmpeg) throw new Error("ffmpeg-static binary not resolved");
  const mp4WithAudio = path.join(dir, "clip-av.mp4");
  const mp4Silent = path.join(dir, "clip-silent.mp4");
  const m4aAudio = path.join(dir, "voice.m4a");
  execFileSync(ffmpeg, [
    "-y", "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=2:r=5",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", mp4WithAudio,
  ], { stdio: "ignore" });
  execFileSync(ffmpeg, [
    "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=2:r=5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4Silent,
  ], { stdio: "ignore" });
  execFileSync(ffmpeg, [
    "-y", "-f", "lavfi", "-i", "sine=frequency=523:duration=1",
    "-c:a", "aac", m4aAudio,
  ], { stdio: "ignore" });
  return { mp4WithAudio, mp4Silent, m4aAudio };
}

beforeEach(() => {
  clearNativeMediaRejectionCacheForTest();
  clearModelMediaUploadCachesForTest();
  clearMediaTranscodeCachesForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Model modality resolution & provider catalog", () => {
  it("resolves audio/video modalities from metadata registry, unwrapping kulo-thinking IDs, and honors user overrides", () => {
    const lookup = (id: string) => {
      if (id === "gemini-4-neon") return { inputModalities: ["text", "image", "audio", "video"] as const };
      if (id === "gpt-6.3-astra") return { inputModalities: ["text", "image", "audio", "video"] as const };
      return undefined;
    };
    const wrappedNeon = `kulo-thinking:${Buffer.from(JSON.stringify(["gemini-4-neon", "high"])).toString("base64url")}`;
    expect(resolveModelInputModalities({
      providerId: "google", modelId: wrappedNeon, api: "google-generative-ai", fallbackInput: ["text", "image"],
      lookupMetadata: (id) => { const r = lookup(id); return r ? { inputModalities: [...r.inputModalities] } : undefined; },
    })).toEqual(["text", "image", "audio", "video"]);

    expect(resolveModelInputModalities({
      providerId: "openai", modelId: "gpt-6.3-astra", api: "openai-responses", fallbackInput: ["text", "image"],
      lookupMetadata: (id) => { const r = lookup(id); return r ? { inputModalities: [...r.inputModalities] } : undefined; },
    })).toEqual(["text", "image", "audio", "video"]);

    expect(resolveModelInputModalities({
      providerId: "api-google", modelId: "gemini-4-neon", api: "google-generative-ai", fallbackInput: ["text", "image"],
      modelConfig: {
        baseUrl: "", apiMode: "openai-responses", defaultModel: "",
        customProviders: [{ id: "api-google", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google-generative-ai", models: [{ id: "gemini-4-neon", modalities: ["text", "image"] }] }],
      },
      lookupMetadata: (id) => { const r = lookup(id); return r ? { inputModalities: [...r.inputModalities] } : undefined; },
    })).toEqual(["text", "image"]);

    const model = makeModel({ id: "gemini-4-neon", provider: "google", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" });
    const item = toProviderModelItem(model, undefined, undefined, () => ({ inputModalities: ["text", "image", "audio", "video"] }));
    expect(item.modalities).toEqual(["text", "image", "audio", "video"]);
  });
});

describe("ffmpeg-static transcode and video fallback helpers", () => {
  it("extracts JPEG keyframes, extracts MP3 audio track, detects silent videos, and transcodes m4a to mp3", async () => {
    const dir = useTempDir("kulo-media-ffmpeg-");
    const { mp4WithAudio, mp4Silent, m4aAudio } = generateMediaFixtures(dir);

    const extracted = await extractVideoFallbackFrames(mp4WithAudio, { cacheKey: "v-av", maxFrames: 3 });
    expect(extracted?.frames.length).toBeGreaterThanOrEqual(2);
    expect(extracted!.frames[0]!.mimeType).toBe("image/jpeg");
    expect(extracted!.frames[0]!.bytes[0]).toBe(0xff);
    expect(extracted!.frames[0]!.bytes[1]).toBe(0xd8);

    const track = await extractVideoAudioTrack(mp4WithAudio, { cacheKey: "v-av" });
    expect(track?.format).toBe("mp3");
    expect(track?.mimeType).toBe("audio/mpeg");
    expect(track!.bytes.byteLength).toBeGreaterThan(200);

    const silentTrack = await extractVideoAudioTrack(mp4Silent, { cacheKey: "v-silent" });
    expect(silentTrack).toBeUndefined();

    const transcoded = await transcodeAudioForModel(m4aAudio, "mp3", { cacheKey: "a-m4a" });
    expect(transcoded?.format).toBe("mp3");
    expect(transcoded!.bytes.byteLength).toBeGreaterThan(200);
  });
});

describe("Gemini & OpenAI Files API uploaders", () => {
  it("uploads via Gemini resumable protocol with header auth, polls ACTIVE, caches, and blocks cross-origin upload URLs", async () => {
    const seenUrls: string[] = [];
    const seenHeaders: Array<Record<string, string>> = [];
    let pollCount = 0;
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
      if (url.endsWith("/upload/v1beta/files")) {
        return new Response("", {
          status: 200,
          headers: { "x-goog-upload-url": "https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=u1" },
        });
      }
      if (url.includes("upload_id=u1")) {
        return Response.json({ file: { name: "files/abc123", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123", mimeType: "video/mp4", state: "PROCESSING" } });
      }
      pollCount++;
      return Response.json({
        name: "files/abc123",
        uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
        mimeType: "video/mp4",
        state: pollCount >= 2 ? "ACTIVE" : "PROCESSING",
      });
    });

    const bytes = Buffer.from("fake-video-bytes");
    const first = await uploadGeminiFile({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "AIzaSecretKey",
      bytes, mimeType: "video/mp4", fileName: "demo.mp4", sha256: createHash("sha256").update(bytes).digest("hex"),
      fetch: mockFetch, pollIntervalMs: 1,
    });
    expect(first.fileUri).toBe("https://generativelanguage.googleapis.com/v1beta/files/abc123");
    expect(seenUrls.every((u) => !u.includes("AIzaSecretKey"))).toBe(true);
    expect(seenHeaders[0]!["x-goog-api-key"]).toBe("AIzaSecretKey");
    expect(pollCount).toBe(2);

    // Cache hit avoids redundant network upload
    const cached = await uploadGeminiFile({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "AIzaSecretKey",
      bytes, mimeType: "video/mp4", fileName: "demo.mp4", sha256: createHash("sha256").update(bytes).digest("hex"),
      fetch: mockFetch, pollIntervalMs: 1,
    });
    expect(cached.fileUri).toBe(first.fileUri);
    expect(seenUrls.length).toBe(4);

    // Reject cross-origin x-goog-upload-url
    const evilFetch: typeof fetch = vi.fn(async () => new Response("", {
      status: 200,
      headers: { "x-goog-upload-url": "https://evil.example/steal" },
    }));
    await expect(uploadGeminiFile({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "AIzaSecretKey",
      bytes: Buffer.from("other-video"), mimeType: "video/mp4", fileName: "evil.mp4", sha256: "b".repeat(64),
      fetch: evilFetch,
    })).rejects.toThrow("来源与已授权地址不一致");
  });

  it("uploads via OpenAI Files API with purpose=user_data and caches by digest", async () => {
    let calls = 0;
    let capturedPurpose = "";
    const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
      calls++;
      const fd = init?.body as FormData;
      capturedPurpose = String(fd.get("purpose"));
      return Response.json({ id: "file-audio-99" });
    });
    const bytes = Buffer.from("big-audio");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const r1 = await uploadOpenAIFile({
      baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", bytes, mimeType: "audio/mpeg", fileName: "clip.mp3", sha256: digest, fetch: mockFetch,
    });
    const r2 = await uploadOpenAIFile({
      baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", bytes, mimeType: "audio/mpeg", fileName: "clip.mp3", sha256: digest, fetch: mockFetch,
    });
    expect(r1.fileId).toBe("file-audio-99");
    expect(r2.fileId).toBe("file-audio-99");
    expect(capturedPurpose).toBe("user_data");
    expect(calls).toBe(1);
  });
});

describe("Native audio & video wire delivery and automatic fallback", () => {
  it("injects native inlineData audio and video for Gemini (google-generative-ai)", async () => {
    const dir = useTempDir("kulo-native-gemini-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const { mp4WithAudio } = generateMediaFixtures(dir);
    const audioAtt = uploads.saveUpload({ bytes: WAV_FIXTURE, name: "voice.wav", mimeType: "audio/wav" });
    const videoAtt = uploads.saveUpload({ bytes: fs.readFileSync(mp4WithAudio), name: "clip.mp4", mimeType: "video/mp4" });

    const neon = makeModel({ id: "gemini-4-neon", provider: "google", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" });
    const { models, payloads } = createCapturingModels(neon, () => makeAssistant(neon, "听到了也看到了"));
    const wrapped = withNativeMediaModels(models, { uploads, getModalities: () => ["text", "image", "audio", "video"] });

    const prep = uploads.buildMultimodalContent("分析这两个文件", [audioAtt, videoAtt]);
    const res = await wrapped.completeSimple(neon, { messages: [{ role: "user", content: prep.content, timestamp: Date.now() }] });
    expect(res.stopReason).toBe("stop");
    expect(payloads).toHaveLength(1);
    const parts = ((payloads[0]!.payload.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    expect(parts.some((p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "audio/wav")).toBe(true);
    expect(parts.some((p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "video/mp4")).toBe(true);
  });

  it("uses Gemini Files API for >15 MiB media and injects fileData", async () => {
    const dir = useTempDir("kulo-native-gemini-files-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const realAudio = uploads.saveUpload({ bytes: WAV_FIXTURE, name: "long.wav", mimeType: "audio/wav" });
    const realLoaded = uploads.getUpload(realAudio.id)!;
    const bigRecord: StoredUploadRecord = { ...realLoaded.record, size: 18 * 1024 * 1024 };
    const bigLoaded: LoadedUpload = { record: bigRecord, filePath: realLoaded.filePath };

    const neon = makeModel({ id: "gemini-4-neon", provider: "google", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" });
    const { models, payloads } = createCapturingModels(neon, () => makeAssistant(neon, "已通过 Files API 解析"));
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/upload/v1beta/files")) {
        return new Response("", { status: 200, headers: { "x-goog-upload-url": "https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=big1" } });
      }
      return Response.json({ file: { name: "files/big1", uri: "https://generativelanguage.googleapis.com/v1beta/files/big1", mimeType: "audio/wav", state: "ACTIVE" } });
    });

    const wrapped = withNativeMediaModels(models, {
      uploads: { getUpload: (id) => (id === realAudio.id ? bigLoaded : null), readUploadBytes: () => WAV_FIXTURE },
      getModalities: () => ["text", "image", "audio", "video"],
      resolveUploadApiKey: () => "AIzaTestKey",
      fetch: mockFetch,
    });
    const prep = uploads.buildMultimodalContent("解析长录音", [realAudio]);
    const res = await wrapped.completeSimple(neon, { messages: [{ role: "user", content: prep.content, timestamp: Date.now() }] });
    expect(res.stopReason).toBe("stop");
    const parts = ((payloads[0]!.payload.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    expect(parts).toContainEqual({ fileData: { mimeType: "audio/wav", fileUri: "https://generativelanguage.googleapis.com/v1beta/files/big1" } });
  });

  it("handles OpenAI Responses (gpt-6.3-astra): native input_audio, video_read without tools, and keyframe+audio fallback when tools exist", async () => {
    const dir = useTempDir("kulo-native-astra-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const { mp4WithAudio } = generateMediaFixtures(dir);
    const audioAtt = uploads.saveUpload({ bytes: WAV_FIXTURE, name: "note.wav", mimeType: "audio/wav" });
    const videoAtt = uploads.saveUpload({ bytes: fs.readFileSync(mp4WithAudio), name: "demo.mp4", mimeType: "video/mp4" });

    const astra = makeModel({ id: "gpt-6.3-astra", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const mockFetch: typeof fetch = vi.fn(async () => Response.json({ id: "file-vid-77" }));

    // 1) No function tools -> audio inline + video via Files API & video_read tool
    const cap1 = createCapturingModels(astra, () => makeAssistant(astra, "native video ok"));
    const w1 = withNativeMediaModels(cap1.models, {
      uploads, getModalities: () => ["text", "image", "audio", "video"], resolveUploadApiKey: () => "sk-live", fetch: mockFetch,
    });
    const prep1 = uploads.buildMultimodalContent("看看视频听听语音", [audioAtt, videoAtt]);
    await w1.completeSimple(astra, { messages: [{ role: "user", content: prep1.content, timestamp: Date.now() }] });
    const p1 = cap1.payloads[0]!.payload;
    const c1 = (p1.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    expect(c1.some((b) => b.type === "input_audio" && String(b.audio_url).startsWith("data:audio/wav;base64,"))).toBe(true);
    expect(c1).toContainEqual({ type: "input_video_reference", execution: "server", file_id: "file-vid-77" });
    expect(p1.tools).toContainEqual({ type: "video_read", execution: "server" });

    // 2) With function tools declared in pi-durable system message -> video falls back to JPEG keyframes + native audio track
    const cap2 = createCapturingModels(astra, () => makeAssistant(astra, "fallback keyframes+audio ok"));
    const w2 = withNativeMediaModels(cap2.models, {
      uploads, getModalities: () => ["text", "image", "audio", "video"], resolveUploadApiKey: () => "sk-live", fetch: mockFetch,
    });
    const prep2 = uploads.buildMultimodalContent("分析这个视频", [videoAtt]);
    await w2.completeSimple(astra, {
      messages: [
        { role: "system", content: "sys", toolsAdded: [{ name: "kulo_dispatch", description: "d", parameters: {} as never }], timestamp: Date.now() },
        { role: "user", content: prep2.content, timestamp: Date.now() },
      ],
    });
    const p2 = cap2.payloads[0]!.payload;
    const c2 = (p2.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    expect(c2.some((b) => b.type === "input_video_reference")).toBe(false);
    expect(c2.some((b) => b.type === "input_image" && String(b.image_url).startsWith("data:image/jpeg;base64,"))).toBe(true);
    expect(c2.some((b) => b.type === "input_audio" && String(b.audio_url).startsWith("data:audio/mpeg;base64,"))).toBe(true);
    expect((p2.tools as Array<{ type?: string }>).some((t) => t.type === "video_read")).toBe(false);
  });

  it("transcodes m4a -> mp3 for non-OpenRouter openai-completions and sends raw m4a/video_url for OpenRouter", async () => {
    const dir = useTempDir("kulo-native-oai-compat-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const { m4aAudio, mp4WithAudio } = generateMediaFixtures(dir);
    const m4aAtt = uploads.saveUpload({ bytes: fs.readFileSync(m4aAudio), name: "memo.m4a", mimeType: "audio/mp4" });
    const mp4Att = uploads.saveUpload({ bytes: fs.readFileSync(mp4WithAudio), name: "clip.mp4", mimeType: "video/mp4" });

    // Non-OpenRouter openai-completions transcodes m4a -> mp3
    const oai = makeModel({ id: "gpt-audio-compat", provider: "api-custom", api: "openai-completions", baseUrl: "https://proxy.example/v1" });
    const cap1 = createCapturingModels(oai, () => makeAssistant(oai, "transcoded ok"));
    const w1 = withNativeMediaModels(cap1.models, { uploads, getModalities: () => ["text", "image", "audio"] });
    const prep1 = uploads.buildMultimodalContent("听一下", [m4aAtt]);
    await w1.completeSimple(oai, { messages: [{ role: "user", content: prep1.content, timestamp: Date.now() }] });
    const m1 = (cap1.payloads[0]!.payload.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    expect(m1.some((p) => p.type === "input_audio" && (p.input_audio as { format?: string }).format === "mp3")).toBe(true);

    // OpenRouter sends raw m4a + video_url
    const orModel = makeModel({ id: "google/gemini-4-neon", provider: "openrouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1" });
    const cap2 = createCapturingModels(orModel, () => makeAssistant(orModel, "openrouter ok"));
    const w2 = withNativeMediaModels(cap2.models, { uploads, getModalities: () => ["text", "image", "audio", "video"] });
    const prep2 = uploads.buildMultimodalContent("看视频听语音", [m4aAtt, mp4Att]);
    await w2.completeSimple(orModel, { messages: [{ role: "user", content: prep2.content, timestamp: Date.now() }] });
    const m2 = (cap2.payloads[0]!.payload.messages as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
    expect(m2.some((p) => p.type === "input_audio" && (p.input_audio as { format?: string }).format === "m4a")).toBe(true);
    expect(m2.some((p) => p.type === "video_url" && String((p.video_url as { url?: string }).url).startsWith("data:video/mp4;base64,"))).toBe(true);
  });

  it("automatically falls back to ASR transcript on runtime 400 media rejection and caches negative capability, but never retries 401/429", async () => {
    const dir = useTempDir("kulo-native-fallback-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const audioAtt = uploads.saveUpload({ bytes: WAV_FIXTURE, name: "voice.wav", mimeType: "audio/wav" });
    const neon = makeModel({ id: "gemini-4-neon", provider: "api-proxy", api: "google-generative-ai", baseUrl: "https://proxy.example/v1beta" });

    const transcribe = vi.fn(async () => "明天上午十点开产品评审会");
    const cap = createCapturingModels(neon, (_payload, _ctx, attempt) => (
      attempt === 0
        ? makeErrorAssistant(neon, "400 Bad Request: Unsupported audio mime type")
        : makeAssistant(neon, "收到：明天上午十点开产品评审会")
    ));
    const wrapped = withNativeMediaModels(cap.models, {
      uploads, getModalities: () => ["text", "image", "audio"], transcribeAudioFallback: transcribe,
    });
    const prep = uploads.buildMultimodalContent("", [audioAtt]);
    const res = await wrapped.completeSimple(neon, { messages: [{ role: "user", content: prep.content, timestamp: Date.now() }] });

    expect(res.stopReason).toBe("stop");
    expect(cap.payloads).toHaveLength(2);
    expect(transcribe).toHaveBeenCalledTimes(1);
    const attempt0Parts = ((cap.payloads[0]!.payload.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    const attempt1Parts = ((cap.payloads[1]!.payload.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    expect(attempt0Parts.some((p) => "inlineData" in p)).toBe(true);
    expect(attempt1Parts.some((p) => "inlineData" in p)).toBe(false);
    expect(JSON.stringify(attempt1Parts)).toContain("明天上午十点开产品评审会");
    // Negative capability is now cached for subsequent transport checks
    expect(resolveNativeAudioTransport(neon, ["text", "audio"], uploads.getUpload(audioAtt.id)!.record)).toBeUndefined();

    // Verify 401/429 never treated as retryable media rejection
    expect(isRetryableMediaRejection("401 Unauthorized: invalid api key")).toBe(false);
    expect(isRetryableMediaRejection("429 Too Many Requests: rate limit exceeded")).toBe(false);
    expect(isRetryableMediaRejection("400 Invalid Argument: unsupported audio format")).toBe(true);
  });

  it("ignores forged attachment markers and enforces authorizeAttachment fail-closed boundary", async () => {
    const dir = useTempDir("kulo-native-auth-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const secretAudio = uploads.saveUpload({ bytes: WAV_FIXTURE, name: "secret.wav", mimeType: "audio/wav" });
    const neon = makeModel({ id: "gemini-4-neon", provider: "google", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" });

    const cap = createCapturingModels(neon, () => makeAssistant(neon, "ok"));
    const wrapped = withNativeMediaModels(cap.models, {
      uploads,
      getModalities: () => ["text", "image", "audio"],
      authorizeAttachment: () => null,
    });
    const prep = uploads.buildMultimodalContent("偷看别的会话语音", [secretAudio]);
    await wrapped.completeSimple(neon, { messages: [{ role: "user", content: prep.content, timestamp: Date.now() }] });
    const parts = ((cap.payloads[0]!.payload.contents as Array<{ parts: Array<Record<string, unknown>> }>)[0]!).parts;
    expect(parts.some((p) => "inlineData" in p)).toBe(false);
  });
});

describe("End-to-end Hub chat pipeline ASR gate for native audio models", () => {
  it("allows sending voice attachments with ASR disabled on audio-capable models and injects raw audio, while still blocking text-only models", async () => {
    const audioModel = makeModel({ id: "gemini-4-neon", provider: "kulo-custom", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta" });
    const textModel = makeModel({ id: "text-only-1", provider: "kulo-custom", api: "openai-responses", baseUrl: "https://api.openai.com/v1" });
    const capturedPayloads: Array<Record<string, unknown>> = [];

    const models = createModels();
    const handleStream = (model: Model<Api>, context: Context, options?: StreamOptions) => {
      const stream = new AssistantMessageEventStream();
      void (async () => {
        const base = buildWirePayloadForModel(model, context);
        const finalPayload = ((await options?.onPayload?.(base, model)) ?? base) as Record<string, unknown>;
        capturedPayloads.push(finalPayload);
        const msg = makeAssistant(model, "原生听到了语音内容");
        stream.push({ type: "start", partial: { ...msg, content: [] } });
        stream.push({ type: "done", reason: "stop", message: msg });
        stream.end(msg);
      })();
      return stream;
    };
    models.setProvider(createProvider({
      id: "kulo-custom",
      name: "Custom",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      auth: { apiKey: { name: "Key", resolve: async () => ({ auth: { apiKey: "test-key" } }) } },
      models: [audioModel, textModel],
      api: { stream: handleStream, streamSimple: handleStream },
    }));

    const { hub } = await createHubFixture({
      models,
      provider: "kulo-custom",
      modelId: "gemini-4-neon",
      config: {
        model: {
          defaultProvider: "kulo-custom",
          defaultModel: "gemini-4-neon",
          customProviders: [{
            id: "kulo-custom",
            name: "Custom",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
            api: "google-generative-ai",
            models: [
              { id: "gemini-4-neon", modalities: ["text", "image", "audio", "video"] },
              { id: "text-only-1", modalities: ["text", "image"] },
            ],
          }],
        },
      },
    });

    await hub.voice.configure({ expectedRevision: 0, asr: { enabled: false } });
    expect((await hub.voice.snapshot()).asr.enabled).toBe(false);
    const voiceAtt = hub.uploads.saveUpload({ bytes: WAV_FIXTURE, name: "voice.wav", mimeType: "audio/wav", presentation: "voice", ownerId: hub.envManager.localEnvId });

    // Audio-capable model succeeds with ASR disabled and receives raw inlineData audio
    await sendAndWait(hub, "", { attachments: [voiceAtt] });
    const rootView = await hub.getTopicView("root");
    expect(rootView.messages.some((m) => m.role === "assistant" && m.text.includes("原生听到了语音内容"))).toBe(true);
    expect(capturedPayloads.length).toBeGreaterThanOrEqual(1);
    const lastContents = capturedPayloads.at(-1)!.contents as Array<{ parts: Array<Record<string, unknown>> }>;
    expect(lastContents.some((c) => c.parts.some((p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "audio/wav"))).toBe(true);

    // Non-audio topic still enforces voice_asr_disabled
    const textTopic = await hub.createTopic("Text Only");
    await hub.patchTopic(textTopic.id, {
      expectedConversationId: textTopic.conversationId,
      expectedAssistantRevision: textTopic.assistantRevision ?? 0,
      assistant: { defaultProvider: "kulo-custom", defaultModel: "text-only-1", thinkingLevel: "off" },
    });
    const voiceAtt2 = hub.uploads.saveUpload({ bytes: WAV_FIXTURE, name: "voice2.wav", mimeType: "audio/wav", presentation: "voice", ownerId: hub.envManager.localEnvId });
    await expect(hub.sendUserMessage("", { topicId: textTopic.id, attachments: [voiceAtt2] })).rejects.toMatchObject({ code: "voice_asr_disabled" });
  });

  it("falls back to Hub ASR automatically when an audio-capable model rejects raw audio at runtime", async () => {
    const flakyModel = makeModel({ id: "gemini-4-flaky", provider: "kulo-flaky", api: "google-generative-ai", baseUrl: "https://flaky.example/v1beta" });
    const capturedPayloads: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const models = createModels();
    const handleStream = (model: Model<Api>, context: Context, options?: StreamOptions) => {
      const stream = new AssistantMessageEventStream();
      void (async () => {
        const base = buildWirePayloadForModel(model, context);
        const finalPayload = ((await options?.onPayload?.(base, model)) ?? base) as Record<string, unknown>;
        capturedPayloads.push(finalPayload);
        const idx = callCount++;
        const msg = idx === 0
          ? makeErrorAssistant(model, "400 Bad Request: unsupported audio inlineData")
          : makeAssistant(model, "回退后收到：帮我定明早八点闹钟");
        if (msg.stopReason === "error") {
          stream.push({ type: "error", reason: "error", error: msg });
        } else {
          stream.push({ type: "start", partial: { ...msg, content: [] } });
          stream.push({ type: "done", reason: "stop", message: msg });
        }
        stream.end(msg);
      })();
      return stream;
    };
    models.setProvider(createProvider({
      id: "kulo-flaky",
      name: "Flaky",
      baseUrl: "https://flaky.example/v1beta",
      auth: { apiKey: { name: "Key", resolve: async () => ({ auth: { apiKey: "test-key" } }) } },
      models: [flakyModel],
      api: { stream: handleStream, streamSimple: handleStream },
    }));

    const transcribe = vi.fn(async () => "帮我定明早八点闹钟");
    const { hub } = await createHubFixture({
      models,
      provider: "kulo-flaky",
      modelId: "gemini-4-flaky",
      hubInit: {
        voiceAsr: {
          status: () => ({ state: "ready", available: true }),
          prepare: async () => {},
          transcribe,
          close: () => {},
        },
      },
      config: {
        model: {
          defaultProvider: "kulo-flaky",
          defaultModel: "gemini-4-flaky",
          customProviders: [{
            id: "kulo-flaky",
            name: "Flaky",
            baseUrl: "https://flaky.example/v1beta",
            api: "google-generative-ai",
            models: [{ id: "gemini-4-flaky", modalities: ["text", "image", "audio"] }],
          }],
        },
      },
    });

    const voiceAtt = hub.uploads.saveUpload({ bytes: WAV_FIXTURE, name: "alarm.wav", mimeType: "audio/wav", presentation: "voice", ownerId: hub.envManager.localEnvId });
    await sendAndWait(hub, "", { attachments: [voiceAtt] });
    const rootView = await hub.getTopicView("root");
    expect(rootView.messages.some((m) => m.role === "assistant" && m.text.includes("回退后收到：帮我定明早八点闹钟"))).toBe(true);
    expect(capturedPayloads.length).toBeGreaterThanOrEqual(2);
    const firstHasInlineAudio = (capturedPayloads[0]!.contents as Array<{ parts: Array<Record<string, unknown>> }>)
      .some((c) => c.parts.some((p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "audio/wav"));
    const secondHasInlineAudio = (capturedPayloads[1]!.contents as Array<{ parts: Array<Record<string, unknown>> }>)
      .some((c) => c.parts.some((p) => (p.inlineData as { mimeType?: string } | undefined)?.mimeType === "audio/wav"));
    expect(firstHasInlineAudio).toBe(true);
    expect(secondHasInlineAudio).toBe(false);
    expect(JSON.stringify(capturedPayloads[1])).toContain("帮我定明早八点闹钟");
    expect(transcribe).toHaveBeenCalled();
    expect(hub.uploads.getUpload(voiceAtt.id)?.record.transcript?.text).toBe("帮我定明早八点闹钟");
  });
});

describe("External ACP native audio & Main Brain video fallback", () => {
  it("propagates audioInput capability hint cleanly without breaking v0.2.0 wire compat when absent", () => {
    const withAudio = buildAcpCapabilityHints("antigravity", { promptCapabilities: { image: true, audio: true }, mcpCapabilities: { http: true } });
    expect(withAudio.audioInput).toBe(true);
    const withoutAudio = buildAcpCapabilityHints("claude-code", { promptCapabilities: { image: true }, mcpCapabilities: { http: true } });
    expect(Object.hasOwn(withoutAudio, "audioInput")).toBe(false);

    const det = {
      kind: "antigravity" as const, installed: true, authenticated: true, models: [],
      capabilities: { collaboration: true, models: true, permissions: true, cancel: true, resume: true, terminalEvidence: "native" as const },
    };
    setWireHints(det, withAudio);
    expect(isExternalAgentResponse({ type: "detection", detection: det })).toBe(true);
    expect(det.capabilityHints?.audioInput).toBe(true);
  });

  it("builds ACP audio prompt blocks safely and rejects symlinks/path traversal", () => {
    const dir = useTempDir("kulo-acp-audio-");
    const inputsDir = path.join(dir, "inputs");
    fs.mkdirSync(inputsDir, { recursive: true });
    const wavPath = path.join(inputsDir, "clip.wav");
    fs.writeFileSync(wavPath, WAV_FIXTURE);
    const outsidePath = path.join(dir, "outside.wav");
    fs.writeFileSync(outsidePath, WAV_FIXTURE);
    const symPath = path.join(inputsDir, "link.wav");
    fs.symlinkSync(outsidePath, symPath);

    const sha = createHash("sha256").update(WAV_FIXTURE).digest("hex");
    const skipped: string[] = [];
    const blocks = buildAcpPromptBlocks({
      promptText: "听一下",
      supportsImage: true,
      supportsAudio: true,
      expectedInputsDir: inputsDir,
      attachments: [
        { id: "a1", name: "clip.wav", mimeType: "audio/wav", path: wavPath, size: WAV_FIXTURE.byteLength, sha256: sha },
        { id: "a2", name: "link.wav", mimeType: "audio/wav", path: symPath, size: WAV_FIXTURE.byteLength, sha256: sha },
      ],
      onSkip: (r) => skipped.push(r),
    });
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toEqual({ type: "audio", mimeType: "audio/wav", data: WAV_FIXTURE.toString("base64") });
    expect(skipped.some((s) => s.includes("symlinks"))).toBe(true);

    // When supportsAudio is false, audio blocks are omitted
    const noAudioBlocks = buildAcpPromptBlocks({
      promptText: "听一下", supportsImage: true, supportsAudio: false, expectedInputsDir: inputsDir,
      attachments: [{ id: "a1", name: "clip.wav", mimeType: "audio/wav", path: wavPath, size: WAV_FIXTURE.byteLength, sha256: sha }],
    });
    expect(noAudioBlocks).toHaveLength(1);
  });

  it("selects inline audio and formats Main Brain prompt context for native audio and video keyframe+audio fallback", () => {
    const dir = useTempDir("kulo-mb-media-ctx-");
    const uploads = new KuloUploadStore(path.join(dir, "uploads"));
    const { mp4WithAudio } = generateMediaFixtures(dir);
    const aud = uploads.saveUpload({ bytes: WAV_FIXTURE, name: "voice.wav", mimeType: "audio/wav", presentation: "voice" });
    const vid = uploads.saveUpload({ bytes: fs.readFileSync(mp4WithAudio), name: "demo.mp4", mimeType: "video/mp4" });

    expect(selectMainBrainInlineAudioIds(uploads, [aud.id]).eligibleIds).toEqual([aud.id]);

    const ctx = buildMainBrainAttachmentPromptContext({
      uploads,
      attachmentIds: [aud.id, vid.id],
      materializedImageIds: new Set([aud.id, `${vid.id}:frame:0:00`, `${vid.id}:frame:0:01`, `${vid.id}:audio`]),
      materializedAttachments: [
        { id: aud.id, name: "voice.wav", mimeType: "audio/wav", path: "/tmp/a.wav" },
        { id: `${vid.id}:frame:0:00`, name: "demo.mp4#0:00.jpg", mimeType: "image/jpeg", path: "/tmp/f1.jpg" },
        { id: `${vid.id}:frame:0:01`, name: "demo.mp4#0:01.jpg", mimeType: "image/jpeg", path: "/tmp/f2.jpg" },
        { id: `${vid.id}:audio`, name: "demo.mp4.mp3", mimeType: "audio/mpeg", path: "/tmp/va.mp3" },
      ],
    });
    expect(ctx).toContain("已附带原生音频输入");
    expect(ctx).not.toContain("无语音转写");
    expect(ctx).toContain("已回退为 2 帧关键画面（时间点：0:00、0:01）并附带视频原声音频轨");

    const multiAudCtx = buildMainBrainAttachmentPromptContext({
      attachmentIds: ["a1", "a2"],
      fallbackAttachments: [
        { id: "a1", name: "first.wav", kind: "audio", mimeType: "audio/wav", size: 120, url: "/u/a1", transcript: { status: "done", text: "TRANSCRIPT_1" } },
        { id: "a2", name: "second.wav", kind: "audio", mimeType: "audio/wav", size: 140, url: "/u/a2" },
      ],
      modelContent: [{
        type: "text",
        text: "<!--kulo-attachment-context-->\n<audio_transcript>\nTRANSCRIPT_1\n</audio_transcript>\n<audio_transcript>\nTRANSCRIPT_2\n</audio_transcript>",
      }],
    });
    expect(multiAudCtx).toContain('<audio_transcript id="a1">\nTRANSCRIPT_1\n</audio_transcript>');
    expect(multiAudCtx).toContain('<audio_transcript id="a2">\nTRANSCRIPT_2\n</audio_transcript>');
  });
});
