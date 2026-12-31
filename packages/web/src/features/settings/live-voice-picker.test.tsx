import { isValidElement } from "react";
import { Button, Select, Tabs, TextField } from "@heroui/react";
import type { KuloSettingsView, ProviderCatalogItem, VoiceSnapshot } from "@kulo/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as rh from "../../../test/helpers/react-harness";
import { buildConfiguredModelsForPurpose } from "./settings-helpers";
import { LiveVoicePicker, formatLiveVoiceTriggerText } from "./live-voice-picker";
import { VoiceSettingsFields, createVoiceSettingsEditor } from "./voice-module";

void isValidElement;
const scoped = vi.hoisted(() => ({ current: undefined as ReturnType<typeof rh.createScopedReactHarness> | undefined }));
vi.mock("react", async (orig) => {
  const { createScopedReactHarness } = await import("../../../test/helpers/react-harness");
  scoped.current ??= createScopedReactHarness();
  return scoped.current.mockReact(await orig<typeof import("react")>());
});

afterEach(() => {
  scoped.current?.reset();
});

describe("Live voice picker & adapted model gating", () => {
  it("formats readable bilingual labels for built-in, custom, and simple voices", () => {
    expect(formatLiveVoiceTriggerText("openai-realtime", "gpt-live-1.2", "bailin", true)).toBe("Bailin · 普通话 · 女");
    expect(formatLiveVoiceTriggerText("openai-realtime", "gpt-live-1.2", "tanyang", false)).toBe("Tanyang · Mandarin Chinese · Male");
    expect(formatLiveVoiceTriggerText("openai-realtime", "gpt-live-1.2", "voice_my_123", true)).toBe("自定义 · voice_my_123");
    expect(formatLiveVoiceTriggerText("minicpmo-realtime", "MiniCPM-o-5.5", "zh", true)).toBe("中文默认 (zh)");
  });

  it("merges full 40 gpt-live-1.2 voices even when saved config has stale 9 voices, and marks unadapted models disabled", () => {
    const mv = {
      baseUrl: "https://api.openai.com/v1", apiMode: "openai-responses", defaultModel: "gpt-5",
      customProviders: [{
        id: "api-openai", name: "OpenAI", preset: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1",
        models: [
          { id: "gpt-4o-realtime-preview", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },
          { id: "gpt-live-1.2", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin", "quartz"] },
        ],
      }],
    } as unknown as KuloSettingsView["blocks"]["model"]["value"];
    const providers = [{ id: "api-openai", name: "OpenAI", authenticated: true, models: [] }] as unknown as ProviderCatalogItem[];

    const liveModels = buildConfiguredModelsForPurpose(mv, providers, "live");
    expect(liveModels.map((m) => m.modelId)).toEqual(["gpt-live-1.2", "gpt-4o-realtime-preview"]);
    expect(liveModels[0]!.liveAdaptation?.adapted).toBe(true);
    expect(liveModels[0]!.voices).toHaveLength(40);
    expect(liveModels[1]!.liveAdaptation?.adapted).toBe(false);

    const snap: VoiceSnapshot = {
      revision: 1,
      asr: { enabled: true, status: "ready" },
      tts: { enabled: false, modelId: "", voice: "", speed: "normal", hasCredential: false },
      call: { enabled: true, provider: "openai", providerId: "api-openai", modelId: "gpt-live-1.2", voice: "bailin", hasCredential: true, status: "ready" },
    };
    const ed = createVoiceSettingsEditor(snap);
    const tree = scoped.current!.renderTree(
      <VoiceSettingsFields
        snapshot={snap}
        draft={ed.draft}
        ttsModels={[]}
        liveModels={liveModels}
        onChange={() => undefined}
        onToggle={() => undefined}
      />,
      (fn) => fn === VoiceSettingsFields || fn.name === "SelectField" || fn.name === "LiveVoicePicker",
    );
    const selects = rh.findElements(tree, Select);
    const liveSelect = selects.find((s) => (s.props as { disabledKeys?: string[] }).disabledKeys?.includes("api-openai::gpt-4o-realtime-preview"));
    expect(liveSelect).toBeTruthy();
    expect(rh.visibleText(tree)).toContain("暂未适配");
  });

  it("exposes Female/Male/Custom tabs for OpenAI GPT-Live and hides Custom tab for Gemini Live", () => {
    const oaiTree = scoped.current!.renderTree(
      <LiveVoicePicker
        label="通话音色"
        placeholder="未选择"
        provider="openai"
        adapter="openai-realtime"
        modelId="gpt-live-1.2"
        voice="bailin"
        onChange={() => undefined}
      />,
      (fn) => fn === LiveVoicePicker,
    );
    const oaiTabs = rh.findElements(oaiTree, Tabs.Tab).map((el) => (el.props as { id: string }).id);
    expect(oaiTabs).toEqual(["female", "male", "custom"]);
    expect(rh.findElements(oaiTree, TextField)).toHaveLength(1);

    scoped.current!.reset();
    const gemTree = scoped.current!.renderTree(
      <LiveVoicePicker
        label="通话音色"
        placeholder="未选择"
        provider="gemini"
        adapter="gemini-live"
        modelId="gemini-live-1"
        voice="Kore"
        onChange={() => undefined}
      />,
      (fn) => fn === LiveVoicePicker,
    );
    const gemTabs = rh.findElements(gemTree, Tabs.Tab).map((el) => (el.props as { id: string }).id);
    expect(gemTabs).toEqual(["female", "male"]);
    expect(rh.findElements(gemTree, TextField)).toHaveLength(0);
    const gemPreviewBtns = rh.findElements(gemTree, Button).filter((el) =>
      String((el.props as { "aria-label"?: string })["aria-label"] ?? "").includes("试听"),
    );
    expect(gemPreviewBtns.length).toBeGreaterThanOrEqual(16);
  });

  it("uses LiveVoicePicker with Female/Male tabs and static previews for Gemini TTS models", () => {
    const mv = {
      baseUrl: "https://generativelanguage.googleapis.com", apiMode: "google-generative-ai", defaultModel: "gemini-2.5-pro",
      customProviders: [{
        id: "api-google", name: "Google Gemini", preset: "google", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com",
        models: [
          { id: "gemini-3.8-flash-tts", purpose: "tts", protocolAdapter: "gemini-tts", voices: ["Kore", "Aoede"] },
        ],
      }],
    } as unknown as KuloSettingsView["blocks"]["model"]["value"];
    const providers = [{ id: "api-google", name: "Google Gemini", authenticated: true, models: [] }] as unknown as ProviderCatalogItem[];

    const ttsModels = buildConfiguredModelsForPurpose(mv, providers, "tts");
    expect(ttsModels).toHaveLength(1);
    expect(ttsModels[0]!.voices).toHaveLength(33);

    const snap: VoiceSnapshot = {
      revision: 1,
      asr: { enabled: true, status: "ready" },
      tts: { enabled: true, provider: "gemini", providerId: "api-google", modelId: "gemini-3.8-flash-tts", voice: "Kore", speed: "normal", hasCredential: true },
      call: { enabled: false, modelId: "", voice: "", hasCredential: false, status: "unverified" },
    };
    const ed = createVoiceSettingsEditor(snap);
    const tree = scoped.current!.renderTree(
      <VoiceSettingsFields
        snapshot={snap}
        draft={ed.draft}
        ttsModels={ttsModels}
        liveModels={[]}
        onChange={() => undefined}
        onToggle={() => undefined}
      />,
      (fn) => fn === VoiceSettingsFields,
    );
    const pickers = rh.findElements(tree, LiveVoicePicker);
    const ttsPicker = pickers.find((p) => (p.props as { adapter?: string }).adapter === "gemini-tts");
    expect(ttsPicker).toBeTruthy();

    scoped.current!.reset();
    const ttsTree = scoped.current!.renderTree(
      <LiveVoicePicker
        label="合成音色"
        placeholder="未选择"
        providerId="api-google"
        adapter="gemini-tts"
        modelId="gemini-3.8-flash-tts"
        voice="Kore"
        onChange={() => undefined}
      />,
      (fn) => fn === LiveVoicePicker,
    );
    const tabs = rh.findElements(ttsTree, Tabs.Tab).map((el) => (el.props as { id: string }).id);
    expect(tabs).toEqual(["female", "male"]);
    const previewBtns = rh.findElements(ttsTree, Button).filter((el) =>
      String((el.props as { "aria-label"?: string })["aria-label"] ?? "").includes("试听"),
    );
    expect(previewBtns.length).toBeGreaterThanOrEqual(16);
  });
});
