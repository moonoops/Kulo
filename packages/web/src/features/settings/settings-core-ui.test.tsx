import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { eq, makeAssistantControls, makeSettings, mo, noop, stubStorage, thr } from "../../../test/helpers/fixtures";
import { bDis, btn, cnt, has, ssr } from "../../../test/helpers/ssr-harness";
import { EMPTY_SETTINGS_ASSISTANT, KuloApiError } from "../../kulo-api";
import { composerPlaceholder, KuloComposer } from "../../kulo-composer";
import { setLanguage } from "../../kulo-i18n";
import { WorkbenchShell } from "../shell/workbench-shell";
import { AppearanceModule } from "./appearance-module";
import * as cv from "./capability-views";
import { ConcurrencyModule } from "./concurrency-module";
import { normalizeDesktopPreferences, type DesktopPreferencesBridge } from "./desktop-preferences";
import { ExternalClientsModule } from "./external-agents-list";
import { IdentityModule } from "./identity-module";
import { syncDesktopLocale, syncPresentationLanguage } from "./language-sync";
import { canExecuteSettingsClientAction, getSettingsAssistantShortcuts, resolveSettingsAppearanceUndo } from "./settings-assistant-actions";
import { SettingsAssistantPanel } from "./settings-assistant-panel";
import { SETTINGS_MODULES, acceptSettingsSnapshot } from "./settings-helpers";
import { SettingsNumberField, SettingsSaveBar, SettingsSection } from "./settings-layout";
import { KuloSettingsRail } from "./settings-rail";
import { SkillsModule, localizedSkillDescription } from "./skills-module";
import { roleMutationValue } from "./worker-role-settings";
import { WorkersModule } from "./workers-module";

