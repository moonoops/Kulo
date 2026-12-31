import { act, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { KuloSettingsView, ProviderCatalogItem, VoiceSnapshot } from "@kulo/protocol";
import { createDomHarness } from "../../../test/helpers/dom-harness";
import * as voiceCtx from "../voice/voice-context";
import * as provHook from "./use-provider-catalog";
import { VoiceModule } from "./voice-module";

const dom = createDomHarness();

beforeAll(async () => { await dom.setup(); });
afterEach(async () => {
  vi.restoreAllMocks();
  await dom.cleanup();
});
afterAll(() => { dom.teardown(); });

describe("VoiceModule live model switching in real React DOM", () => {
  it("switches from gpt-live-1.2 to gemini-live-1 and MiniCPM-o-5.5 without maximum update depth errors", async () => {
    const settings = {
      blocks: {
        model: {
          revision: 1,
          hasApiKey: false,
          value: {
            baseUrl: "https://api.openai.com/v1", apiMode: "openai-responses", defaultModel: "gpt-5",
            customProviders: [
              {
                id: "api-openai", name: "OpenAI", preset: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1",
                models: [
                  { id: "gpt-4o-realtime-preview", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin"] },
                  { id: "gpt-live-1.2", purpose: "live", protocolAdapter: "openai-realtime", voices: ["marin", "quartz"] },
                ],
              },
              {
                id: "api-gemini", name: "Google Gemini", preset: "google", api: "google-generative-ai", baseUrl: "https://generativelanguage.googleapis.com/v1beta",
                models: [
                  { id: "gemini-live-1", purpose: "live", protocolAdapter: "gemini-live", voices: ["Kore", "Puck"] },
                  { id: "gemini-4-live-translate", purpose: "live", protocolAdapter: "gemini-live", voices: ["Kore"] },
                ],
              },
              {
                id: "api-minicpmo", name: "MiniCPM-o", preset: "minicpmo", api: "openai-completions", baseUrl: "https://api.modelbest.example/v1",
                models: [
                  { id: "MiniCPM-o-5.5", purpose: "live", protocolAdapter: "minicpmo-realtime", voices: ["zh", "en"] },
                ],
              },
            ],
          },
        },
      },
    } as unknown as KuloSettingsView;
    const providers = [
      { id: "api-openai", name: "OpenAI", authenticated: true, models: [] },
      { id: "api-gemini", name: "Google Gemini", authenticated: true, models: [] },
      { id: "api-minicpmo", name: "MiniCPM-o", authenticated: true, models: [] },
    ] as unknown as ProviderCatalogItem[];
    vi.spyOn(provHook, "useProviderCatalog").mockReturnValue({
      providers, loading: false, error: null, refresh: async () => providers,
    } as unknown as ReturnType<typeof provHook.useProviderCatalog>);
    const snap: VoiceSnapshot = {
      revision: 1,
      asr: { enabled: true, status: "ready" },
      tts: { enabled: false, modelId: "", voice: "", speed: "normal", hasCredential: false },
      call: { enabled: true, provider: "openai", providerId: "api-openai", modelId: "gpt-live-1.2", voice: "bailin", hasCredential: true, status: "ready" },
    };
    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue({
      snapshot: snap, connected: true, clientId: "c1", loading: false, error: null,
      recordingActive: false, setRecordingActive: vi.fn(), refresh: vi.fn(), save: vi.fn(), prepare: vi.fn(), probe: vi.fn(),
      call: { active: false, start: vi.fn(), expand: vi.fn() },
    } as unknown as voiceCtx.VoiceWorkspace);

    function Harness() {
      const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
      const mark = (k: string) => (v: boolean) => setDirtyMap((c) => (!!c[k] === v ? c : { ...c, [k]: v }));
      return (
        <div data-dirty={String(Boolean(dirtyMap.voice))}>
          <VoiceModule connected settings={settings} onDirtyChange={mark("voice")} />
        </div>
      );
    }

    await dom.mount(<Harness />);
    const trigger = dom.qa<HTMLButtonElement>('[data-slot="select-trigger"]').find((el) => el.textContent?.includes("gpt-live-1.2"));
    expect(trigger).toBeTruthy();
    await dom.press(trigger!);
    const geminiOpt = dom.qa<HTMLElement>('[role="option"]').find((el) => el.textContent?.includes("gemini-live-1"));
    expect(geminiOpt).toBeTruthy();
    const firePointer = (el: HTMLElement) => {
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
        el.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      }
    };
    await act(async () => { firePointer(geminiOpt!); });
    const triggerAfterGemini = dom.qa<HTMLButtonElement>('[data-slot="select-trigger"]').find((el) => el.textContent?.includes("gemini-live-1"));
    expect(triggerAfterGemini?.textContent).toContain("gemini-live-1");
    expect(dom.q("[data-dirty]").getAttribute("data-dirty")).toBe("true");

    await dom.press(triggerAfterGemini!);
    const miniOpt = dom.qa<HTMLElement>('[role="option"]').find((el) => el.textContent?.includes("MiniCPM-o-5.5"));
    expect(miniOpt).toBeTruthy();
    await act(async () => { firePointer(miniOpt!); });
    const triggerAfterMini = dom.qa<HTMLButtonElement>('[data-slot="select-trigger"]').find((el) => el.textContent?.includes("MiniCPM-o-5.5"));
    expect(triggerAfterMini?.textContent).toContain("MiniCPM-o-5.5");
  });

  it("validates, saves, masks, and clears optional TURN settings inside the expandable advanced section", async () => {
    vi.spyOn(provHook, "useProviderCatalog").mockReturnValue({
      providers: [{ id: "api-openai", name: "OpenAI", authenticated: true, models: [] } as unknown as ProviderCatalogItem],
      loading: false, error: null, refresh: async () => [],
    } as unknown as ReturnType<typeof provHook.useProviderCatalog>);
    const snap: VoiceSnapshot = {
      revision: 2,
      asr: { enabled: true, status: "ready" },
      tts: { enabled: false, modelId: "", voice: "", speed: "normal", hasCredential: false },
      call: { enabled: true, provider: "openai", providerId: "api-openai", modelId: "gpt-live-1.2", voice: "marin", hasCredential: true, status: "ready" },
    };
    const saveMock = vi.fn(async () => ({
      ...snap,
      revision: 3,
      call: {
        ...snap.call,
        turn: { urls: ["turns:turn.example.com:5349?transport=tcp"], authMode: "hmac" as const, hasSecret: true, hasCredential: false },
      },
    }));
    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue({
      snapshot: snap, connected: true, clientId: "c1", loading: false, error: null,
      recordingActive: false, setRecordingActive: vi.fn(), refresh: vi.fn(), save: saveMock, prepare: vi.fn(), probe: vi.fn(),
      call: { active: false, start: vi.fn(), expand: vi.fn() },
    } as unknown as voiceCtx.VoiceWorkspace);

    await dom.mount(<VoiceModule connected />);
    // Collapsed by default — no TURN input fields mounted until expanded.
    expect(dom.find("TURN 服务器地址", "textarea")).toBeUndefined();
    await dom.press(dom.named("高级网络（TURN）"));

    const fillUrls = async (value: string) => {
      const id = dom.named("TURN 服务器地址", "label").getAttribute("for")!;
      const area = document.getElementById(id) as HTMLTextAreaElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
        area.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    // Invalid loopback TURN URL is blocked client-side with an inline error.
    await fillUrls("turn:127.0.0.1:3478");
    await dom.click("保存", "button", dom.q('form[aria-label="音视频通话配置"]'));
    expect(saveMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("公网 IP");

    // Valid TURN URL + HMAC shared secret submits cleanly.
    await fillUrls("turns:turn.example.com:5349?transport=tcp");
    await dom.fill("共享密钥", "top-secret-hmac");
    await dom.click("保存", "button", dom.q('form[aria-label="音视频通话配置"]'));
    expect(saveMock).toHaveBeenCalledWith({
      expectedRevision: 2,
      call: {
        enabled: true,
        provider: "openai",
        providerId: "api-openai",
        modelId: "gpt-live-1.2",
        voice: "marin",
        turn: {
          urls: ["turns:turn.example.com:5349?transport=tcp"],
          authMode: "hmac",
          sharedSecret: "top-secret-hmac",
        },
      },
    });
    // Saved snapshot never echoes secret; SecretField shows masked saved placeholder.
    expect(dom.field("共享密钥").value).toBe("");
    expect(dom.field("共享密钥").placeholder).toBe("已保存，留空保留");
  });
});
