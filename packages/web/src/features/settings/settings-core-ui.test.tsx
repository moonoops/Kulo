import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultRolePresets, type ExtensionRecord, type ExtensionWorkspaceSnapshot, type KuloSettingsView,
  type SettingsAssistantAction, type SkillRecord, } from "@kulo/protocol";
import { makeSettings, noop } from "../../../test/helpers/fixtures";
import { buttonTag, expectContains, expectLacks, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import { EMPTY_SETTINGS_ASSISTANT, KuloApiError } from "../../kulo-api";
import { composerPlaceholder, KuloComposer } from "../../kulo-composer";
import { setLanguage } from "../../kulo-i18n";
import { WorkbenchShell } from "../shell/workbench-shell";
import { AppearanceModule } from "./appearance-module";
import { ADD_IMAGE_PROMPT, ADD_IMAGE_PROMPT_EN, CAPABILITY_VIEWS, IMAGE_ROUTING_PROMPT, IMAGE_ROUTING_PROMPT_EN,
  getAddImagePrompt, getImageRoutingPrompt, isAddImagePrompt, isImageRoutingPrompt, } from "./capability-views";
import { ConcurrencyModule } from "./concurrency-module";
import { normalizeDesktopPreferences, type DesktopPreferencesBridge } from "./desktop-preferences";
import { ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
import { syncDesktopLocale, syncPresentationLanguage } from "./language-sync";
import { OtherExtensionsModule, extensionDisplayName, extensionJobStageLabel} from "./other-extensions-module";
import { canExecuteSettingsClientAction, getSettingsAssistantShortcuts, resolveSettingsAppearanceUndo,
} from "./settings-assistant-actions";
import { SettingsAssistantPanel } from "./settings-assistant-panel";
import { SETTINGS_MODULES, acceptSettingsSnapshot } from "./settings-helpers";
import { SettingsNumberField, SettingsSaveBar, SettingsSection } from "./settings-layout";
import { KuloSettingsRail } from "./settings-rail";
import { SkillsModule, localizedSkillDescription } from "./skills-module";
import type { SettingsAssistantControls } from "./use-settings-assistant";
import { roleMutationValue } from "./worker-role-settings";
import { WorkersModule } from "./workers-module";

afterEach(() => {
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("settings layout, save activity, and snapshot acknowledgements", () => {
  it("blocks unrelated pending operations without showing a save in progress", () => {
    const html = ssr(<SettingsSaveBar dirty busy saving={false} onDiscard={noop} />);
    expectContains(html, 'inert=""');
    expectLacks(html, "data-pending", 'disabled=""');
  });

  it("retains save progress and unavailable controls for a real save", () => {
    const html = ssr(<SettingsSaveBar dirty busy onDiscard={noop} />);
    expectContains(html, 'data-pending="true"', 'disabled=""');
    expectLacks(html, "inert");
    const save = html.match(/<button\b[^>]*data-pending="true"[^>]*>/)?.[0];
    expect(save).not.toMatch(/\sdisabled=/);
    expect(save).toContain('tabindex="0"');
  });

  it("labels manual scope, omits unchanged bars, and keeps numeric controls accessible", () => {
    const scoped = ssr(<SettingsSaveBar dirty scopeLabel="Voice configuration" saveLabel="Save voice" onDiscard={noop} />);
    expectContains(scoped, 'aria-label="Voice configuration"', "Save voice");
    expect(ssr(<SettingsSaveBar dirty={false} onDiscard={noop} />)).toBe("");

    const num = ssr(<SettingsNumberField label="Update interval" value={2} minValue={1} maxValue={365} unit="days"
        isPending onChange={noop} onCommit={noop} />,);
    expectContains(num, "kulo-settings-row--number", "number-field--secondary", 'aria-readonly="true"', 'tabindex="0"',
      "Update interval", "days",);
    expectLacks(num, 'disabled=""');
    expect(num).toMatch(/aria-describedby="[^"]+"/);
  });

  it("accepts initial/same-revision settings and preserves newer sibling blocks", () => {
    const newer = { globalRevision: 9, blocks: { executor: { revision: 4 }, presentation: { revision: 3 } }} as KuloSettingsView;
    const delayed = { globalRevision: 8, blocks: { executor: { revision: 4 }, presentation: { revision: 2 } }} as KuloSettingsView;
    expect(acceptSettingsSnapshot(newer, delayed)).toBe(newer);
    expect(acceptSettingsSnapshot(delayed, newer)).toBe(newer);

    const first = { globalRevision: 1 } as KuloSettingsView;
    const refreshed = { ...first, history: [] } as KuloSettingsView;
    expect(acceptSettingsSnapshot(null, first)).toBe(first);
    expect(acceptSettingsSnapshot(first, refreshed)).toBe(refreshed);
  });
});

describe("settings controls and layout accessibility", () => {
  const settings = makeSettings({ blocks: { roles: { revision: 1, value: defaultRolePresets() } }});

  it("renders compact appearance selectors, named settings sections, and operable role switches", () => {
    const appearance = ssr(<AppearanceModule />);
    expect(appearance.match(/aria-haspopup="listbox"/g)).toHaveLength(3);
    expect(appearance.match(/class="[^"]*\bkulo-settings-row\b/g)).toHaveLength(8);
    expectContains(appearance, "跟随系统", "中 · 14 px", "中文", "自动切换形象", "系统通知");
    expectLacks(appearance, 'type="radio"', 'type="range"');

    const sections = ssr(<> <SettingsSection title="模型连接"> <span>a</span> </SettingsSection>
        <SettingsSection title="运行策略"> <span>b</span> </SettingsSection> </>,);
    const ids = [...sections.matchAll(/<section\b[^>]*aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(sections).toContain(`<h2 id="${id}"`);

    const withExternal: KuloSettingsView = { ...settings,
      externalClients: { "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 123, models: [], updatedAt: 123}},
      blocks: { ...settings.blocks, roles: { revision: 2, value: { ...settings.blocks.roles.value, "external-codex": {
              id: "external-codex", label: "本机 Codex", whenToUse: "代码", prompt: "外部",
              enabled: true, externalClientId: "codex:local",
              external: { kind: "codex", envId: "local", verifiedAt: 123 }, }, }, }, }, };
    const workersHtml = ssr(<WorkersModule settings={withExternal} onSettingsUpdated={noop} />);
    expect(workersHtml.match(/aria-label="启用/g)) .toHaveLength(Object.keys(settings.blocks.roles.value).length + 1);
    expect(workersHtml).toContain("Codex @ local");
    expect(ssr(<ExternalClientsModule settings={withExternal} onSettingsUpdated={noop} />)) .toContain("连接客户端");
  });

  it("renders runtime switches, numeric inputs, selectors, defaults, and workbench shell semantics", () => {
    const concurrency = ssr(<ConcurrencyModule settings={settings} onSettingsUpdated={noop} />);
    expect(concurrency.match(/<input\b[^>]*inputMode="numeric"[^>]*>/gi)).toHaveLength(4);
    expect(concurrency.match(/<button\b/g)).toHaveLength(4);
    expectContains(concurrency, "接收新任务", "执行权限", "执行权限说明", "超时检查说明", "已完成任务显示时长");
    expect(concurrency).not.toContain('aria-invalid="true"');

    const identity = ssr(<IdentityModule settings={settings} onSettingsUpdated={noop} />);
    expect(identity).toContain("启用长期记忆");
    expect(identity.match(/data-inert="true"/g)).toHaveLength(3);

    for (const [enabled, days, expectedCount] of [[undefined, undefined, 4], [true, 14, 4], [false, 30, 3]] as const) {
      const next = makeSettings({
        blocks: { executor: { value: { ...settings.blocks.executor.value, autoArchiveEnabled: enabled, autoArchiveDays: days } } },
      });
      const html = ssr(<ConcurrencyModule settings={next} onSettingsUpdated={noop} />);
      expect(html.match(/<input\b[^>]*inputMode="numeric"[^>]*>/gi)).toHaveLength(expectedCount);
    }

    for (const [hours, mode, expectedHours, expectedMode] of [[undefined, undefined, "3 小时", "隔离沙箱"],
      [6, "trusted", "6 小时", "本机信任"], [null, "sandboxed", "一直显示", "隔离沙箱"],] as const) {
      const next = makeSettings({ blocks: { executor: {
            value: { ...settings.blocks.executor.value, completedTaskDisplayHours: hours, ...(mode ? { executionTrustMode: mode } : {})},
          }, },
      });
      const html = ssr(<ConcurrencyModule settings={next} onSettingsUpdated={noop} />);
      const triggers = [...html.matchAll(/<button\b[^>]*aria-haspopup="listbox"[^>]*>([\s\S]*?)<\/button>/g)];
      expect(triggers[0]?.[1]).toContain(expectedMode);
      expect(triggers[1]?.[1]).toContain(expectedHours);
    }

    const shellProps = { sizeClass: "expanded" as const, leftCollapsed: false, rightCollapsed: false,
      sheet: undefined, onCloseSheet: noop, leftLabel: "导航", rightLabel: "辅助",
      leftControl: <span />, titlebarContent: <h1>设置</h1>, rightControl: <span />,
      leftContent: <span />, centerContent: <span>main</span>, rightContent: <span>aux</span>,
    };
    const prefs = ssr(<WorkbenchShell {...shellProps} settingsMode />);
    expectContains(prefs, "kulo-workbench-settings-rail", 'data-layout="settings"');
    const collapsed = ssr(<WorkbenchShell {...shellProps} settingsMode rightCollapsed />);
    expect(collapsed.match(/<aside\b[^>]*class="kulo-workbench-rail kulo-workbench-settings-rail"[^>]*>/)?.[0])
      .toContain('data-collapsed="true"');
    expect(ssr(<WorkbenchShell {...shellProps} settingsMode sizeClass="compact" />)).not.toContain("aux");
  });
});

describe("built-in localization and desktop locale sync", () => {
  const settingsFor = (language?: "zh-CN" | "en", roles = defaultRolePresets("en")) => makeSettings({ blocks: {
        presentation: { revision: 1, value: { agentName: "Kulo", workbenchName: "Kulo's table", ...(language ? { language } : {}) }},
        roles: { revision: 1, value: roles }, }, });

  it("localizes built-in skills, unmodified roles, extensions, and capability prompts across zh-CN and en", () => {
    const genui: SkillRecord = {
      id: "genui-cards", name: "genui-cards", description: "raw", source: "builtin", version: "v1",
      enabled: true, audiences: ["chat", "settings"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
    };
    const thirdParty: SkillRecord = { ...genui, id: "custom", name: "custom", description: "Custom desc.", source: "local" };

    setLanguage("zh-CN");
    const zhSkills = ssr(<SkillsModule snapshot={{ revision: 1, skills: [genui, thirdParty] }} connected onRefresh={vi.fn()} />);
    expectContains(zhSkills, "交互式结构化卡片", "Custom desc.");

    setLanguage("en");
    const enSkills = ssr(<SkillsModule snapshot={{ revision: 1, skills: [genui, thirdParty] }} connected onRefresh={vi.fn()} />);
    expect(enSkills).toContain("interactive structured HeroUI v3 cards");
    expect(localizedSkillDescription(thirdParty, "zh-CN")).toBe("Custom desc.");

    const roles = { ...defaultRolePresets("en"), coder: { ...defaultRolePresets("en").coder!, label: "My Coder", prompt: "Custom lint." }};
    const s = settingsFor(undefined, roles);
    setLanguage("zh-CN");
    expect(ssr(<WorkersModule settings={s} onSettingsUpdated={vi.fn()} />)).toContain("侦察员");
    setLanguage("en");
    expect(ssr(<WorkersModule settings={s} onSettingsUpdated={vi.fn()} />)).toContain("Scout");
    expect(roleMutationValue(s.blocks.roles.value, { kind: "restore", language: "zh-CN" }).scout?.label).toBe("侦察员");
    expect(roleMutationValue(s.blocks.roles.value, { kind: "restore", language: "en" }).scout?.label).toBe("Scout");

    const ext: ExtensionRecord = { id: "billion-context", name: "Billion Context 上下文压缩", sourceUrl: "npm:acp-kernel",
      packageName: "acp-kernel", availableVersion: "0.0.101", adapterVersion: "1",
      enabled: false, status: "installing", revision: 1, updatedAt: 1,
    };
    const snap: ExtensionWorkspaceSnapshot = { revision: 1, items: [ext],
      jobs: [{ id: "j1", extensionId: "billion-context", clientId: "c1", operation: "install", status: "running", stage: "等待执行", createdAt: 1, updatedAt: 1 }],
    };
    setLanguage("zh-CN");
    expect(extensionDisplayName(ext)).toBe("Billion Context 上下文压缩");
    expect(extensionJobStageLabel("等待执行")).toBe("等待执行");
    expect(getAddImagePrompt()).toBe(ADD_IMAGE_PROMPT);
    expect(getImageRoutingPrompt()).toBe(IMAGE_ROUTING_PROMPT);

    setLanguage("en");
    const enExt = ssr(<OtherExtensionsModule snapshot={snap} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expectContains(enExt, "Billion Context Compaction", "Waiting to run");
    expect(getAddImagePrompt()).toBe(ADD_IMAGE_PROMPT_EN);
    expect(getImageRoutingPrompt()).toBe(IMAGE_ROUTING_PROMPT_EN);
    expect([isAddImagePrompt(ADD_IMAGE_PROMPT), isAddImagePrompt(ADD_IMAGE_PROMPT_EN),
      isImageRoutingPrompt(IMAGE_ROUTING_PROMPT), isImageRoutingPrompt(IMAGE_ROUTING_PROMPT_EN),
    ]).toEqual([true, true, true, true]);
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
    expect(save).toHaveBeenCalledWith("presentation", 1, { agentName: "Kulo", workbenchName: "Kulo's table", language: "en"});
    expect(onUpdated).toHaveBeenCalledWith(updated);

    save.mockClear();
    desktopSet.mockClear();
    await syncPresentationLanguage(updated, "en", onUpdated, { getSettings, saveSettingsBlock: save });
    expect(save).not.toHaveBeenCalled();
    expect(desktopSet).toHaveBeenCalledWith({ locale: "en" });

    const latest = settingsFor();
    latest.blocks.presentation = { revision: 5, value: { agentName: "Renamed Kulo", workbenchName: "Kulo's table" } };
    const resolved = settingsFor("zh-CN");
    resolved.blocks.presentation = { revision: 6, value: { agentName: "Renamed Kulo", workbenchName: "Kulo's table", language: "zh-CN" }};
    const conflictSave = vi.fn() .mockRejectedValueOnce(new KuloApiError(409, "conflict")) .mockResolvedValueOnce({ settings: resolved });
    getSettings.mockResolvedValue(latest);

    await syncPresentationLanguage(initial, "zh-CN", onUpdated, { getSettings, saveSettingsBlock: conflictSave });
    expect(desktopSet).toHaveBeenLastCalledWith({ locale: "zh-CN" });
    expect(conflictSave).toHaveBeenLastCalledWith("presentation", 5, {
      agentName: "Renamed Kulo", workbenchName: "Kulo's table", language: "zh-CN",
    });

    vi.unstubAllGlobals();
    expect(await syncDesktopLocale("en")).toBe(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(noop);
    desktopSet.mockRejectedValueOnce(new Error("ipc down"));
    expect(await syncDesktopLocale("en", bridge)).toBe(false);
    expect(warn).toHaveBeenCalled();
    expect(normalizeDesktopPreferences({ backgroundRunning: true, locale: "en" })).toMatchObject({ locale: "en" });
    expect(() => normalizeDesktopPreferences({ backgroundRunning: true, locale: "fr" })).toThrow();
  });
});

describe("settings assistant boundaries and visible states", () => {
  const settings = makeSettings({ blocks: { roles: { value: defaultRolePresets() }, model: { value: {
          baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions",
          defaultModel: "", thinkingLevel: "off", customProviders: [], }, }, },
  });
  const makeControls = (overrides: Partial<SettingsAssistantControls> = {}): SettingsAssistantControls => ({
    draft: "保留我的设置需求", setDraft: vi.fn(), clientId: "tab-a", appearance: "dark",
    attachments: [], enqueueFiles: vi.fn(), removeAttachment: vi.fn(),
    retryAttachment: vi.fn(), cancelAttachment: vi.fn(), restoreInput: vi.fn(),
    sending: false, switchingConversation: false, pendingActionId: null, unconfirmedSend: false, localAppearance: null,
    send: vi.fn(async () => {}), retrySend: vi.fn(async () => {}), subscribe: vi.fn(async () => {}),
    abort: vi.fn(async () => {}), createConversation: vi.fn(async () => true),
    selectConversation: vi.fn(async () => true), deleteConversation: vi.fn(async () => true),
    decide: vi.fn(async () => true), navigate: vi.fn(async () => {}),
    changeAppearance: vi.fn(), undoLocalAppearance: vi.fn(), ...overrides,
  });
  const appearanceAction: SettingsAssistantAction = {
    id: "appearance-1", kind: "appearance", title: "切换深色", changes: ["浅色 → 深色"],
    status: "pending", requiresConfirmation: false, canUndo: false,
    clientId: "tab-a", appearance: "dark", previousAppearance: "light",
  };
  const renderPanel = (module: "models" | "workers" | "identity",
    over: Partial<Parameters<typeof SettingsAssistantPanel>[0]> = {},) => ssr(<SettingsAssistantPanel module={module}
        agentName="Kulo" settings={over.settings ?? settings} envs={[]}
        snapshot={over.snapshot ?? EMPTY_SETTINGS_ASSISTANT} loaded={over.loaded ?? true}
        connected={over.connected ?? true} error={over.error ?? null} controls={over.controls ?? makeControls()}
        memoryServiceSnapshot={over.memoryServiceSnapshot} />,
    );

  it("scopes shortcuts by module/capability view and gates client auto-execution + undo", () => {
    for (const mode of ["light", "dark", "system"] as const) {
      const app = getSettingsAssistantShortcuts("appearance", true, mode);
      expect(app.map((s) => s.label)).toEqual(["创建我的配色", "更换应用字体"]);
      expect(app.every((s) => s.kind === "prefill" && s.draft.length > 0)).toBe(true);
    }
    const modelShortcuts = getSettingsAssistantShortcuts("models", true, "dark");
    expect(modelShortcuts.map((s) => s.label)).toEqual(["自动接入供应商", "校准模型配置", "排查调用失败", "推荐本机模型"]);
    expect(modelShortcuts[3]?.kind).toBe("ask");
    expect(getSettingsAssistantShortcuts("capabilities", true, "dark", "image").map((s) => s.label))
      .toEqual(["从已有供应商添加", "添加图像模型", "调用规则"]);
    for (const { id } of SETTINGS_MODULES.filter((m) => !["appearance", "models", "workers", "capabilities"].includes(m.id))) {
      expect(getSettingsAssistantShortcuts(id, true, "dark")).toEqual([]);
    }
    for (const { id } of CAPABILITY_VIEWS.filter((v) => v.id !== "image")) {
      expect(getSettingsAssistantShortcuts("capabilities", true, "dark", id)).toEqual([]);
    }

    expect(canExecuteSettingsClientAction(appearanceAction, "tab-a")).toBe(true);
    expect(canExecuteSettingsClientAction(appearanceAction, "tab-b")).toBe(false);
    expect(canExecuteSettingsClientAction({ ...appearanceAction, requiresConfirmation: true }, "tab-a")).toBe(false);
    expect(canExecuteSettingsClientAction({ ...appearanceAction, historical: true }, "tab-a")).toBe(false);
    expect(canExecuteSettingsClientAction({ ...appearanceAction, status: "applied" }, "tab-a")).toBe(false);
    expect(resolveSettingsAppearanceUndo(appearanceAction, "dark", "tab-a")).toBe("light");
    expect(resolveSettingsAppearanceUndo(appearanceAction, "light", "tab-a")).toBe("light");
    expect(() => resolveSettingsAppearanceUndo(appearanceAction, "system", "tab-a")).toThrow("外观已再次修改");
    expect(() => resolveSettingsAppearanceUndo(appearanceAction, "dark", "tab-b")).toThrow("执行此修改的窗口");
  });

  it("restores unconfirmed saves, disables busy switching, renders receipts/quick-actions, and redacts errors", () => {
    const configured: KuloSettingsView = makeSettings({
      blocks: { model: { value: { ...settings.blocks.model.value, defaultModel: "test-model" } } },
    });

    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) =>
        k === "kulo:model-configuration-save:tab-a"
          ? JSON.stringify({ clientId: "tab-a", expectedRevision: 3, commandId: "save-lost" })
          : null,
    });
    const savedHtml = renderPanel("models");
    expect(savedHtml).toContain("重试确认保存");
    expect(savedHtml).not.toContain('class="kulo-settings-assistant-intro"');
    expect(renderPanel("models", { controls: makeControls({ clientId: "tab-b" }) })).not.toContain("重试确认保存");
    vi.unstubAllGlobals();

    const newBtn = (ctrl = makeControls(), connected = true, loaded = true, busy = false) =>
      buttonTag(
        renderPanel("workers", {
          controls: ctrl,
          connected,
          loaded,
          snapshot: { ...EMPTY_SETTINGS_ASSISTANT, live: { ...EMPTY_SETTINGS_ASSISTANT.live, busy } },
        }),
        "新建设置对话",
      );
    expect(newBtn()).not.toContain("disabled");
    for (const c of [
      makeControls({ sending: true }),
      makeControls({ switchingConversation: true }),
      makeControls({ unconfirmedSend: true }),
      makeControls({ pendingActionId: "a1" }),
    ]) expect(newBtn(c)).toContain("disabled");
    expect(newBtn(makeControls(), false)).toContain("disabled");
    expect(newBtn(makeControls(), true, false)).toContain("disabled");
    expect(newBtn(makeControls(), true, true, true)).toContain("disabled");

    const hist = renderPanel("workers", {
      snapshot: {
        ...EMPTY_SETTINGS_ASSISTANT,
        actions: [{ ...appearanceAction, historical: true, title: "早先记录", requiresConfirmation: true, canUndo: true }],
      },
    });
    expect(hist).toContain("历史记录");
    expectLacks(hist, "查看并确认", ">撤销</button>");

    const rail = ssr(
      <KuloSettingsRail
        module="models"
        agentName="Kulo"
        settings={settings}
        envs={[]}
        assistant={EMPTY_SETTINGS_ASSISTANT}
        assistantLoaded={false}
        assistantError={null}
        connected
        assistantControls={makeControls()}
      />,
    );
    expect(rail).not.toContain('role="tablist"');
    expect(rail).not.toMatch(/<h[1-6]\b/);
    expectContains(rail, "想要构建什么样的能力？", "先连接一个模型，即可开始对话。");

    const readyHtml = renderPanel("models", { settings: configured });
    const mainComp = ssr(
      <KuloComposer
        draftText="保留我的设置需求"
        onDraftTextChange={vi.fn()}
        attachments={[]}
        onEnqueueFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={vi.fn()}
        connected
      />,
    );
    expect(readyHtml.match(/<textarea\b[^>]*class="([^"]*)"/)?.[1]).toBe(mainComp.match(/<textarea\b[^>]*class="([^"]*)"/)?.[1]);
    expect(readyHtml).toContain(`placeholder="${composerPlaceholder()}"`);
    expect(readyHtml).not.toContain('aria-label="语音输入"');

    const att = { id: "f1", name: "config.txt", kind: "file" as const, mimeType: "text/plain", size: 20, url: "/api/uploads/f1" };
    const readyAtt = renderPanel("models", {
      settings: configured,
      controls: makeControls({ draft: "", attachments: [{ localId: "d1", status: "ready", ...att, attachment: att }] }),
    });
    expect(buttonTag(readyAtt, "发送")).not.toContain("disabled");

    const customProvider = {
      id: "api-demo", name: "Demo", api: "openai-completions" as const,
      baseUrl: "https://api.example.com/v1", models: [{ id: "m1", name: "M1" }],
    };
    const buttons = (s: KuloSettingsView) =>
      renderPanel("models", { settings: s }) .match(/<button\b[^>]*class="[^"]*kulo-settings-assistant-suggestion[^"]*"[^>]*>/g) ?? [];
    expect(buttons(settings).map((b) => b.includes("disabled"))).toEqual([false, true, true, true]);
    const withProvider = makeSettings({
      blocks: { model: { value: { ...settings.blocks.model.value, customProviders: [customProvider] } } },
    });
    expect(buttons(withProvider).map((b) => b.includes("disabled"))).toEqual([false, false, false, true]);
    const allReady = makeSettings({ blocks: { model: { value: { ...withProvider.blocks.model.value, defaultModel: "api-demo/m1" } } }});
    expect(buttons(allReady).every((b) => !b.includes("disabled"))).toBe(true);

    const composerCss = fs.readFileSync(path.resolve(import.meta.dirname, "../chat/composer-media.css"), "utf8");
    const kuloCss = fs.readFileSync(path.resolve(import.meta.dirname, "../../kulo.css"), "utf8");
    expect(kuloCss).toContain("container: kulo-composer / inline-size;");
    expect(composerCss).toContain("@container kulo-composer (max-width: 420px)");

    const snap = {
      ...EMPTY_SETTINGS_ASSISTANT,
      messages: [
        { id: 1, role: "user" as const, text: "第一轮" },
        { id: 2, role: "assistant" as const, text: "   ", toolCalls: [{ id: "call-read", name: "read", argsSummary: "{}" }] },
        { id: 3, role: "assistant" as const, text: "", toolCalls: [{ id: "call-act", name: "update", argsSummary: "{}" }] },
      ],
      actions: [
        { ...appearanceAction, id: "hist", title: "先前操作", status: "applied" as const },
        { ...appearanceAction, id: "call-act", title: "本轮操作", status: "applied" as const },
        { ...appearanceAction, id: "nav-ghost", kind: "navigate" as const, fromMainChat: true, title: "幽灵导航" },
      ],
      live: {
        busy: false, activeTools: [], queuedCount: 0,
        runFailure: { reason: "model_error" as const, detail: '401 {"error":{"message":"invalid_api_key sk-testonly0000000000"}}' },
      },
    };
    const orderedHtml = renderPanel("identity", {
      snapshot: snap,
      error: "保存失败 api_key=secret-placeholder",
      memoryServiceSnapshot: {
        revision: 1, deviceName: "Mac", platform: "darwin", installed: true, running: false,
        connection: settings.blocks.memory.value,
        jobs: [{
          id: "j1", clientId: "tab-a", operation: "deploy", status: "failed", stage: "未完成",
          title: "部署 Hindsight", changes: [], deviceName: "Mac", createdAt: 1, updatedAt: 2,
        }],
        inputs: [],
      },
    });
    expect(orderedHtml.match(/kulo-message-motion/g)).toHaveLength(2);
    expect(orderedHtml.indexOf('aria-label="先前操作"')).toBeLessThan(orderedHtml.indexOf("第一轮"));
    expect(orderedHtml.indexOf("第一轮")).toBeLessThan(orderedHtml.indexOf('aria-label="本轮操作"'));
    expectLacks(orderedHtml, "幽灵导航", "sk-testonly0000000000", "secret-placeholder");
    expect(orderedHtml.indexOf('class="kulo-settings-assistant-pinned"'))
      .toBeLessThan(orderedHtml.indexOf('class="kulo-settings-assistant-scroll"'));
  });
});