afterEach(() => {
  setLanguage("zh-CN");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("settings layout, save activity, and snapshot acknowledgements", () => {
  it("renders SettingsSaveBar states & SettingsNumberField accessibility", () => {
    has(ssr(<SettingsSaveBar dirty busy saving={false} onDiscard={noop} />), ['inert=""'], ["data-pending", 'disabled=""']);
    const saving = ssr(<SettingsSaveBar dirty busy onDiscard={noop} />);
    has(saving, ['data-pending="true"', 'disabled=""'], ["inert"]);
    const saveBtn = saving.match(/<button\b[^>]*data-pending="true"[^>]*>/)?.[0];
    expect(saveBtn).not.toMatch(/\sdisabled=/);
    expect(saveBtn).toContain('tabindex="0"');
    has(ssr(<SettingsSaveBar dirty scopeLabel="Voice configuration" saveLabel="Save voice" onDiscard={noop} />),
      ['aria-label="Voice configuration"', "Save voice"]);
    expect(ssr(<SettingsSaveBar dirty={false} onDiscard={noop} />)).toBe("");

    const num = ssr(
      <SettingsNumberField label="Update interval" value={2} minValue={1} maxValue={365}
        unit="days" isPending onChange={noop} onCommit={noop} />,
    );
    has(num, [
      "kulo-settings-row--number", "number-field--secondary", 'aria-readonly="true"',
      'tabindex="0"', "Update interval", "days",
    ], ['disabled=""']);
    expect(num).toMatch(/aria-describedby="[^"]+"/);
  });

  it("accepts initial/same-revision settings and preserves newer sibling blocks", () => {
    const newer = {
      globalRevision: 9, blocks: { executor: { revision: 4 }, presentation: { revision: 3 } },
    } as P.KuloSettingsView;
    const delayed = {
      globalRevision: 8, blocks: { executor: { revision: 4 }, presentation: { revision: 2 } },
    } as P.KuloSettingsView;
    expect(acceptSettingsSnapshot(newer, delayed)).toBe(newer);
    expect(acceptSettingsSnapshot(delayed, newer)).toBe(newer);
    const first = { globalRevision: 1 } as P.KuloSettingsView;
    const refreshed = { ...first, history: [] } as P.KuloSettingsView;
    expect(acceptSettingsSnapshot(null, first)).toBe(first);
    expect(acceptSettingsSnapshot(first, refreshed)).toBe(refreshed);
  });
});

describe("settings controls and layout accessibility", () => {
  const settings = makeSettings({ blocks: { roles: { revision: 1, value: P.defaultRolePresets() } } });

  it("renders appearance, named sections, role switches, runtime/identity, shell", () => {
    const app = ssr(<AppearanceModule />);
    cnt(app, /aria-haspopup="listbox"/g, 3);
    cnt(app, /class="[^"]*\bkulo-settings-row\b/g, 8);
    has(app, ["跟随系统", "中 · 14 px", "中文", "自动切换形象", "系统通知"], ['type="radio"', 'type="range"']);

    const sections = ssr(
      <>
        <SettingsSection title="模型连接"><span>a</span></SettingsSection>
        <SettingsSection title="运行策略"><span>b</span></SettingsSection>
      </>,
    );
    const ids = [...sections.matchAll(/<section\b[^>]*aria-labelledby="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(sections).toContain(`<h2 id="${id}"`);

    const withExt: P.KuloSettingsView = {
      ...settings,
      externalClients: { "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 123, models: [], updatedAt: 123 } },
      blocks: {
        ...settings.blocks,
        roles: {
          revision: 2,
          value: {
            ...settings.blocks.roles.value,
            "external-codex": {
              id: "external-codex", label: "本机 Codex", whenToUse: "代码", prompt: "外部",
              enabled: true, externalClientId: "codex:local", external: { kind: "codex", envId: "local", verifiedAt: 123 },
            },
          },
        },
      },
    };
    const wHtml = ssr(<WorkersModule settings={withExt} onSettingsUpdated={noop} />);
    cnt(wHtml, /aria-label="启用/g, Object.keys(settings.blocks.roles.value).length + 1);
    expect(wHtml).toContain("Codex @ local");
    expect(ssr(<ExternalClientsModule settings={withExt} onSettingsUpdated={noop} />)).toContain("连接客户端");

    const conc = ssr(<ConcurrencyModule settings={settings} onSettingsUpdated={noop} />);
    cnt(conc, /<input\b[^>]*inputMode="numeric"[^>]*>/gi, 4);
    cnt(conc, /<button\b/g, 4);
    has(conc, ["接收新任务", "执行权限", "执行权限说明", "协作并发上限", "超时检查说明", "已完成任务显示时长"], ['aria-invalid="true"', "并发子智能体上限"]);
    setLanguage("en");
    has(ssr(<ConcurrencyModule settings={settings} onSettingsUpdated={noop} />), ["Collaboration concurrency limit"], ["Concurrent subagent limit"]);
    setLanguage("zh-CN");

    const identity = ssr(<IdentityModule settings={settings} onSettingsUpdated={noop} />);
    expect(identity).toContain("启用长期记忆");
    cnt(identity, /data-inert="true"/g, 3);

    for (const [autoArchiveEnabled, autoArchiveDays, count] of [[undefined, undefined, 4], [true, 14, 4], [false, 30, 3]] as const) {
      const s = makeSettings({
        blocks: { executor: { value: { ...settings.blocks.executor.value, autoArchiveEnabled, autoArchiveDays } } },
      });
      cnt(ssr(<ConcurrencyModule settings={s} onSettingsUpdated={noop} />), /<input\b[^>]*inputMode="numeric"[^>]*>/gi, count);
    }

    for (const [hours, mode, wantHours, wantMode] of [
      [undefined, undefined, "3 小时", "隔离沙箱"],
      [6, "trusted", "6 小时", "本机信任"],
      [null, "sandboxed", "一直显示", "隔离沙箱"],
    ] as const) {
      const s = makeSettings({
        blocks: {
          executor: {
            value: {
              ...settings.blocks.executor.value,
              completedTaskDisplayHours: hours,
              ...(mode ? { executionTrustMode: mode } : {}),
            },
          },
        },
      });
      const concHtml = ssr(<ConcurrencyModule settings={s} onSettingsUpdated={noop} />);
      const triggers = [...concHtml.matchAll(/<button\b[^>]*aria-haspopup="listbox"[^>]*>([\s\S]*?)<\/button>/g)];
      expect(triggers[0]?.[1]).toContain(wantMode);
      expect(triggers[1]?.[1]).toContain(wantHours);
    }

    const shellProps = {
      sizeClass: "expanded" as const, leftCollapsed: false, rightCollapsed: false, sheet: undefined, onCloseSheet: noop,
      leftLabel: "导航", rightLabel: "辅助", leftControl: <span />, titlebarContent: <h1>设置</h1>,
      rightControl: <span />, leftContent: <span />, centerContent: <span>main</span>, rightContent: <span>aux</span>,
    };
    has(ssr(<WorkbenchShell {...shellProps} settingsMode />), ["kulo-workbench-settings-rail", 'data-layout="settings"']);
    expect(ssr(<WorkbenchShell {...shellProps} settingsMode rightCollapsed />)
      .match(/<aside\b[^>]*class="kulo-workbench-rail kulo-workbench-settings-rail"[^>]*>/)?.[0]).toContain('data-collapsed="true"');
    expect(ssr(<WorkbenchShell {...shellProps} settingsMode sizeClass="compact" />)).not.toContain("aux");
  });
});

describe("built-in localization and desktop locale sync", () => {
  const settingsFor = (language?: "zh-CN" | "en", roles = P.defaultRolePresets("en")) => makeSettings({
    blocks: { presentation: { revision: 1, value: { agentName: "Kulo", workbenchName: "Kulo's table", ...(language ? { language } : {}) } }, roles: { revision: 1, value: roles } },
  });

  it("localizes skills, roles, and capability prompts across zh-CN/en", () => {
    const genui: P.SkillRecord = {
      id: "genui-cards", name: "genui-cards", description: "raw", source: "builtin", version: "v1",
      enabled: true, audiences: ["chat", "settings"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
    };
    const custom: P.SkillRecord = { ...genui, id: "custom", name: "custom", description: "Custom desc.", source: "local" };
    has(ssr(<SkillsModule snapshot={{ revision: 1, skills: [genui, custom] }} connected onRefresh={vi.fn()} />), ["交互式结构化卡片", "Custom desc."]);
    setLanguage("en");
    expect(ssr(<SkillsModule snapshot={{ revision: 1, skills: [genui, custom] }} connected onRefresh={vi.fn()} />)).toContain("interactive structured HeroUI v3 cards");
    expect(localizedSkillDescription(custom, "zh-CN")).toBe("Custom desc.");

    const s = settingsFor(undefined, {
      ...P.defaultRolePresets("en"),
      coder: { ...P.defaultRolePresets("en").coder!, label: "My Coder", prompt: "Custom lint." },
    });
    setLanguage("zh-CN");
    expect(ssr(<WorkersModule settings={s} onSettingsUpdated={vi.fn()} />)).toContain("侦察员");
    setLanguage("en");
    expect(ssr(<WorkersModule settings={s} onSettingsUpdated={vi.fn()} />)).toContain("Scout");
    eq([
      roleMutationValue(s.blocks.roles.value, { kind: "restore", language: "zh-CN" }).scout?.label,
      roleMutationValue(s.blocks.roles.value, { kind: "restore", language: "en" }).scout?.label,
    ], ["侦察员", "Scout"]);

    setLanguage("zh-CN");
    eq([cv.getAddImagePrompt(), cv.getImageRoutingPrompt()], [cv.ADD_IMAGE_PROMPT, cv.IMAGE_ROUTING_PROMPT]);

    setLanguage("en");
    eq([cv.getAddImagePrompt(), cv.getImageRoutingPrompt()], [cv.ADD_IMAGE_PROMPT_EN, cv.IMAGE_ROUTING_PROMPT_EN]);
    eq([cv.isAddImagePrompt(cv.ADD_IMAGE_PROMPT), cv.isAddImagePrompt(cv.ADD_IMAGE_PROMPT_EN),
      cv.isImageRoutingPrompt(cv.IMAGE_ROUTING_PROMPT), cv.isImageRoutingPrompt(cv.IMAGE_ROUTING_PROMPT_EN)], [true, true, true, true]);
  });

  it("syncs Hub presentation language with 409 retry and Electron locale IPC", async () => {
    const initial = settingsFor();
    initial.blocks.presentation.value = { agentName: "Kulo", workbenchName: "Kulo's table" };
    const updated = settingsFor("en");
    updated.blocks.presentation.revision = 2;
    const desktopSet = vi.fn(async (p) => ({ backgroundRunning: true, locale: p.locale }));
    const bridge: DesktopPreferencesBridge = { get: vi.fn(), set: desktopSet };
    vi.stubGlobal("window", { kuloDesktop: { preferences: bridge } });
    const save = vi.fn().mockResolvedValue({ settings: updated }), getSettings = vi.fn(), onUpdated = vi.fn();

    await syncPresentationLanguage(initial, "en", onUpdated, { getSettings, saveSettingsBlock: save });
    expect(desktopSet).toHaveBeenCalledWith({ locale: "en" });
    expect(save).toHaveBeenCalledWith("presentation", 1, { agentName: "Kulo", workbenchName: "Kulo's table", language: "en" });
    expect(onUpdated).toHaveBeenCalledWith(updated);

    save.mockClear();
    desktopSet.mockClear();
    await syncPresentationLanguage(updated, "en", onUpdated, { getSettings, saveSettingsBlock: save });
    expect(save).not.toHaveBeenCalled();
    expect(desktopSet).toHaveBeenCalledWith({ locale: "en" });

    const latest = settingsFor(), resolved = settingsFor("zh-CN");
    latest.blocks.presentation = { revision: 5, value: { agentName: "Renamed Kulo", workbenchName: "Kulo's table" } };
    resolved.blocks.presentation = { revision: 6, value: { agentName: "Renamed Kulo", workbenchName: "Kulo's table", language: "zh-CN" } };
    const conflictSave = vi.fn().mockRejectedValueOnce(new KuloApiError(409, "conflict")).mockResolvedValueOnce({ settings: resolved });
    getSettings.mockResolvedValue(latest);
    await syncPresentationLanguage(initial, "zh-CN", onUpdated, { getSettings, saveSettingsBlock: conflictSave });
    expect(desktopSet).toHaveBeenLastCalledWith({ locale: "zh-CN" });
    expect(conflictSave).toHaveBeenLastCalledWith("presentation", 5, { agentName: "Renamed Kulo", workbenchName: "Kulo's table", language: "zh-CN" });

    vi.unstubAllGlobals();
    expect(await syncDesktopLocale("en")).toBe(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(noop);
    desktopSet.mockRejectedValueOnce(new Error("ipc down"));
    expect(await syncDesktopLocale("en", bridge)).toBe(false);
    expect(warn).toHaveBeenCalled();
    mo(normalizeDesktopPreferences({ backgroundRunning: true, locale: "en" }), { locale: "en" });
    thr(() => normalizeDesktopPreferences({ backgroundRunning: true, locale: "fr" }));
  });
});

describe("settings assistant boundaries and visible states", () => {
  const settings = makeSettings({
    blocks: {
      roles: { value: P.defaultRolePresets() },
      model: { value: { baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", defaultModel: "", thinkingLevel: "off", customProviders: [] } },
    },
  });
  const mc = (o = {}) => makeAssistantControls({ draft: "保留我的设置需求", ...o });
  const appearanceAction: P.SettingsAssistantAction = {
    id: "appearance-1", kind: "appearance", title: "切换深色", changes: ["浅色 → 深色"],
    status: "pending", requiresConfirmation: false, canUndo: false, clientId: "tab-a", appearance: "dark", previousAppearance: "light",
  };
  const renderPanel = (module: Parameters<typeof SettingsAssistantPanel>[0]["module"], over: Partial<Parameters<typeof SettingsAssistantPanel>[0]> = {}) => ssr(
    <SettingsAssistantPanel module={module} agentName="Kulo" settings={over.settings ?? settings} envs={[]}
      snapshot={over.snapshot ?? EMPTY_SETTINGS_ASSISTANT} loaded={over.loaded ?? true} connected={over.connected ?? true}
      error={over.error ?? null} controls={over.controls ?? mc()} memoryServiceSnapshot={over.memoryServiceSnapshot} />,
  );

  it("offers direct controls with one chat app and keeps drafts, existing approvals and opt-in settings chat", () => {
    const mainBrain: P.MainBrainConfig = { provider: "acp:antigravity", modelId: "neon", thinkingLevel: "medium" };
    const direct = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value, mainBrain, defaultProvider: "" } } } });
    const fresh = { settings: direct, controls: mc({ draft: "" }) };
    const noChat = ["先连接一个模型", "连接模型", "新建设置对话", "创建我的配色", "推荐本机模型"];
    has(renderPanel("appearance", fresh), ["切换为浅色", "管理授权"], [...noChat, "<textarea", "设置对话历史"]);
    has(renderPanel("connections", fresh), ["切换为浅色"], [...noChat, "管理授权"]);
    has(renderPanel("workers", fresh), ["连接 Agent 客户端"], noChat);
    has(renderPanel("models", fresh), ["自动接入供应商"], noChat);
    const preserved = renderPanel("appearance", {
      settings: direct, snapshot: {
        ...EMPTY_SETTINGS_ASSISTANT, topicId: "settings:1",
        conversations: [{ topicId: "settings:1", title: "旧会话", createdAt: 1, updatedAt: 2 }],
        actions: [{ id: "old", kind: "settings", status: "pending", requiresConfirmation: true, canUndo: false, title: "移除连接", changes: [] }],
      },
    });
    has(preserved, ["保留我的设置需求", "设置对话历史", "查看并确认", "取消", "草稿已保留"], noChat);
    expect(bDis(preserved, "发送")).toBe(true);
    const both = makeSettings({ blocks: { model: { value: { ...direct.blocks.model.value, defaultModel: "test-model" } } } });
    const chat = renderPanel("appearance", { settings: both });
    has(chat, ["创建我的配色", "新建设置对话", "保留我的设置需求"], ["管理授权"]);
    expect(bDis(chat, "发送")).toBe(false);
  });

  it("scopes shortcuts and gates client auto-execution + undo", () => {
    for (const mode of ["light", "dark", "system"] as const) {
      const app = getSettingsAssistantShortcuts("appearance", true, mode);
      eq(app.map((s) => s.label), ["创建我的配色", "更换应用字体"]);
      expect(app.every((s) => s.kind === "prefill" && s.draft.length > 0)).toBe(true);
    }
    const ms = getSettingsAssistantShortcuts("models", true, "dark");
    eq(ms.map((s) => s.label), ["自动接入供应商", "校准模型配置", "排查调用失败", "推荐本机模型"]);
    expect(ms[3]?.kind).toBe("ask");
    eq(getSettingsAssistantShortcuts("capabilities", true, "dark", "image").map((s) => s.label), ["从已有供应商添加", "添加图像模型", "调用规则"]);
    for (const { id } of SETTINGS_MODULES.filter((m) => !["appearance", "models", "workers", "capabilities"].includes(m.id))) {
      eq(getSettingsAssistantShortcuts(id, true, "dark"), []);
    }
    for (const { id } of cv.CAPABILITY_VIEWS.filter((v) => v.id !== "image")) {
      eq(getSettingsAssistantShortcuts("capabilities", true, "dark", id), []);
    }

    expect(canExecuteSettingsClientAction(appearanceAction, "tab-a")).toBe(true);
    for (const [act, cid] of [
      [appearanceAction, "tab-b"], [{ ...appearanceAction, requiresConfirmation: true }, "tab-a"],
      [{ ...appearanceAction, historical: true }, "tab-a"], [{ ...appearanceAction, status: "applied" as const }, "tab-a"],
    ] as const) expect(canExecuteSettingsClientAction(act, cid)).toBe(false);
    eq([resolveSettingsAppearanceUndo(appearanceAction, "dark", "tab-a"), resolveSettingsAppearanceUndo(appearanceAction, "light", "tab-a")], ["light", "light"]);
    thr(() => resolveSettingsAppearanceUndo(appearanceAction, "system", "tab-a"), "外观已再次修改");
    thr(() => resolveSettingsAppearanceUndo(appearanceAction, "dark", "tab-b"), "执行此修改的窗口");
  });

  it("restores saves, disables busy switching, renders receipts/quick-actions, redacts errors", () => {
    const configured = makeSettings({
      blocks: { model: { value: { ...settings.blocks.model.value, defaultModel: "test-model" } } },
    });
    const saveSeed = JSON.stringify({ clientId: "tab-a", expectedRevision: 3, commandId: "save-lost" });
    stubStorage("sessionStorage", [["kulo:model-configuration-save:tab-a", saveSeed]]);
    has(renderPanel("models"), ["重试确认保存"], ['class="kulo-settings-assistant-intro"']);
    expect(renderPanel("models", { controls: mc({ clientId: "tab-b" }) })).not.toContain("重试确认保存");
    vi.unstubAllGlobals();

    const newDis = (controls = mc(), connected = true, loaded = true, busy = false) => bDis(
      renderPanel("workers", { controls, connected, loaded, snapshot: { ...EMPTY_SETTINGS_ASSISTANT, live: { ...EMPTY_SETTINGS_ASSISTANT.live, busy } } }),
      "新建设置对话",
    );
    expect(newDis()).toBe(false);
    for (const args of [
      [mc({ sending: true })], [mc({ switchingConversation: true })], [mc({ unconfirmedSend: true })],
      [mc({ pendingActionId: "a1" })], [mc(), false], [mc(), true, false], [mc(), true, true, true],
    ] as Array<[ReturnType<typeof mc>?, boolean?, boolean?, boolean?]>) expect(newDis(...args)).toBe(true);

    has(renderPanel("workers", {
      snapshot: { ...EMPTY_SETTINGS_ASSISTANT, actions: [{ ...appearanceAction, historical: true, title: "早先记录", requiresConfirmation: true, canUndo: true }] },
    }), ["历史记录"], ["查看并确认", ">撤销</button>"]);

    const rail = ssr(<KuloSettingsRail module="models" agentName="Kulo" settings={settings} envs={[]}
      assistant={EMPTY_SETTINGS_ASSISTANT} assistantLoaded={false} assistantError={null} connected assistantControls={mc()} />);
    has(rail, ["想要构建什么样的能力？", "先连接一个模型，即可开始对话。"], ['role="tablist"']);
    expect(rail).not.toMatch(/<h[1-6]\b/);

    const readyHtml = renderPanel("models", { settings: configured });
    const mainComp = ssr(<KuloComposer draftText="保留我的设置需求" onDraftTextChange={vi.fn()} attachments={[]}
      onEnqueueFiles={vi.fn()} onRemoveAttachment={vi.fn()} onSubmit={vi.fn()} connected />);
    expect(readyHtml.match(/<textarea\b[^>]*class="([^"]*)"/)?.[1]).toBe(mainComp.match(/<textarea\b[^>]*class="([^"]*)"/)?.[1]);
    has(readyHtml, [`placeholder="${composerPlaceholder()}"`], ['aria-label="语音输入"']);

    const att = { id: "f1", name: "config.txt", kind: "file" as const, mimeType: "text/plain", size: 20, url: "/api/uploads/f1" };
    expect(btn(renderPanel("models", {
      settings: configured, controls: mc({ draft: "", attachments: [{ localId: "d1", status: "ready", ...att, attachment: att }] }),
    }), "发送")).not.toContain("disabled");

    const customProvider = {
      id: "api-demo", name: "Demo", api: "openai-completions" as const,
      baseUrl: "https://api.example.com/v1", models: [{ id: "m1", name: "M1" }],
    };
    const buttons = (s: P.KuloSettingsView) =>
      renderPanel("models", { settings: s })
        .match(/<button\b[^>]*class="[^"]*kulo-settings-assistant-suggestion[^"]*"[^>]*>/g) ?? [];
    eq(buttons(settings).map((b) => b.includes("disabled")), [false, true, true, true]);
    const withP = makeSettings({
      blocks: { model: { value: { ...settings.blocks.model.value, customProviders: [customProvider] } } },
    });
    eq(buttons(withP).map((b) => b.includes("disabled")), [false, false, false, true]);
    const allReady = makeSettings({
      blocks: { model: { value: { ...withP.blocks.model.value, defaultModel: "api-demo/m1" } } },
    });
    expect(buttons(allReady).every((b) => !b.includes("disabled"))).toBe(true);

    expect(fs.readFileSync(path.resolve(import.meta.dirname, "../../kulo.css"), "utf8"))
      .toContain("container: kulo-composer / inline-size;");
    expect(fs.readFileSync(path.resolve(import.meta.dirname, "../chat/composer-media.css"), "utf8"))
      .toContain("@container kulo-composer (max-width: 420px)");

    const orderedHtml = renderPanel("identity", {
      snapshot: {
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
      },
      error: "保存失败 api_key=secret-placeholder",
      memoryServiceSnapshot: {
        revision: 1, deviceName: "Mac", platform: "darwin", installed: true, running: false, connection: settings.blocks.memory.value,
        jobs: [{ id: "j1", clientId: "tab-a", operation: "deploy", status: "failed", stage: "未完成", title: "部署 Hindsight", changes: [], deviceName: "Mac", createdAt: 1, updatedAt: 2 }],
        inputs: [],
      },
    });
    cnt(orderedHtml, /kulo-message-motion/g, 2);
    expect(orderedHtml.indexOf('aria-label="先前操作"')).toBeLessThan(orderedHtml.indexOf("第一轮"));
    expect(orderedHtml.indexOf("第一轮")).toBeLessThan(orderedHtml.indexOf('aria-label="本轮操作"'));
    has(orderedHtml, [], ["幽灵导航", "sk-testonly0000000000", "secret-placeholder"]);
    expect(orderedHtml.indexOf('class="kulo-settings-assistant-pinned"'))
      .toBeLessThan(orderedHtml.indexOf('class="kulo-settings-assistant-scroll"'));
  });
});
