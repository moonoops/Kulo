import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRolePresets, type ExtensionRecord, type ExtensionWorkspaceSnapshot, type SkillRecord } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { KuloApiError } from "../../kulo-api";
import { setLanguage } from "../../kulo-i18n";
import {
  ADD_IMAGE_PROMPT, ADD_IMAGE_PROMPT_EN, IMAGE_ROUTING_PROMPT, IMAGE_ROUTING_PROMPT_EN,
  getAddImagePrompt, getImageRoutingPrompt, isAddImagePrompt, isImageRoutingPrompt,
} from "./capability-views";
import { normalizeDesktopPreferences, type DesktopPreferencesBridge } from "./desktop-preferences";
import { syncDesktopLocale, syncPresentationLanguage } from "./language-sync";
import { OtherExtensionsModule, extensionDisplayName, extensionJobStageLabel } from "./other-extensions-module";
import { SkillsModule, localizedSkillDescription } from "./skills-module";
import { roleMutationValue } from "./worker-role-settings";
import { WorkersModule } from "./workers-module";

afterEach(() => {
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const settingsFor = (language?: "zh-CN" | "en", roles = defaultRolePresets("en")) => makeSettings({
  blocks: {
    presentation: { revision: 1, value: { agentName: "Kulo", workbenchName: "Kulo's table", ...(language ? { language } : {}) } },
    roles: { revision: 1, value: roles },
  },
});

describe("built-in localization and desktop locale sync", () => {
  it("localizes built-in skills, unmodified roles, extensions, and capability prompts across zh-CN and en", () => {
    const genui: SkillRecord = {
      id: "genui-cards", name: "genui-cards", description: "raw", source: "builtin", version: "v1",
      enabled: true, audiences: ["chat", "settings"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
    };
    const thirdParty: SkillRecord = { ...genui, id: "custom", name: "custom", description: "Custom desc.", source: "local" };

    setLanguage("zh-CN");
    const zhSkills = renderToStaticMarkup(<SkillsModule snapshot={{ revision: 1, skills: [genui, thirdParty] }} connected onRefresh={vi.fn()} />);
    expect(zhSkills).toContain("交互式结构化卡片");
    expect(zhSkills).toContain("Custom desc.");

    setLanguage("en");
    const enSkills = renderToStaticMarkup(<SkillsModule snapshot={{ revision: 1, skills: [genui, thirdParty] }} connected onRefresh={vi.fn()} />);
    expect(enSkills).toContain("interactive structured HeroUI v3 cards");
    expect(localizedSkillDescription(thirdParty, "zh-CN")).toBe("Custom desc.");

    const roles = { ...defaultRolePresets("en"), coder: { ...defaultRolePresets("en").coder!, label: "My Coder", prompt: "Custom lint." } };
    const s = settingsFor(undefined, roles);
    setLanguage("zh-CN");
    expect(renderToStaticMarkup(<WorkersModule settings={s} onSettingsUpdated={vi.fn()} />)).toContain("侦察员");
    setLanguage("en");
    expect(renderToStaticMarkup(<WorkersModule settings={s} onSettingsUpdated={vi.fn()} />)).toContain("Scout");
    expect(roleMutationValue(s.blocks.roles.value, { kind: "restore", language: "zh-CN" }).scout?.label).toBe("侦察员");
    expect(roleMutationValue(s.blocks.roles.value, { kind: "restore", language: "en" }).scout?.label).toBe("Scout");

    const ext: ExtensionRecord = {
      id: "billion-context", name: "Billion Context 上下文压缩", sourceUrl: "npm:acp-kernel", packageName: "acp-kernel",
      availableVersion: "0.0.101", adapterVersion: "1", enabled: false, status: "installing", revision: 1, updatedAt: 1,
    };
    const snap: ExtensionWorkspaceSnapshot = {
      revision: 1, items: [ext],
      jobs: [{ id: "j1", extensionId: "billion-context", clientId: "c1", operation: "install", status: "running", stage: "等待执行", createdAt: 1, updatedAt: 1 }],
    };
    setLanguage("zh-CN");
    expect(extensionDisplayName(ext)).toBe("Billion Context 上下文压缩");
    expect(extensionJobStageLabel("等待执行")).toBe("等待执行");
    expect(getAddImagePrompt()).toBe(ADD_IMAGE_PROMPT);
    expect(getImageRoutingPrompt()).toBe(IMAGE_ROUTING_PROMPT);

    setLanguage("en");
    const enExt = renderToStaticMarkup(<OtherExtensionsModule snapshot={snap} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expect(enExt).toContain("Billion Context Compaction");
    expect(enExt).toContain("Waiting to run");
    expect(getAddImagePrompt()).toBe(ADD_IMAGE_PROMPT_EN);
    expect(getImageRoutingPrompt()).toBe(IMAGE_ROUTING_PROMPT_EN);
    expect([isAddImagePrompt(ADD_IMAGE_PROMPT), isAddImagePrompt(ADD_IMAGE_PROMPT_EN), isImageRoutingPrompt(IMAGE_ROUTING_PROMPT), isImageRoutingPrompt(IMAGE_ROUTING_PROMPT_EN)]).toEqual([true, true, true, true]);
  });

  it("syncs Hub presentation language with 409 retry and live-syncs Electron desktop locale IPC", async () => {
    const initial = settingsFor();
    initial.blocks.presentation.value = { agentName: "Kulo", workbenchName: "Kulo's table" };
    const updated = settingsFor("en");
    updated.blocks.presentation.revision = 2;

    const desktopSet = vi.fn(async (patch) => ({ backgroundRunning: true, locale: patch.locale }));
    const bridge: DesktopPreferencesBridge = { get: vi.fn(), set: desktopSet };
    vi.stubGlobal("window", { kuloDesktop: { preferences: bridge } });

    const save = vi.fn().mockResolvedValue({ settings: updated });
    const getSettings = vi.fn();
    const onUpdated = vi.fn();

    await syncPresentationLanguage(initial, "en", onUpdated, { getSettings, saveSettingsBlock: save });
    expect(desktopSet).toHaveBeenCalledWith({ locale: "en" });
    expect(save).toHaveBeenCalledWith("presentation", 1, { agentName: "Kulo", workbenchName: "Kulo's table", language: "en" });
    expect(onUpdated).toHaveBeenCalledWith(updated);

    // No-op on Hub when unchanged, still syncs desktop locale IPC
    save.mockClear();
    desktopSet.mockClear();
    await syncPresentationLanguage(updated, "en", onUpdated, { getSettings, saveSettingsBlock: save });
    expect(save).not.toHaveBeenCalled();
    expect(desktopSet).toHaveBeenCalledWith({ locale: "en" });

    // Retries once on 409 preserving concurrent agentName change
    const latest = settingsFor();
    latest.blocks.presentation = { revision: 5, value: { agentName: "Renamed Kulo", workbenchName: "Kulo's table" } };
    const resolved = settingsFor("zh-CN");
    resolved.blocks.presentation = { revision: 6, value: { agentName: "Renamed Kulo", workbenchName: "Kulo's table", language: "zh-CN" } };
    const conflictSave = vi.fn().mockRejectedValueOnce(new KuloApiError(409, "conflict")).mockResolvedValueOnce({ settings: resolved });
    getSettings.mockResolvedValue(latest);

    await syncPresentationLanguage(initial, "zh-CN", onUpdated, { getSettings, saveSettingsBlock: conflictSave });
    expect(desktopSet).toHaveBeenLastCalledWith({ locale: "zh-CN" });
    expect(conflictSave).toHaveBeenLastCalledWith("presentation", 5, { agentName: "Renamed Kulo", workbenchName: "Kulo's table", language: "zh-CN" });

    // Direct desktop locale sync handles missing bridge and IPC rejections safely
    vi.unstubAllGlobals();
    expect(await syncDesktopLocale("en")).toBe(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    desktopSet.mockRejectedValueOnce(new Error("ipc down"));
    expect(await syncDesktopLocale("en", bridge)).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(normalizeDesktopPreferences({ backgroundRunning: true, locale: "en" })).toMatchObject({ locale: "en" });
    expect(() => normalizeDesktopPreferences({ backgroundRunning: true, locale: "fr" })).toThrow();
  });
});
