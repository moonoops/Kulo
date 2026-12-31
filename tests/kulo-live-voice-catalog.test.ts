import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  GPT_LIVE_VOICES, STATIC_GEMINI_LIVE_PREVIEW_VOICES, STATIC_GPT_LIVE_PREVIEW_VOICES, defaultVoicesForAdapter,
  getLiveModelAdaptation, hasStaticLiveVoicePreview, isAdaptedLiveModel,
  liveVoiceCatalogForModel, openAiLiveVoiceWireValue,
} from "@kulo/protocol";
import { createScriptedModels } from "./helpers/hub-harness.js";
import { FileCredentialStore } from "../packages/hub/src/providers.js";
import { readStaticLiveVoicePreview } from "../packages/hub/src/voice-call-preview.js";
import { KuloVoiceService } from "../packages/hub/src/voice-service.js";

describe("Live voice catalog, model adaptation, custom voices, and previews", () => {
  it("distinguishes adapted vs unadapted Live models accurately", () => {
    expect(getLiveModelAdaptation("openai-realtime", "gpt-live-1.2")).toEqual({
      adapted: true, provider: "openai", voiceMode: "catalog", supportsCustomVoice: true, previewPack: "gpt-live",
    });
    expect(isAdaptedLiveModel("openai-realtime", "gpt-live-1.1")).toBe(true);
    expect(isAdaptedLiveModel("openai-realtime", "gpt-live-1")).toBe(true);
    expect(isAdaptedLiveModel("openai-realtime", "gpt-realtime-2.1")).toBe(false);
    expect(isAdaptedLiveModel("openai-realtime", "gpt-4o-realtime-preview")).toBe(false);

    expect(getLiveModelAdaptation("gemini-live", "gemini-2.5-flash-native-audio-preview-12-2025")).toEqual({
      adapted: true, provider: "gemini", voiceMode: "catalog", supportsCustomVoice: false, previewPack: "gemini-live",
    });
    expect(isAdaptedLiveModel("gemini-live", "gemini-live-duplex-1")).toBe(true);
    expect(isAdaptedLiveModel("gemini-live", "gemini-4-live-translate")).toBe(false);
    expect(getLiveModelAdaptation("vertex-live", "gemini-3.8-live")).toEqual({
      adapted: true, provider: "vertex", voiceMode: "catalog", supportsCustomVoice: false, previewPack: "gemini-live",
    });
    expect(isAdaptedLiveModel("gemini-tts", "gemini-3.8-flash-tts")).toBe(false);

    expect(getLiveModelAdaptation("minicpmo-realtime", "MiniCPM-o-5.5")).toEqual({
      adapted: true, provider: "minicpmo", voiceMode: "simple", supportsCustomVoice: false,
    });
  });

  it("exposes all 40 official gpt-live-1.2 voices with gender metadata and ships all 80 static MP3 clips", () => {
    const catalog = liveVoiceCatalogForModel("openai-realtime", "gpt-live-1.2");
    expect(catalog).toHaveLength(40);
    expect(GPT_LIVE_VOICES.filter((v) => v.gender === "female")).toHaveLength(21);
    expect(GPT_LIVE_VOICES.filter((v) => v.gender === "male")).toHaveLength(19);
    expect(defaultVoicesForAdapter("openai-realtime", "gpt-live-1.2")[0]).toBe("marin");
    expect(defaultVoicesForAdapter("openai-realtime", "gpt-live-1.2")).toEqual(expect.arrayContaining(["bailin", "tanyang", "cedar", "vesper"]));
    expect(defaultVoicesForAdapter("openai-realtime", "gpt-live-1.1")).not.toContain("bailin");

    for (const voice of STATIC_GPT_LIVE_PREVIEW_VOICES) {
      expect(hasStaticLiveVoicePreview("openai-realtime", "gpt-live-1.2", voice)).toBe(true);
      const zh = readStaticLiveVoicePreview("gpt-live", "zh", voice);
      const en = readStaticLiveVoicePreview("gpt-live", "en", voice);
      expect(zh?.mimeType, `missing zh clip for ${voice}`).toBe("audio/mpeg");
      expect(zh?.bytes.length ?? 0).toBeGreaterThan(2048);
      expect(en?.mimeType, `missing en clip for ${voice}`).toBe("audio/mpeg");
      expect(en?.bytes.length ?? 0).toBeGreaterThan(2048);
    }
    expect(readStaticLiveVoicePreview("gpt-live", "zh", "../etc/passwd")).toBeUndefined();
    expect(readStaticLiveVoicePreview("other", "zh", "marin")).toBeUndefined();
  });

  it("exposes Gemini Live, Vertex Live, and Gemini TTS voice catalogs and ships all 66 static MP3 clips", () => {
    const live1 = liveVoiceCatalogForModel("gemini-live", "gemini-live-1");
    expect(live1).toHaveLength(33);
    expect(live1[0]?.id).toBe("Aoede");
    expect(live1.map((v) => v.id)).toEqual(expect.arrayContaining(["Fola", "zh-cn-techagent-1", "zh-cn-concierge-1", "Kore"]));

    const duplex = liveVoiceCatalogForModel("gemini-live", "gemini-live-duplex-1");
    expect(duplex).toHaveLength(33);
    expect(duplex[0]?.id).toBe("Fola");

    expect(liveVoiceCatalogForModel("gemini-live", "gemini-4-live")).toHaveLength(33);
    expect(liveVoiceCatalogForModel("gemini-live", "gemini-3.8-live")).toHaveLength(33);
    expect(liveVoiceCatalogForModel("gemini-live", "gemini-3.1-flash-live-preview")).toHaveLength(30);
    expect(liveVoiceCatalogForModel("gemini-live", "gemini-2.5-flash-native-audio-preview-12-2025")).toHaveLength(30);
    expect(liveVoiceCatalogForModel("vertex-live", "gemini-3.8-live")).toHaveLength(30);

    const tts38 = liveVoiceCatalogForModel("gemini-tts", "gemini-3.8-flash-tts");
    expect(tts38).toHaveLength(33);
    expect(tts38[0]?.id).toBe("Kore");
    expect(defaultVoicesForAdapter("gemini-tts", "gemini-3.8-flash-tts")).toHaveLength(33);
    expect(liveVoiceCatalogForModel("gemini-tts", "gemini-2.5-flash-preview-tts")).toHaveLength(30);

    expect(STATIC_GEMINI_LIVE_PREVIEW_VOICES.size).toBe(33);
    for (const voice of STATIC_GEMINI_LIVE_PREVIEW_VOICES) {
      expect(hasStaticLiveVoicePreview("gemini-live", "gemini-live-1", voice)).toBe(true);
      expect(hasStaticLiveVoicePreview("vertex-live", "gemini-3.8-live", voice)).toBe(true);
      expect(hasStaticLiveVoicePreview("gemini-tts", "gemini-3.8-flash-tts", voice)).toBe(true);
      const zh = readStaticLiveVoicePreview("gemini-live", "zh", voice);
      const en = readStaticLiveVoicePreview("gemini-live", "en", voice);
      expect(zh?.mimeType, `missing gemini zh clip for ${voice}`).toBe("audio/mpeg");
      expect(zh?.bytes.length ?? 0).toBeGreaterThan(2048);
      expect(en?.mimeType, `missing gemini en clip for ${voice}`).toBe("audio/mpeg");
      expect(en?.bytes.length ?? 0).toBeGreaterThan(2048);
    }
    expect(readStaticLiveVoicePreview("gemini-live", "zh", "../etc/passwd")).toBeUndefined();
  });

  it("serializes OpenAI custom voice IDs as { id } objects and built-in voices as strings", () => {
    expect(openAiLiveVoiceWireValue("marin")).toBe("marin");
    expect(openAiLiveVoiceWireValue("bailin")).toBe("bailin");
    expect(openAiLiveVoiceWireValue("voice_abc123")).toEqual({ id: "voice_abc123" });
    expect(openAiLiveVoiceWireValue("  voice_support-1  ")).toEqual({ id: "voice_support-1" });
  });

  it("serves static previews without credentials, live-previews custom OpenAI voices, and rejects unsupported capabilities", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-live-preview-"));
    const { models, providerId, modelId } = createScriptedModels({ provider: "voice-test", modelId: "test" });
    const harness = await Harness.open(await openNodeSqliteStorage(path.join(dir, "state.sqlite")), { models, registry: createRegistry() }, BG);
    await harness.root(BG, { agent: { model: { provider: providerId, modelId } } });
    try {
      const creds = new FileCredentialStore(path.join(dir, "creds.json"));
      const previewLiveVoice = vi.fn(async () => ({
        bytes: Buffer.from("RIFF....WAVEfmt "), mimeType: "audio/wav" as const, cached: false, source: "live" as const,
      }));
      const svc = new KuloVoiceService({
        harness, credentials: creds, stateDir: dir,
        asr: { status: () => ({ status: "ready" }), prepare: async () => undefined, transcribe: async () => "ok", close: () => undefined },
        resolveModel: async (pid, mid) => {
          if (pid === "api-openai" && mid === "gpt-live-1.2") {
            return { baseUrl: "https://api.openai.com/v1", apiKey: "sk-test-key", protocolAdapter: "openai-realtime", preset: "openai" };
          }
          if (pid === "api-gemini" && mid === "gemini-live-1") {
            return { baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "gk-test", protocolAdapter: "gemini-live", preset: "google" };
          }
          return undefined;
        },
        previewLiveVoice,
      });

      // Built-in static clips succeed without any saved config or API call (OpenAI, Gemini Live, Vertex Live, Gemini TTS)
      const staticClip = await svc.previewCallVoice({ provider: "openai", modelId: "gpt-live-1.2", voice: "bailin", lang: "zh" });
      expect(staticClip.source).toBe("static");
      expect(staticClip.mimeType).toBe("audio/mpeg");
      const geminiLiveClip = await svc.previewCallVoice({ provider: "gemini", modelId: "gemini-live-1", voice: "Kore", lang: "zh" });
      expect(geminiLiveClip.source).toBe("static");
      expect(geminiLiveClip.mimeType).toBe("audio/mpeg");
      const geminiDuplexClip = await svc.previewCallVoice({ provider: "gemini", modelId: "gemini-live-duplex-1", voice: "Fola", lang: "en" });
      expect(geminiDuplexClip.source).toBe("static");
      const vertexLiveClip = await svc.previewCallVoice({ provider: "vertex", modelId: "gemini-3.8-live", voice: "Aoede", lang: "zh" });
      expect(vertexLiveClip.source).toBe("static");
      const geminiTtsClip = await svc.previewCallVoice({ modelId: "gemini-3.8-flash-tts", voice: "zh-cn-techagent-1", lang: "zh" });
      expect(geminiTtsClip.source).toBe("static");
      expect(geminiTtsClip.mimeType).toBe("audio/mpeg");
      expect(previewLiveVoice).not.toHaveBeenCalled();

      // Custom voice on OpenAI invokes live preview hook with resolved API key
      const customClip = await svc.previewCallVoice({ providerId: "api-openai", modelId: "gpt-live-1.2", voice: "voice_custom42", lang: "en" });
      expect(customClip.source).toBe("live");
      expect(customClip.mimeType).toBe("audio/wav");
      expect(previewLiveVoice).toHaveBeenCalledWith(expect.objectContaining({
        modelId: "gpt-live-1.2", voice: "voice_custom42", lang: "en", apiKey: "sk-test-key",
      }));

      // Custom voice preview rejected on Gemini Live (unsupported capability)
      await expect(svc.previewCallVoice({
        providerId: "api-gemini", modelId: "gemini-live-1", voice: "voice_custom42", lang: "zh",
      })).rejects.toMatchObject({ code: "voice_live_preview_unsupported" });

      // Unadapted model rejected in preview and configure
      await expect(svc.previewCallVoice({
        provider: "openai", modelId: "gpt-realtime-2.1", voice: "marin", lang: "zh",
      })).rejects.toMatchObject({ code: "voice_live_unsupported_model" });
      await expect(svc.configure({
        expectedRevision: 0,
        call: { enabled: true, provider: "gemini", providerId: "api-gemini", modelId: "gemini-live-1", voice: "voice_custom42" },
      })).rejects.toMatchObject({ code: "voice_live_custom_voice_unsupported" });

      svc.close();
    } finally {
      await harness.close(BG);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
