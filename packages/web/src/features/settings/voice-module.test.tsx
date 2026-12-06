import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceSnapshot } from "@kulo/protocol";
import { KuloComposer } from "../../kulo-composer";
import { VoiceMessage } from "../chat/voice-message";
import * as voiceContext from "../voice/voice-context";
import { voiceTtsFingerprint } from "../voice/voice-context";
import { shortApiLabel, type ConfiguredPurposeModelOption } from "./settings-helpers";
import {
  acceptVoiceSettings, createVoiceSettingsEditor, discardVoiceSettingsScope,
  selectCallModelOption, selectTtsModelOption, VoiceModule, VoiceSettingsFields,
  voiceAsrSourceInput, voiceFormDirty, voiceSettingsDraft, voiceSettingsInput,
  voiceToggleInput, voiceTtsStatusLabel,
} from "./voice-module";

const snapshot: VoiceSnapshot = {
  revision: 4,
  asr: { enabled: true, status: "ready" },
  tts: { enabled: true, provider: "minimax-cn", providerId: "api-minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", hasCredential: true },
  call: { enabled: true, provider: "vertex", providerId: "api-vertex", modelId: "gemini-3.8-live", voice: "Aoede", hasCredential: true, status: "unverified" },
};

const sampleTts: ConfiguredPurposeModelOption[] = [
  { selectionKey: "api-minimax-cn::speech-2.8-turbo", providerId: "api-minimax-cn", providerName: "MiniMax · 国内", modelId: "speech-2.8-turbo", modelName: "speech-2.8-turbo", label: "speech-2.8-turbo · MiniMax · 国内", api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic", preset: "minimax-cn", protocolAdapter: "minimax-t2a", voices: ["male-qn-qingse", "female-shaonv"], authenticated: true },
  { selectionKey: "api-openai::gpt-4o-mini-tts", providerId: "api-openai", providerName: "OpenAI / Codex", modelId: "gpt-4o-mini-tts", modelName: "gpt-4o-mini-tts", label: "gpt-4o-mini-tts · OpenAI / Codex", api: "openai-responses", baseUrl: "https://api.openai.com/v1", preset: "openai", protocolAdapter: "openai-speech", voices: ["alloy", "nova"], authenticated: true },
];
const sampleLive: ConfiguredPurposeModelOption[] = [
  { selectionKey: "api-vertex::gemini-3.8-live", providerId: "api-vertex", providerName: "Google Vertex AI", modelId: "gemini-3.8-live", modelName: "gemini-3.8-live", label: "gemini-3.8-live · Google Vertex AI", api: "google-vertex", baseUrl: "https://aiplatform.googleapis.com", preset: "google-vertex", protocolAdapter: "vertex-live", voices: ["Aoede", "Kore"], authenticated: true },
];

afterEach(() => vi.restoreAllMocks());

describe("voice configuration UI", () => {
  it("keeps passive status beside titles, actions before switches, and compact ready local ASR", () => {
    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({ snapshot: { ...snapshot, asr: { ...snapshot.asr, status: "unprepared" } }, clientId: "voice-settings", call: { active: false } } as unknown as voiceContext.VoiceWorkspace);
    const html = renderToStaticMarkup(<VoiceModule connected />);
    const statuses = [...html.matchAll(/<div class="kulo-settings-section-title-group">([\s\S]*?)<\/div>/g)].map((m) => m[1]!);
    expect(statuses).toHaveLength(3);
    for (const s of statuses) {
      expect(s).toContain("<h2");
      expect(s).toContain("chip");
      expect(s).not.toContain("<button");
    }
    expect(statuses.join("")).toContain("已配置");
    expect(statuses.join("")).toContain("待验证");
    const actions = [...html.matchAll(/<div class="kulo-voice-settings-header-actions">([\s\S]*?)<\/div>/g)].map((m) => m[1]!);
    expect(actions).toHaveLength(3);
    for (const a of actions) {
      expect(a).toContain("button--ghost");
      expect(a.indexOf("<button")).toBeLessThan(a.indexOf('role="switch"'));
    }

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({ snapshot, clientId: "voice-settings", call: { active: false } } as unknown as voiceContext.VoiceWorkspace);
    const asr = renderToStaticMarkup(<VoiceModule connected />).match(/<section\b[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(asr).toContain("本地可用");
    expect(asr).not.toContain("<button");
  });

  it("renders model-referenced selectors without secrets, locks fields when busy, and never fakes defaults on empty draft", () => {
    const html = renderToStaticMarkup(
      <VoiceSettingsFields snapshot={snapshot} draft={voiceSettingsDraft(snapshot)} ttsModels={sampleTts} liveModels={sampleLive}
        onChange={vi.fn()} onToggle={vi.fn()} ttsFooter={<span>TTS_SAVE</span>} callFooter={<span>CALL_SAVE</span>} />,
    );
    expect(html.match(/class="[^"]*\bkulo-form-field\b/g)).toHaveLength(5);
    expect(html).not.toContain('type="password"');
    expect(html).toContain("speech-2.8-turbo · MiniMax · 国内");
    expect(html).toContain("gemini-3.8-live · Google Vertex AI");
    const forms = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)].map((m) => m[1]!);
    expect(forms[0]).toContain("TTS_SAVE");
    expect(forms[1]).toContain("CALL_SAVE");

    const busyHtml = renderToStaticMarkup(<VoiceSettingsFields snapshot={snapshot} draft={voiceSettingsDraft(snapshot)} ttsModels={sampleTts} liveModels={sampleLive} onChange={vi.fn()} onToggle={vi.fn()} busy />);
    expect(busyHtml).toContain('inert=""');
    expect(busyHtml).toContain('aria-readonly="true"');

    const empty: VoiceSnapshot = { revision: 0, asr: { enabled: true, status: "ready" }, tts: { enabled: false, modelId: "", voice: "", speed: "normal", hasCredential: false }, call: { enabled: false, modelId: "", voice: "", hasCredential: false, status: "unverified" } };
    const emptyHtml = renderToStaticMarkup(<VoiceSettingsFields snapshot={empty} draft={voiceSettingsDraft(empty)} ttsModels={sampleTts} liveModels={sampleLive} onChange={vi.fn()} onToggle={vi.fn()} />);
    const values = [...emptyHtml.matchAll(/<span\b[^>]*data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => m[1]);
    expect(values).toContain("未选择");
    expect(values.join(" ")).not.toContain("speech-2.8-turbo");
  });

  it("reports TTS status, invalidates narration fingerprints, and preserves chat voice controls", () => {
    expect(voiceTtsStatusLabel(snapshot)).toBe("已配置");
    expect(voiceTtsStatusLabel({ ...snapshot, tts: { ...snapshot.tts, enabled: false } })).toBe("已关闭");
    expect(voiceTtsStatusLabel({ ...snapshot, tts: { ...snapshot.tts, hasCredential: false } })).toBe("待连接");

    const before = voiceTtsFingerprint(snapshot);
    for (const patch of [{ providerId: "api-other" }, { provider: "gemini" as const }, { modelId: "diff" }, { voice: "other" }, { speed: "fast" as const }]) {
      expect(voiceTtsFingerprint({ ...snapshot, tts: { ...snapshot.tts, ...patch } })).not.toBe(before);
    }
    expect(voiceTtsFingerprint({ ...snapshot, revision: 5 })).not.toBe(before);

    const makeWs = (active = false, callEnabled = true) => ({
      snapshot: { ...snapshot, call: { ...snapshot.call, enabled: callEnabled } },
      connected: true, clientId: "voice-test", recordingActive: false, setRecordingActive: vi.fn(),
      call: { active, start: vi.fn(), expand: vi.fn() },
    }) as unknown as voiceContext.VoiceWorkspace;
    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(makeWs(true));
    const composerHtml = renderToStaticMarkup(<KuloComposer draftText="" onDraftTextChange={vi.fn()} attachments={[]} onEnqueueFiles={vi.fn()} onRemoveAttachment={vi.fn()} onSubmit={vi.fn()} onTranscribeVoice={vi.fn()} connected placeholder="输入消息" conversationKey="root" />);
    expect(composerHtml).not.toContain('aria-label="开始通话"');
    expect(composerHtml.match(/<button\b[^>]*aria-label="语音输入"[^>]*>/)?.[0]).toMatch(/disabled|aria-disabled="true"/);

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(makeWs(false, false));
    expect(renderToStaticMarkup(<VoiceMessage conversationKey="root" asset={{ id: "v1", name: "语音.webm", kind: "audio", presentation: "voice", mimeType: "audio/webm", size: 100, url: "/api/uploads/v1", transcript: { text: "后台识别内容", status: "ready" } }} />)).not.toContain("后台识别内容");
  });
});

describe("voice settings save policy", () => {
  const baseSnap: VoiceSnapshot = {
    revision: 4,
    asr: { enabled: false, status: "ready" },
    tts: { enabled: false, provider: "minimax-cn", providerId: "api-minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", hasCredential: true },
    call: { enabled: false, provider: "vertex", providerId: "api-vertex", modelId: "gemini-3.8-live", voice: "Aoede", hasCredential: true, status: "ready" },
  };
  const dirtyEditor = () => {
    const ed = createVoiceSettingsEditor(baseSnap);
    ed.draft.tts = { ...selectTtsModelOption(ed.draft.tts, { providerId: "api-google", modelId: "gemini-3.8-flash-tts", protocolAdapter: "gemini-tts", voices: ["Kore", "Puck"] }), voice: "Puck" };
    ed.draft.call = { ...selectCallModelOption(ed.draft.call, { providerId: "api-openai", modelId: "gpt-live-1", protocolAdapter: "openai-realtime", voices: ["marin", "quartz"] }), voice: "quartz" };
    return ed;
  };

  it("builds toggle, manual scope, ASR, and Fish Audio inputs without secret fields", () => {
    const ed = dirtyEditor();
    expect(voiceToggleInput(ed.base, "asr", true)).toEqual({ expectedRevision: 4, asr: { enabled: true } });
    expect(voiceSettingsInput(ed.draft, baseSnap, "tts")).toEqual({
      expectedRevision: 4,
      tts: { enabled: false, provider: "gemini", providerId: "api-google", modelId: "gemini-3.8-flash-tts", voice: "Puck", speed: "normal" },
    });
    expect(JSON.stringify(voiceSettingsInput(ed.draft, baseSnap, "call"))).not.toMatch(/apiKey|hasCredential|status/);
    expect(voiceAsrSourceInput(baseSnap)).toEqual({ expectedRevision: 4, asr: { enabled: false, source: "local", providerId: "", modelId: "" } });
    expect(voiceAsrSourceInput(baseSnap, { providerId: "api-openai", modelId: "gpt-4o-transcribe" }).asr?.source).toBe("provider");
    expect(selectTtsModelOption(createVoiceSettingsEditor(baseSnap).draft.tts, { providerId: "api-fish", modelId: "s3", protocolAdapter: "fish-tts", preset: "fish-audio", voices: ["default"] }).provider).toBe("fish-audio");
    expect(shortApiLabel("openai-completions", "fish-audio")).toBe("Fish Audio TTS");
  });

  it("rebases own updates, clears saved scope, marks unknown revision conflicts, and ignores stale snapshots", () => {
    const ed = dirtyEditor();
    const afterToggle = acceptVoiceSettings(ed, { ...baseSnap, revision: 5, tts: { ...baseSnap.tts, enabled: true } }, { expectedRevision: 4 });
    expect(afterToggle.conflicts).toEqual({ tts: false, call: false });
    expect(voiceFormDirty(afterToggle.draft, afterToggle.base, "tts")).toBe(true);

    const afterSave = acceptVoiceSettings(ed, { ...baseSnap, revision: 5, tts: { ...baseSnap.tts, provider: "gemini", providerId: "api-google", modelId: ed.draft.tts.modelId, voice: "Puck" } }, { expectedRevision: 4, savedScope: "tts" });
    expect(voiceFormDirty(afterSave.draft, afterSave.base, "tts")).toBe(false);
    expect(voiceFormDirty(afterSave.draft, afterSave.base, "call")).toBe(true);

    const conflicted = acceptVoiceSettings(ed, { ...baseSnap, revision: 5 });
    expect(conflicted.conflicts).toEqual({ tts: true, call: true });
    const discarded = discardVoiceSettingsScope(conflicted, { ...baseSnap, revision: 5 }, "tts");
    expect(discarded.conflicts).toEqual({ tts: false, call: true });

    const statusOnly = acceptVoiceSettings(ed, { ...baseSnap, call: { ...baseSnap.call, status: "error", error: "fail" } });
    expect(statusOnly.conflicts).toEqual({ tts: false, call: false });

    const newer = createVoiceSettingsEditor({ ...baseSnap, revision: 6, tts: { ...baseSnap.tts, voice: "new-voice" } });
    newer.draft.tts.voice = "draft";
    expect(acceptVoiceSettings(newer, baseSnap)).toBe(newer);
    expect(discardVoiceSettingsScope(newer, baseSnap, "tts").draft.tts.voice).toBe("new-voice");
  });
});
