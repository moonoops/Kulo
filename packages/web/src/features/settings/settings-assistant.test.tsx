import fs from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { defaultRolePresets, type KuloSettingsView, type SettingsAssistantAction } from "@kulo/protocol";
import { makeSettings } from "../../../test/helpers/fixtures";
import { EMPTY_SETTINGS_ASSISTANT } from "../../kulo-api";
import { composerPlaceholder, KuloComposer } from "../../kulo-composer";
import { CAPABILITY_VIEWS } from "./capability-views";
import { canExecuteSettingsClientAction, getSettingsAssistantShortcuts, resolveSettingsAppearanceUndo } from "./settings-assistant-actions";
import { SettingsAssistantPanel } from "./settings-assistant-panel";
import { SETTINGS_MODULES } from "./settings-helpers";
import { KuloSettingsRail } from "./settings-rail";
import type { SettingsAssistantControls } from "./use-settings-assistant";

const settings = makeSettings({
  blocks: {
    roles: { value: defaultRolePresets() },
    model: { value: { baseUrl: "http://127.0.0.1:9/v1", apiMode: "openai-completions", defaultModel: "", thinkingLevel: "off", customProviders: [] } },
  },
});

const makeControls = (overrides: Partial<SettingsAssistantControls> = {}): SettingsAssistantControls => ({
  draft: "保留我的设置需求", setDraft: vi.fn(), clientId: "tab-a", appearance: "dark",
  attachments: [], enqueueFiles: vi.fn(), removeAttachment: vi.fn(), retryAttachment: vi.fn(), cancelAttachment: vi.fn(), restoreInput: vi.fn(),
  sending: false, switchingConversation: false, pendingActionId: null, unconfirmedSend: false, localAppearance: null,
  send: vi.fn(async () => {}), retrySend: vi.fn(async () => {}), subscribe: vi.fn(async () => {}),
  abort: vi.fn(async () => {}), createConversation: vi.fn(async () => true), selectConversation: vi.fn(async () => true),
  deleteConversation: vi.fn(async () => true), decide: vi.fn(async () => true), navigate: vi.fn(async () => {}),
  changeAppearance: vi.fn(), undoLocalAppearance: vi.fn(), ...overrides,
});

const appearanceAction: SettingsAssistantAction = {
  id: "appearance-1", kind: "appearance", title: "切换深色", changes: ["浅色 → 深色"],
  status: "pending", requiresConfirmation: false, canUndo: false,
  clientId: "tab-a", appearance: "dark", previousAppearance: "light",
};

describe("settings assistant action boundaries", () => {
  it("scopes shortcuts by module and capability view", () => {
    for (const mode of ["light", "dark", "system"] as const) {
      const app = getSettingsAssistantShortcuts("appearance", true, mode);
      expect(app.map((s) => s.label)).toEqual(["创建我的配色", "更换应用字体"]);
      expect(app.every((s) => s.kind === "prefill" && s.draft.length > 0)).toBe(true);
    }
    const modelShortcuts = getSettingsAssistantShortcuts("models", true, "dark");
    expect(modelShortcuts.map((s) => s.label)).toEqual(["自动接入供应商", "校准模型配置", "排查调用失败", "推荐本机模型"]);
    expect(modelShortcuts[3]?.kind).toBe("ask");
    expect(getSettingsAssistantShortcuts("capabilities", true, "dark", "image").map((s) => s.label)).toEqual(["从已有供应商添加", "添加图像模型", "调用规则"]);
    for (const { id } of SETTINGS_MODULES.filter((m) => !["appearance", "models", "workers", "capabilities"].includes(m.id))) {
      expect(getSettingsAssistantShortcuts(id, true, "dark")).toEqual([]);
    }
    for (const { id } of CAPABILITY_VIEWS.filter((v) => v.id !== "image")) {
      expect(getSettingsAssistantShortcuts("capabilities", true, "dark", id)).toEqual([]);
    }
  });

  it("gates client-side auto-execution and validates appearance undo", () => {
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
});

describe("settings assistant visible states", () => {
  const configured: KuloSettingsView = makeSettings({
    blocks: { model: { value: { ...settings.blocks.model.value, defaultModel: "test-model" } } },
  });

  it("restores unconfirmed model saves, disables switching when busy, and renders historical receipts read-only", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => (k === "kulo:model-configuration-save:tab-a" ? JSON.stringify({ clientId: "tab-a", expectedRevision: 3, commandId: "save-lost" }) : null),
    });
    try {
      const html = renderToStaticMarkup(<SettingsAssistantPanel module="models" agentName="Kulo" settings={settings} envs={[]} snapshot={EMPTY_SETTINGS_ASSISTANT} loaded connected error={null} controls={makeControls()} />);
      expect(html).toContain("重试确认保存");
      expect(html).not.toContain('class="kulo-settings-assistant-intro"');
      expect(renderToStaticMarkup(<SettingsAssistantPanel module="models" agentName="Kulo" settings={settings} envs={[]} snapshot={EMPTY_SETTINGS_ASSISTANT} loaded connected error={null} controls={makeControls({ clientId: "tab-b" })} />)).not.toContain("重试确认保存");
    } finally {
      vi.unstubAllGlobals();
    }

    const newBtn = (ctrl = makeControls(), connected = true, loaded = true, busy = false) =>
      renderToStaticMarkup(<SettingsAssistantPanel module="workers" agentName="Kulo" settings={settings} envs={[]} snapshot={{ ...EMPTY_SETTINGS_ASSISTANT, live: { ...EMPTY_SETTINGS_ASSISTANT.live, busy } }} loaded={loaded} connected={connected} error={null} controls={ctrl} />)
        .match(/<button\b[^>]*aria-label="新建设置对话"[^>]*>[\s\S]*?<\/button>/)?.[0];
    expect(newBtn()).not.toContain("disabled");
    for (const c of [makeControls({ sending: true }), makeControls({ switchingConversation: true }), makeControls({ unconfirmedSend: true }), makeControls({ pendingActionId: "a1" })]) {
      expect(newBtn(c)).toContain("disabled");
    }
    expect(newBtn(makeControls(), false)).toContain("disabled");
    expect(newBtn(makeControls(), true, false)).toContain("disabled");
    expect(newBtn(makeControls(), true, true, true)).toContain("disabled");

    const hist = renderToStaticMarkup(<SettingsAssistantPanel module="workers" agentName="Kulo" settings={settings} envs={[]}
      snapshot={{ ...EMPTY_SETTINGS_ASSISTANT, actions: [{ ...appearanceAction, historical: true, title: "早先记录", requiresConfirmation: true, canUndo: true }] }}
      loaded connected error={null} controls={makeControls()} />);
    expect(hist).toContain("历史记录");
    expect(hist).not.toContain("查看并确认");
    expect(hist).not.toContain(">撤销</button>");
  });

  it("renders rail greeting, shared composer, attachments, and honest model quick-action states", () => {
    const rail = renderToStaticMarkup(<KuloSettingsRail module="models" agentName="Kulo" settings={settings} envs={[]} assistant={EMPTY_SETTINGS_ASSISTANT} assistantLoaded={false} assistantError={null} connected assistantControls={makeControls()} />);
    expect(rail).not.toContain('role="tablist"');
    expect(rail).not.toMatch(/<h[1-6]\b/);
    expect(rail).toContain("想要构建什么样的能力？");
    expect(rail).toContain("先连接一个模型，即可开始对话。");

    const readyHtml = renderToStaticMarkup(<SettingsAssistantPanel module="models" agentName="Kulo" settings={configured} envs={[]} snapshot={EMPTY_SETTINGS_ASSISTANT} loaded connected error={null} controls={makeControls()} />);
    const mainComp = renderToStaticMarkup(<KuloComposer draftText="保留我的设置需求" onDraftTextChange={vi.fn()} attachments={[]} onEnqueueFiles={vi.fn()} onRemoveAttachment={vi.fn()} onSubmit={vi.fn()} connected />);
    expect(readyHtml.match(/<textarea\b[^>]*class="([^"]*)"/)?.[1]).toBe(mainComp.match(/<textarea\b[^>]*class="([^"]*)"/)?.[1]);
    expect(readyHtml).toContain(`placeholder="${composerPlaceholder()}"`);
    expect(readyHtml).not.toContain('aria-label="语音输入"');

    const att = { id: "f1", name: "config.txt", kind: "file" as const, mimeType: "text/plain", size: 20, url: "/api/uploads/f1" };
    const readyAtt = renderToStaticMarkup(<SettingsAssistantPanel module="models" agentName="Kulo" settings={configured} envs={[]} snapshot={EMPTY_SETTINGS_ASSISTANT} loaded connected error={null} controls={makeControls({ draft: "", attachments: [{ localId: "d1", status: "ready", ...att, attachment: att }] })} />);
    expect(readyAtt.match(/<button\b[^>]*aria-label="发送"[^>]*>/)?.[0]).not.toContain("disabled");

    const customProvider = { id: "api-demo", name: "Demo", api: "openai-completions" as const, baseUrl: "https://api.example.com/v1", models: [{ id: "m1", name: "M1" }] };
    const buttons = (s: KuloSettingsView) => renderToStaticMarkup(<SettingsAssistantPanel module="models" agentName="Kulo" settings={s} envs={[]} snapshot={EMPTY_SETTINGS_ASSISTANT} loaded connected error={null} controls={makeControls()} />)
      .match(/<button\b[^>]*class="[^"]*kulo-settings-assistant-suggestion[^"]*"[^>]*>/g) ?? [];
    expect(buttons(settings).map((b) => b.includes("disabled"))).toEqual([false, true, true, true]);
    const withProvider = makeSettings({ blocks: { model: { value: { ...settings.blocks.model.value, customProviders: [customProvider] } } } });
    expect(buttons(withProvider).map((b) => b.includes("disabled"))).toEqual([false, false, false, true]);
    const allReady = makeSettings({ blocks: { model: { value: { ...withProvider.blocks.model.value, defaultModel: "api-demo/m1" } } } });
    expect(buttons(allReady).every((b) => !b.includes("disabled"))).toBe(true);

    const composerCss = fs.readFileSync(path.resolve(import.meta.dirname, "../chat/composer-media.css"), "utf8");
    const kuloCss = fs.readFileSync(path.resolve(import.meta.dirname, "../../kulo.css"), "utf8");
    expect(kuloCss).toContain("container: kulo-composer / inline-size;");
    expect(composerCss).toContain("@container kulo-composer (max-width: 420px)");
  });

  it("orders actions inline with tool calls, omits empty wrappers, hides main-chat navigate ghosts, pins memory cards, and redacts errors", () => {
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
      live: { busy: false, activeTools: [], queuedCount: 0, runFailure: { reason: "model_error" as const, detail: '401 {"error":{"message":"invalid_api_key sk-testonly0000000000"}}' } },
    };
    const html = renderToStaticMarkup(<SettingsAssistantPanel module="identity" agentName="Kulo" settings={settings} envs={[]} snapshot={snap}
      memoryServiceSnapshot={{ revision: 1, deviceName: "Mac", platform: "darwin", installed: true, running: false, connection: settings.blocks.memory.value, jobs: [{ id: "j1", clientId: "tab-a", operation: "deploy", status: "failed", stage: "未完成", title: "部署 Hindsight", changes: [], deviceName: "Mac", createdAt: 1, updatedAt: 2 }], inputs: [] }}
      loaded connected error="保存失败 api_key=secret-placeholder" controls={makeControls()} />);
    expect(html.match(/kulo-message-motion/g)).toHaveLength(2);
    expect(html.indexOf('aria-label="先前操作"')).toBeLessThan(html.indexOf("第一轮"));
    expect(html.indexOf("第一轮")).toBeLessThan(html.indexOf('aria-label="本轮操作"'));
    expect(html).not.toContain("幽灵导航");
    expect(html).not.toContain("sk-testonly0000000000");
    expect(html).not.toContain("secret-placeholder");
    expect(html.indexOf('class="kulo-settings-assistant-pinned"')).toBeLessThan(html.indexOf('class="kulo-settings-assistant-scroll"'));
  });
});
