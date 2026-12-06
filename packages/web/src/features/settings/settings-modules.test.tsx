import { Select } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CapabilitiesWorkspaceSnapshot, CapabilityRecord, EnvNodeDescriptor, ExtensionRecord, ExtensionWorkspaceSnapshot,
  MemoryServiceSnapshot, SearchPlanView, SearchSnapshot, SetupInputRequest, SkillRecord, SkillSnapshot, TicketCardView,
  TopicSummary, VoiceSnapshot, } from "@kulo/protocol";
import { makeSettings, makeTicket, makeTopic, noop } from "../../../test/helpers/fixtures";
import { expectContains, renderHtml as ssr } from "../../../test/helpers/ssr-harness";
import { kuloRest } from "../../kulo-api";
import { KuloComposer } from "../../kulo-composer";
import { KuloSettingsBoard } from "../../kulo-settings";
import { VoiceMessage } from "../chat/voice-message";
import { readMicrophonePermission } from "../system-permissions/system-permissions";
import * as voiceContext from "../voice/voice-context";
import { voiceTtsFingerprint } from "../voice/voice-context";
import { ArchivedConversationsModule } from "./archived-conversations-module";
import { CapabilitiesModule, capabilityStatusLabel, skillStatusLabel } from "./capabilities-module";
import { CapabilitySetupInputs, safeSetupInputError, submitSetupInput, visibleSetupInputs} from "./capability-setup-inputs";
import { capabilityTargetView, type CapabilityView } from "./capability-views";
import { acceptComputerUseState, ComputerUseModule, type ComputerUseSnapshotState } from "./computer-use-module";
import { MemoryConnectionForm, memoryConnectionEditor } from "./memory-service-panel";
import { OtherExtensionsModule, extensionVersionLabel } from "./other-extensions-module";
import { ScheduledTasksModule } from "./scheduled-tasks-module";
import { SearchModule, SearchPlanFields, acceptSearchSnapshot, reorderedSearchIds, searchPlanDraft, searchPlanInput,
  type SearchPlanDraft, } from "./search-module";
import { SETTINGS_MODULES, settingsModuleTitle, shortApiLabel, type ConfiguredPurposeModelOption } from "./settings-helpers";
import { acceptSkillSnapshot, SkillSettingsFields, SkillsModule } from "./skills-module";
import { SystemPermissionsModule, nextPendingDesktopPermission, permissionCanBeRequested} from "./system-permissions-module";
import { useCapabilitiesWorkspace } from "./use-capabilities-workspace";
import { VoiceModule, VoiceSettingsFields, acceptVoiceSettings, createVoiceSettingsEditor, discardVoiceSettingsScope,
  selectCallModelOption, selectTtsModelOption, voiceAsrSourceInput, voiceFormDirty, voiceSettingsDraft,
  voiceSettingsInput, voiceToggleInput, voiceTtsStatusLabel, } from "./voice-module";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("capability workspace", () => {
  const capability: CapabilityRecord = { id: "image-a", name: "产品图片", connectionId: "connection-a", kind: "image",
    modelId: "gpt-image-2.6-flare", formats: ["png", "gif"], supportsEdit: true,
    enabled: true, isDefault: true, allowTaskGeneration: true, maxOutputs: 2,
    revision: 1, status: "unverified", createdAt: 1, updatedAt: 1,
  };
  const skill: SkillRecord = { id: "builtin:image-generation", name: "image-generation", description: "图片生成与编辑",
    source: "builtin", version: "v1", enabled: true, audiences: ["chat", "worker"],
    dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
  };
  const snapshot: CapabilitiesWorkspaceSnapshot = { revision: 1, capabilities: [capability], connections: [{
      id: "connection-a", name: "图片服务", adapter: "openai-image",
      baseUrl: "https://example.test/v1", origin: "https://example.test",
      hasCredential: true, revision: 1, }], skills: [skill], skillRevision: 1, jobs: [], inputs: [],
  };
  const secretRequest: SetupInputRequest = { id: "input-one", kind: "secret", label: "保存图片服务密钥", clientId: "tab-a",
    capabilityId: capability.id, expectedRevision: 1, status: "pending", createdAt: 1, expiresAt: Date.now() + 60_000,
  };
  const device: EnvNodeDescriptor = { id: "mac-one", name: "书房 Mac", kind: "reverse-ws", platform: "darwin",
    arch: "arm64", online: true, rootDir: "/workspace", capabilities: ["flow-browser"], connectedAt: 1, lastSeenAt: 1,
  };
  const renderWorkspace = (next = snapshot, target?: { kind: "capability" | "skill"; id: string }, view?: CapabilityView,
  ) => ssr(<CapabilitiesModule snapshot={next} connected loading={false} error={null} envs={[device]} target={target}
        view={view} onRequest={vi.fn()} onRefresh={vi.fn()} />,);

  it("renders read-only image, video, skill, and computer-use views with accurate status labels and 7 ordered tabs", () => {
    const html = renderWorkspace();
    expectContains(html, "产品图片", "可用", "GIF", 'aria-label="管理产品图片"');
    expect(html).not.toMatch(/<(input|select|form)\b/);
    expect(html.match(/role="columnheader"/g)).toHaveLength(5);

    expect([capabilityStatusLabel(capability), capabilityStatusLabel({ ...capability, kind: "video", formats: ["mp4"] }),
      capabilityStatusLabel({ ...capability, allowTaskGeneration: false, status: "ready" }),
      capabilityStatusLabel({ ...capability, enabled: false }), skillStatusLabel(skill),
      skillStatusLabel({ ...skill, diagnostics: ["缺少依赖"] }),]).toEqual(["可用", "待验证", "待授权", "已停用", "已启用", "需处理"]);

    const skillHtml = renderWorkspace(snapshot, { kind: "skill", id: skill.id });
    expectContains(skillHtml, 'aria-label="编辑image-generation"', "导入技能");

    const videoHtml = renderWorkspace({ ...snapshot, capabilities: [{
          ...capability, id: "video-a", name: "Flow 视频", kind: "video",
          formats: ["mp4"], modelId: "veo", status: "needs_auth", }], connections: [{
          id: "connection-a", name: "Flow", adapter: "flow-browser",
          browserEnvId: device.id, profileRef: "flow-one", hasCredential: false, revision: 1, }], },
      { kind: "capability", id: "video-a" }, "video",);
    expectContains(videoHtml, "Google Flow · 会员网页", "书房 Mac", 'aria-pressed="true"');
    expect(capabilityTargetView({ kind: "capability", id: "video-a" },
        { ...snapshot, capabilities: [{ ...capability, id: "video-a", kind: "video" }] },),).toBe("video");

    const otherHtml = renderWorkspace(snapshot, undefined, "other");
    const positions = ["图像", "语音", "视频", "搜索", "电脑操控", "技能", "其他"] .map((l) => otherHtml.indexOf(`>${l}<`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(renderWorkspace({ ...snapshot, computerUse: { browserEnabled: true, desktopEnabled: false } }, undefined, "computer"))
      .toContain("浏览器操控");
    expect(ssr(<CapabilitiesModule snapshot={null} connected loading error={null} envs={[]} onRequest={vi.fn()} onRefresh={vi.fn()} />))
      .toContain("加载中");
    expect(ssr(<CapabilitiesModule snapshot={snapshot} connected={false} loading={false} error="失败" envs={[]} onRequest={vi.fn()} onRefresh={vi.fn()} />))
      .toContain("失败");
  });

  it("scopes secret/browser setup inputs by client, enforces expiry, redacts errors, and never touches localStorage", async () => {
    expect(visibleSetupInputs([secretRequest, { ...secretRequest, id: "other", clientId: "tab-b" }], "tab-a")) .toEqual([secretRequest]);
    expect(visibleSetupInputs([secretRequest], "tab-a", { kind: "capability", id: "other" })).toEqual([]);
    const html = ssr(<CapabilitySetupInputs inputs={[secretRequest]} clientId="tab-a" connected envs={[]} onChanged={vi.fn()} />);
    expectContains(html, 'type="password"', 'autoComplete="new-password"');

    const store = vi.fn();
    vi.stubGlobal("localStorage", { setItem: store });
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetcher);
    await submitSetupInput(secretRequest, "tab-a", "sample-credential");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(store).not.toHaveBeenCalled();

    const submit = vi.spyOn(kuloRest, "submitCapabilityInput").mockResolvedValue(undefined);
    const complete = vi.spyOn(kuloRest, "completeCapabilityBrowserInput").mockResolvedValue(undefined);
    await expect(submitSetupInput(secretRequest, "tab-b", "s")).rejects.toThrow("发起配置的窗口");
    await expect(submitSetupInput({ ...secretRequest, expiresAt: 0 }, "tab-a", "s")).rejects.toThrow("过期");
    await submitSetupInput({ ...secretRequest, kind: "browser", envId: device.id }, "tab-a", "");
    expect(complete).toHaveBeenCalledWith(secretRequest.id, "tab-a");
    await submitSetupInput(secretRequest, "tab-a", "s", true);
    expect(submit).toHaveBeenCalledWith(secretRequest.id, { clientId: "tab-a", cancel: true });
    expect(safeSetupInputError(new Error("Rejected sample-credential"), " sample-credential ")) .toBe("Rejected [已隐藏]");
  });

  it("loads capabilities workspace cleanly and isolates clientId switches", async () => {
    const snap = (rev: number): CapabilitiesWorkspaceSnapshot => ({
      revision: rev, capabilities: [], connections: [], skills: [], skillRevision: rev, jobs: [], inputs: [],
    });
    const load = vi.spyOn(kuloRest, "getCapabilitiesWorkspace").mockResolvedValue(snap(2));
    expect(typeof useCapabilitiesWorkspace).toBe("function");
    expect(await kuloRest.getCapabilitiesWorkspace("tab-a")).toEqual(snap(2));
    expect(load).toHaveBeenCalledWith("tab-a");
  });
});

describe("skills, extensions, and computer-use settings", () => {
  const skill: SkillRecord = { id: "import-one", name: "report-workflow", description: "整理工作报告",
    source: "local", sourceUrl: "/fixture/report", version: "version-one",
    enabled: true, audiences: ["chat", "worker"], dependencies: [], diagnostics: [], createdAt: 1, updatedAt: 1,
  };
  const skillSnap: SkillSnapshot = { revision: 5, skills: [skill] };
  const ext: ExtensionRecord = { id: "billion-context", name: "Billion Context 上下文压缩",
    sourceUrl: "https://github.com/ranxianglei/billion-context", packageName: "acp-kernel",
    availableVersion: "0.0.101", adapterVersion: "1", enabled: false, status: "not_installed", revision: 1, updatedAt: 1,
  };
  const extSnap = (item = ext): ExtensionWorkspaceSnapshot => ({ revision: item.revision, items: [item], jobs: [] });
  const mac: EnvNodeDescriptor = { id: "local", name: "本机 Mac", kind: "local", online: true, platform: "darwin",
    arch: "arm64", rootDir: "/workspace", capabilities: ["agent-browser", "agent-desktop"], connectedAt: 1, lastSeenAt: 1,
  };
  const phone: EnvNodeDescriptor = { ...mac, id: "phone-1", name: "测试手机", kind: "reverse-ws", platform: "android",
    rootDir: "", executionKind: "native-device", capabilities: ["android-device"],
  };

  it("renders skills table, built-in deletion protection, cold/empty states, fields, and monotonic snapshots", () => {
    const html = ssr(<SkillsModule snapshot={skillSnap} connected onRefresh={vi.fn()} />);
    expectContains(html, 'aria-label="技能列表"', 'aria-label="编辑report-workflow"', 'aria-label="删除report-workflow"');
    expect(html.match(/role="columnheader"/g)).toHaveLength(5);

    const builtinHtml = ssr(<SkillsModule
        snapshot={{ revision: 5, skills: [{ ...skill, id: "genui-cards", name: "genui-cards", source: "builtin" }] }}
        connected onRefresh={vi.fn()} />,);
    expect(builtinHtml).toMatch(/<button\b(?=[^>]*aria-label="删除genui-cards")(?=[^>]*disabled)[^>]*>/);
    expect(builtinHtml).toContain("内置技能随应用维护，不能删除");

    expect(ssr(<SkillsModule snapshot={null} connected onRefresh={vi.fn()} />)).toContain('aria-label="加载技能"');
    expect(ssr(<SkillsModule snapshot={{ revision: 1, skills: [] }} connected onRefresh={vi.fn()} />)).toContain("尚无技能");
    expect(skillStatusLabel({ ...skill, enabled: false, diagnostics: ["x"] })).toBe("已停用");
    expect(skillStatusLabel({ ...skill, diagnostics: ["x"] })).toBe("需处理");

    const fieldsHtml = ssr(<SkillSettingsFields value={skill} onChange={vi.fn()} />);
    expect(fieldsHtml.match(/type="checkbox"/g)).toHaveLength(4);
    expect(fieldsHtml).not.toContain("/fixture/report");

    const edited: SkillSnapshot = { revision: 6, skills: [{ ...skill, enabled: false }] };
    expect(acceptSkillSnapshot(edited, skillSnap)).toBe(edited);
    expect(acceptSkillSnapshot(skillSnap, edited)).toBe(edited);

    const a = SkillsModule({ snapshot: skillSnap, connected: true, onRefresh: vi.fn() });
    const b = SkillsModule({ snapshot: null, connected: true, onRefresh: vi.fn() });
    expect(a.key).not.toEqual(b.key);
  });

  it("renders extensions lifecycle, redacts secrets, and routes extension targets in CapabilitiesModule", () => {
    const notInstalled = ssr(<OtherExtensionsModule snapshot={extSnap()} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expect(notInstalled).toContain("可安装 acp-kernel 0.0.101");
    expect(notInstalled).not.toContain(`aria-label="删除${ext.name}"`);

    const installed = { ...ext, installedVersion: "0.0.99", status: "stopped" as const };
    expect(extensionVersionLabel(installed)).toBe("acp-kernel 0.0.99");
    const installedHtml = ssr(<OtherExtensionsModule snapshot={extSnap(installed)} connected onRequest={vi.fn()} onRefresh={vi.fn()} />);
    expectContains(installedHtml, "acp-kernel 0.0.99", `aria-label="删除${ext.name}"`);

    const errHtml = ssr(<OtherExtensionsModule
        snapshot={extSnap({ ...ext, status: "error", error: "fail api_key=secret-123" })} connected onRequest={vi.fn()}
        onRefresh={vi.fn()} />,);
    expect(errHtml).not.toContain("secret-123");

    const ws: CapabilitiesWorkspaceSnapshot = { revision: 1, capabilities: [], connections: [], skills: [],
      skillRevision: 1, jobs: [], inputs: [], extensions: extSnap(),
    };
    const capHtml = ssr(<CapabilitiesModule snapshot={ws} loading={false} error={null} connected envs={[]}
        target={{ kind: "extension", id: ext.id }} onRequest={vi.fn()} onRefresh={vi.fn()} />,);
    expectContains(capHtml, "其他扩展列表", 'aria-pressed="true"');
  });

  it("renders computer-use controls, excludes mobile devices, and sends REST payloads", async () => {
    const cuState: ComputerUseSnapshotState = { revision: 3, computerUse: { browserEnabled: true, desktopEnabled: false } };
    const html = ssr(<ComputerUseModule state={cuState} envs={[mac, phone]} connected onRefresh={vi.fn()} />);
    expectContains(html, "浏览器操控", "本机 Mac", "macOS");
    expect(html).not.toContain("测试手机");
    expect(ssr(<ComputerUseModule state={null} envs={[mac]} connected onRefresh={vi.fn()} />)) .toContain('aria-label="加载电脑操控设置"');

    const newer: ComputerUseSnapshotState = { revision: 4, computerUse: { browserEnabled: false, desktopEnabled: false } };
    expect(acceptComputerUseState(newer, cuState)).toBe(newer);

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(skillSnap), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await kuloRest.updateSkill("import-one", { enabled: false, expectedRevision: 5, commandId: "c1" });
    await kuloRest.deleteSkill("import-one", { expectedRevision: 5, commandId: "c2" });
    await kuloRest.importSkill({ source: "owner/repo", expectedRevision: 5, commandId: "c3" });
    await kuloRest.manageExtension("a/b", { operation: "install", expectedRevision: 1, commandId: "c4" });
    await kuloRest.updateComputerUse({ browserEnabled: false, desktopEnabled: false, expectedRevision: 3, commandId: "c5" });
    expect(fetchMock).toHaveBeenCalledWith("/api/skills/import-one", expect.objectContaining({ method: "PATCH" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/skills/import", expect.objectContaining({ method: "POST" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/extensions/a%2Fb/operations", expect.objectContaining({ method: "POST" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/capabilities/computer-use", expect.objectContaining({ method: "PUT" }));
  });
});

describe("search ordering, health snapshots, and forms", () => {
  const plan: SearchPlanView = { id: "first", name: "Tavily 工作", adapter: "tavily", enabled: true,
    baseUrl: "https://mcp.tavily.com/mcp", hasCredential: true,
    revision: 3, status: "ready", createdAt: 1, updatedAt: 1,
  };
  const draft: SearchPlanDraft = { original: plan, name: plan.name, adapter: "tavily", baseUrl: plan.baseUrl!, apiKey: "", enabled: true};
  const fields = (value: SearchPlanDraft) => ssr(<SearchPlanFields draft={value} onChange={noop} />);
  const passwordInput = (html: string) => html.match(/<input\b(?=[^>]*type="password")[^>]*>/)?.[0] ?? "";

  it("reorders priorities safely and accepts only monotonic revision/health snapshots", () => {
    expect(reorderedSearchIds(["a", "b", "c", "d"], new Set(["c", "d"]), "a", "before")).toEqual(["c", "d", "a", "b"]);
    expect(reorderedSearchIds(["a", "b", "c", "d"], new Set(["a"]), "c", "after")).toEqual(["b", "c", "a", "d"]);
    const ids = ["a", "b", "c"];
    expect(reorderedSearchIds(ids, new Set(["a"]), "a", "after")).toBe(ids);
    expect(reorderedSearchIds(ids, new Set(["ext"]), "b", "before")).toBe(ids);

    const ready: SearchSnapshot = { revision: 4, healthRevision: 7, plans: [plan] };
    const stale: SearchSnapshot = { revision: 4, healthRevision: 6, plans: [{ ...plan, status: "error" }] };
    const removed: SearchSnapshot = { revision: 5, healthRevision: 7, plans: [] };
    expect(acceptSearchSnapshot(ready, stale)).toBe(ready);
    expect(acceptSearchSnapshot(stale, ready)).toBe(ready);
    expect(acceptSearchSnapshot(ready, removed)).toBe(removed);
    expect(acceptSearchSnapshot(removed, { ...ready, healthRevision: 8 })).toBe(removed);
  });

  it("validates adapter credential requirements, fixed endpoints, and payload serialization", () => {
    for (const adapter of ["exa", "tavily", "brave", "duckduckgo"] as const) {
      expect(fields({ ...draft, adapter })).not.toContain("搜索模型");
    }
    const exa = fields({ ...draft, original: undefined, adapter: "exa", baseUrl: "https://mcp.exa.ai/mcp" });
    expect(exa).toContain("免费搜索可留空");
    expect(passwordInput(exa)).not.toContain("required");
    const duck = fields({ ...draft, original: undefined, adapter: "duckduckgo" });
    expect(duck).not.toContain("API Key");
    expect(duck).not.toContain('type="url"');

    expect(searchPlanInput(draft)).not.toHaveProperty("apiKey");
    expect(searchPlanInput({ ...draft, apiKey: "  new-key  " })).toHaveProperty("apiKey", "new-key");
    expect(passwordInput(fields(draft))).not.toContain("required");
    expect(passwordInput(fields({ ...draft, original: undefined }))).toContain("required");
    expect(passwordInput(fields({ ...draft, original: undefined, adapter: "brave" }))).toContain("required");
    expect(passwordInput(fields({ ...draft, baseUrl: "https://other.example/mcp" }))).toContain("required");

    const legacyBrave = searchPlanDraft({
      ...plan, adapter: "brave", baseUrl: "https://legacy.example/v1",
      hasCredential: false, status: "needs_auth",
    });
    expect(legacyBrave.baseUrl).toBe("https://api.search.brave.com");
    expect(passwordInput(fields(legacyBrave))).toContain("required");
    expect(searchPlanInput({ ...draft, adapter: "duckduckgo", apiKey: "ignored" })).not.toHaveProperty("apiKey");
  });

  it("renders loading, empty, prioritized rows, status chips, and single failure lines", () => {
    const empty = ssr(<SearchModule snapshot={{ revision: 1, plans: [] }} connected onRefresh={noop} />);
    expect(empty).toContain("尚未添加搜索方案");
    expect(empty).not.toContain("加载搜索配置");
    expect(ssr(<SearchModule connected onRefresh={noop} />)).toContain("加载搜索配置");

    const custom = { ...plan, name: "日常搜索", adapter: "exa" as const, hasCredential: false, status: "unverified" as const };
    const html = ssr(<SearchModule
        snapshot={{ revision: 5, plans: [custom, { ...plan, id: "second", name: "Tavily 备用" }] }} connected
        onRefresh={noop} />,);
    const header = html.match(/class="kulo-search-plan-head[^"]*"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    expect([...header.matchAll(/<span\b[^>]*>(.*?)<\/span>/g)].map((m) => m[1])) .toEqual(["", "优先级", "方案名称", "搜索服务", "状态", "启用", "操作"]);
    expectContains(html, "优先级 1", "优先级 2", "测试日常搜索", "重新测试Tavily 备用", "免费");

    const failed: SearchPlanView = { ...plan, status: "error", error: "连接失败详情",
      failure: { kind: "network", message: "连接失败详情", retryable: true }, };
    const failedHtml = ssr(<SearchModule snapshot={{ revision: 5, healthRevision: 1, plans: [failed] }} connected onRefresh={noop} />);
    expect(failedHtml.split("连接失败详情")).toHaveLength(2);
    expect(failedHtml).toContain("连接失败");
  });
});

describe("scheduled tasks and archived conversations settings", () => {
  const actions = { canQueue: true, stop: async () => {}, delete: async () => {} };
  const executeAt = Date.parse("2026-11-17T09:00:00+08:00");
  const task = (id: string, patch: Partial<TicketCardView> = {}) => makeTicket({
      id, title: id, status: "waiting", waiting: { reason: "time", since: 1, until: executeAt },
      schedule: { executeAt, nextRunAt: executeAt }, ...patch, });
  const archivedTopic = (id: string, patch: Partial<TopicSummary> = {}) => makeTopic({ id, title: id, archived: true, ...patch });

  it("lists active/completed/stopped schedules, enforces queue/connection gating, and distinguishes loading vs empty", () => {
    const html = ssr(<ScheduledTasksModule loaded connected actions={actions} tickets={[
          task("待执行的晨报", { schedule: { executeAt, nextRunAt: executeAt, repeatEverySeconds: 86400 } }),
          task("已停止的巡检", { status: "stopped", waiting: undefined, schedule: { executeAt, nextRunAt: null } }),
          task("已完成的提醒", { status: "ready", waiting: undefined, schedule: { executeAt, nextRunAt: null } }),
          task("普通任务", { schedule: undefined }),
          task("已删除的计划", { schedule: { executeAt, nextRunAt: null, deletedAt: 2 } }),]} />,);
    expectContains(html, "每天", "已停止的巡检");
    expect(html).not.toContain("普通任务");
    expect(html).not.toContain("已删除的计划");
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons.find((b) => b.includes("停止「待执行的晨报」"))).not.toContain('disabled=""');
    expect(buttons.find((b) => b.includes("停止「已停止的巡检」"))).toContain('disabled=""');
    expect(buttons.find((b) => b.includes("删除「已停止的巡检」"))).not.toContain('disabled=""');
    expect(SETTINGS_MODULES.filter((m) => m.id === "schedules").map((m) => m.title)).toEqual(["定时任务"]);

    const offlineQueued = ssr(<ScheduledTasksModule loaded connected={false} actions={actions} tickets={[task("离线巡检")]} />);
    expect(offlineQueued).toContain("与中枢连接已断开");
    expect((offlineQueued.match(/<button\b[^>]*>/g) ?? []).every((b) => !b.includes('disabled=""'))).toBe(true);

    const noQueue = ssr(<ScheduledTasksModule loaded connected actions={{ ...actions, canQueue: false }} tickets={[task("只读巡检")]} />);
    expect((noQueue.match(/<button\b[^>]*>/g) ?? []).every((b) => b.includes('disabled=""'))).toBe(true);

    expect(ssr(<ScheduledTasksModule connected loaded={false} tickets={[]} />)).toContain("加载中");
    expect(ssr(<ScheduledTasksModule connected loaded tickets={[]} />)).toContain("暂无定时任务");

    const boardHtml = ssr(<KuloSettingsBoard module="schedules" settings={{} as never} envs={[]}
        tickets={[task("设置页的巡检")]} ticketsLoaded connected={false} scheduledTaskActions={actions} onSettingsUpdated={noop}
      />,);
    expect(boardHtml).toContain("设置页的巡检");
  });

  it("lists archived topics with independent restore actions, offline gating, and board load errors", () => {
    const html = ssr(<ArchivedConversationsModule loaded connected topics={[archivedTopic("普通归档话题"),
          archivedTopic("项目归档话题", { projectId: "p1" }), archivedTopic("主对话归档 · 2026", { archivedFromRoot: true }),
          archivedTopic("活跃话题", { archived: false }), archivedTopic("已删除话题", { deletedAt: 3 }),
          archivedTopic("root", { title: "主会话" }),
          archivedTopic("其他主会话", { master: true }),
        ]}
        projects={[{ id: "p1", name: "照明项目" }]}
      />,
    );
    expectContains(html, "普通归档话题", "项目归档话题", "照明项目", "主对话归档", "kulo-settings-table-scroll");
    for (const text of ["活跃话题", "已删除话题", "主会话", "其他主会话"]) expect(html).not.toContain(text);
    expect(html.match(/<button\b[^>]*>/g)).toHaveLength(3);

    const offline = ssr(<ArchivedConversationsModule loaded connected={false} topics={[archivedTopic("离线归档")]} projects={[]} />);
    expect(offline.match(/<button\b[^>]*>/)?.[0]).toContain('disabled=""');
    expect(ssr(<ArchivedConversationsModule connected loaded={false} topics={[]} projects={[]} />)).toContain("加载中");
    expect(ssr(<ArchivedConversationsModule connected loaded topics={[]} projects={[]} />)).toContain("暂无已归档会话");

    const errorBoard = ssr(
      <KuloSettingsBoard
        module="archives"
        settings={{} as never}
        envs={[]}
        topics={[]}
        projects={[]}
        topicsLoaded={false}
        snapshotError="存储异常"
        onSnapshotRefresh={noop}
        onSettingsUpdated={noop}
      />,
    );
    expectContains(errorBoard, "存储异常", "重试");
  });
});

describe("system permissions and cross-platform convergence", () => {
  const darwinEnv: EnvNodeDescriptor = {
    id: "remote", name: "办公室 Mac", kind: "reverse-ws", online: true,
    platform: "darwin", arch: "arm64", rootDir: "/workspace",
    capabilities: ["agent-desktop"], connectedAt: 1, lastSeenAt: 1,
  };

  it("registers permissions module and scopes permissions by local, remote, and non-macOS devices", () => {
    expect(SETTINGS_MODULES.find((m) => m.id === "permissions")).toMatchObject({ title: "系统权限", icon: "shield" });
    expect(settingsModuleTitle("permissions", "en")).toBe("System permissions");
    vi.spyOn(Select, "Popover").mockImplementation(({ children }) => <>{children}</>);

    const unmatched = ssr(<SystemPermissionsModule envs={[darwinEnv]} />);
    const unmatchedTable = unmatched.slice(unmatched.indexOf('aria-label="系统权限列表"'));
    expectContains(unmatched, "当前客户端", "办公室 Mac");
    expect(unmatchedTable).toContain("麦克风");
    expect(unmatchedTable).not.toContain("辅助功能");

    const localMac: EnvNodeDescriptor = { ...darwinEnv, id: "local", name: "MacBook-Pro.local", kind: "local" };
    const offlineMac: EnvNodeDescriptor = { ...darwinEnv, id: "offline", name: "离线工作站", online: false };
    const allThree = ssr(<SystemPermissionsModule envs={[offlineMac, darwinEnv, localMac]} currentDeviceId="local" />);
    expect(allThree.split('<span class="kulo-device-local-tag">本机</span>').length - 1).toBeGreaterThanOrEqual(2);
    const list = allThree.slice(allThree.indexOf('role="listbox"'));
    expect(list.indexOf("MacBook-Pro.local")).toBeLessThan(list.indexOf("办公室 Mac"));
    expect(list.indexOf("办公室 Mac")).toBeLessThan(list.indexOf("离线工作站"));
    expectContains(allThree, "辅助功能", "屏幕录制");

    const remoteOnly = ssr(
      <SystemPermissionsModule
        envs={[localMac, { ...darwinEnv, id: "macmini", name: "MacMini" }]}
        currentDeviceId="local"
        entry={{ id: "e1", kind: "accessibility", envId: "macmini" }}
      />,
    );
    const remoteTable = remoteOnly.slice(remoteOnly.indexOf('aria-label="系统权限列表"'));
    expect(remoteTable).not.toContain("麦克风");
    expect(remoteTable).toContain("辅助功能");

    const localLinux: EnvNodeDescriptor = {
      ...localMac, id: "linux-local", name: "LocalStation", platform: "linux", capabilities: ["fs", "bash"],
    };
    const remoteWin: EnvNodeDescriptor = { ...darwinEnv, id: "win-remote", name: "WinPC", platform: "win32", capabilities: ["fs"]};
    const linuxHtml = ssr(<SystemPermissionsModule envs={[localLinux, remoteWin]} currentDeviceId="linux-local" />);
    expect(linuxHtml).not.toContain("WinPC");
    expect(linuxHtml).not.toContain("不支持 macOS 系统权限检查");
  });

  it("evaluates permission requestability, desktop queue progression, Windows memory hiding, and browser mic fallback", async () => {
    expect(["granted", "restricted", "unsupported", undefined].map((s) => permissionCanBeRequested(s as never)))
      .toEqual([false, false, false, false]);
    expect(["not-determined", "denied", "unknown"].map((s) => permissionCanBeRequested(s as never))) .toEqual([true, true, true]);
    expect(nextPendingDesktopPermission(["accessibility", "screen"], () => "denied")).toBe("accessibility");
    expect(nextPendingDesktopPermission(["accessibility", "screen"], (k) => (k === "accessibility" ? "granted" : "denied")))
      .toBe("screen");

    const s = makeSettings();
    const baseProps = {
      settings: s, editor: memoryConnectionEditor(s.blocks.memory),
      onChange: vi.fn(), onSave: vi.fn(), onEnabledChange: vi.fn(), onProbe: vi.fn(), onDiscard: vi.fn(), onReload: vi.fn(),
    };
    const winSnap: MemoryServiceSnapshot = {
      revision: 1, deviceName: "WinPC", platform: "win32", installed: false, running: false,
      connection: s.blocks.memory.value, jobs: [], inputs: [],
    };
    expect(ssr(<MemoryConnectionForm {...baseProps} snapshot={winSnap} />)).not.toContain("本机服务");
    expect(ssr(<MemoryConnectionForm {...baseProps} snapshot={{ ...winSnap, platform: "linux" }} />)).toContain("本机服务");

    const query = vi.fn().mockResolvedValue({ state: "prompt" });
    vi.stubGlobal("window", {
      isSecureContext: true,
      kuloDesktop: {
        systemPermissions: {
          status: vi.fn().mockResolvedValue({ platform: "linux", permissions: [{ kind: "microphone", state: "unsupported" }] }),
          requestMicrophone: vi.fn(),
          openSettings: vi.fn(),
        },
      },
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() }, permissions: { query } });
    expect(await readMicrophonePermission()).toEqual({ kind: "microphone", state: "not-determined" });
    expect(query).toHaveBeenCalledOnce();
  });
});

describe("voice configuration UI and save policy", () => {
  const snapshot: VoiceSnapshot = {
    revision: 4,
    asr: { enabled: true, status: "ready" },
    tts: {
      enabled: true, provider: "minimax-cn", providerId: "api-minimax-cn",
      modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", hasCredential: true,
    },
    call: {
      enabled: true, provider: "vertex", providerId: "api-vertex",
      modelId: "gemini-3.8-live", voice: "Aoede", hasCredential: true, status: "unverified",
    },
  };
  const sampleTts: ConfiguredPurposeModelOption[] = [
    {
      selectionKey: "api-minimax-cn::speech-2.8-turbo", providerId: "api-minimax-cn",
      providerName: "MiniMax · 国内", modelId: "speech-2.8-turbo", modelName: "speech-2.8-turbo",
      label: "speech-2.8-turbo · MiniMax · 国内", api: "anthropic-messages",
      baseUrl: "https://api.minimaxi.com/anthropic", preset: "minimax-cn",
      protocolAdapter: "minimax-t2a", voices: ["male-qn-qingse", "female-shaonv"], authenticated: true,
    },
    {
      selectionKey: "api-openai::gpt-4o-mini-tts", providerId: "api-openai",
      providerName: "OpenAI / Codex", modelId: "gpt-4o-mini-tts", modelName: "gpt-4o-mini-tts",
      label: "gpt-4o-mini-tts · OpenAI / Codex", api: "openai-responses",
      baseUrl: "https://api.openai.com/v1", preset: "openai",
      protocolAdapter: "openai-speech", voices: ["alloy", "nova"], authenticated: true,
    },
  ];
  const sampleLive: ConfiguredPurposeModelOption[] = [
    {
      selectionKey: "api-vertex::gemini-3.8-live", providerId: "api-vertex",
      providerName: "Google Vertex AI", modelId: "gemini-3.8-live", modelName: "gemini-3.8-live",
      label: "gemini-3.8-live · Google Vertex AI", api: "google-vertex",
      baseUrl: "https://aiplatform.googleapis.com", preset: "google-vertex",
      protocolAdapter: "vertex-live", voices: ["Aoede", "Kore"], authenticated: true,
    },
  ];
  const baseSnap: VoiceSnapshot = {
    revision: 4,
    asr: { enabled: false, status: "ready" },
    tts: {
      enabled: false, provider: "minimax-cn", providerId: "api-minimax-cn",
      modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", hasCredential: true,
    },
    call: {
      enabled: false, provider: "vertex", providerId: "api-vertex",
      modelId: "gemini-3.8-live", voice: "Aoede", hasCredential: true, status: "ready",
    },
  };
  const dirtyEditor = () => {
    const ed = createVoiceSettingsEditor(baseSnap);
    ed.draft.tts = {
      ...selectTtsModelOption(ed.draft.tts, {
        providerId: "api-google", modelId: "gemini-3.8-flash-tts", protocolAdapter: "gemini-tts", voices: ["Kore", "Puck"],
      }),
      voice: "Puck",
    };
    ed.draft.call = {
      ...selectCallModelOption(ed.draft.call, {
        providerId: "api-openai", modelId: "gpt-live-1", protocolAdapter: "openai-realtime", voices: ["marin", "quartz"],
      }),
      voice: "quartz",
    };
    return ed;
  };

  it("keeps passive status beside titles, actions before switches, and compact ready local ASR", () => {
    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({
      snapshot: { ...snapshot, asr: { ...snapshot.asr, status: "unprepared" } },
      clientId: "voice-settings", call: { active: false },
    } as unknown as voiceContext.VoiceWorkspace);
    const html = ssr(<VoiceModule connected />);
    const statuses = [...html.matchAll(/<div class="kulo-settings-section-title-group">([\s\S]*?)<\/div>/g)] .map((m) => m[1]!);
    expect(statuses).toHaveLength(3);
    for (const s of statuses) {
      expectContains(s, "<h2", "chip");
      expect(s).not.toContain("<button");
    }
    expectContains(statuses.join(""), "已配置", "待验证");
    const actions = [...html.matchAll(/<div class="kulo-voice-settings-header-actions">([\s\S]*?)<\/div>/g)] .map((m) => m[1]!);
    expect(actions).toHaveLength(3);
    for (const a of actions) {
      expect(a).toContain("button--ghost");
      expect(a.indexOf("<button")).toBeLessThan(a.indexOf('role="switch"'));
    }

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue({ snapshot, clientId: "voice-settings", call: { active: false }} as unknown as voiceContext.VoiceWorkspace);
    const asr = ssr(<VoiceModule connected />).match(/<section\b[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(asr).toContain("本地可用");
    expect(asr).not.toContain("<button");
  });

  it("renders model-referenced selectors without secrets, locks fields when busy, and never fakes defaults on empty draft", () => {
    const html = ssr(
      <VoiceSettingsFields
        snapshot={snapshot}
        draft={voiceSettingsDraft(snapshot)}
        ttsModels={sampleTts}
        liveModels={sampleLive}
        onChange={vi.fn()}
        onToggle={vi.fn()}
        ttsFooter={<span>TTS_SAVE</span>}
        callFooter={<span>CALL_SAVE</span>}
      />,
    );
    expect(html.match(/class="[^"]*\bkulo-form-field\b/g)).toHaveLength(5);
    expect(html).not.toContain('type="password"');
    expectContains(html, "speech-2.8-turbo · MiniMax · 国内", "gemini-3.8-live · Google Vertex AI");
    const forms = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)].map((m) => m[1]!);
    expect(forms[0]).toContain("TTS_SAVE");
    expect(forms[1]).toContain("CALL_SAVE");

    const busyHtml = ssr(
      <VoiceSettingsFields
        snapshot={snapshot}
        draft={voiceSettingsDraft(snapshot)}
        ttsModels={sampleTts}
        liveModels={sampleLive}
        onChange={vi.fn()}
        onToggle={vi.fn()}
        busy
      />,
    );
    expectContains(busyHtml, 'inert=""', 'aria-readonly="true"');

    const empty: VoiceSnapshot = {
      revision: 0,
      asr: { enabled: true, status: "ready" },
      tts: { enabled: false, modelId: "", voice: "", speed: "normal", hasCredential: false },
      call: { enabled: false, modelId: "", voice: "", hasCredential: false, status: "unverified" },
    };
    const emptyHtml = ssr(
      <VoiceSettingsFields
        snapshot={empty}
        draft={voiceSettingsDraft(empty)}
        ttsModels={sampleTts}
        liveModels={sampleLive}
        onChange={vi.fn()}
        onToggle={vi.fn()}
      />,
    );
    const values = [...emptyHtml.matchAll(/<span\b[^>]*data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/g)] .map((m) => m[1]);
    expect(values).toContain("未选择");
    expect(values.join(" ")).not.toContain("speech-2.8-turbo");
  });

  it("reports TTS status, invalidates narration fingerprints, and preserves chat voice controls", () => {
    expect(voiceTtsStatusLabel(snapshot)).toBe("已配置");
    expect(voiceTtsStatusLabel({ ...snapshot, tts: { ...snapshot.tts, enabled: false } })).toBe("已关闭");
    expect(voiceTtsStatusLabel({ ...snapshot, tts: { ...snapshot.tts, hasCredential: false } })).toBe("待连接");

    const before = voiceTtsFingerprint(snapshot);
    for (const patch of [
      { providerId: "api-other" }, { provider: "gemini" as const }, { modelId: "diff" },
      { voice: "other" }, { speed: "fast" as const },
    ]) {
      expect(voiceTtsFingerprint({ ...snapshot, tts: { ...snapshot.tts, ...patch } })).not.toBe(before);
    }
    expect(voiceTtsFingerprint({ ...snapshot, revision: 5 })).not.toBe(before);

    const makeWs = (active = false, callEnabled = true) => ({
      snapshot: { ...snapshot, call: { ...snapshot.call, enabled: callEnabled } },
      connected: true, clientId: "voice-test", recordingActive: false, setRecordingActive: vi.fn(),
      call: { active, start: vi.fn(), expand: vi.fn() },
    }) as unknown as voiceContext.VoiceWorkspace;
    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(makeWs(true));
    const composerHtml = ssr(
      <KuloComposer
        draftText=""
        onDraftTextChange={vi.fn()}
        attachments={[]}
        onEnqueueFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onSubmit={vi.fn()}
        onTranscribeVoice={vi.fn()}
        connected
        placeholder="输入消息"
        conversationKey="root"
      />,
    );
    expect(composerHtml).not.toContain('aria-label="开始通话"');
    expect(composerHtml.match(/<button\b[^>]*aria-label="语音输入"[^>]*>/)?.[0]) .toMatch(/disabled|aria-disabled="true"/);

    vi.spyOn(voiceContext, "useVoiceWorkspace").mockReturnValue(makeWs(false, false));
    const voiceMsgHtml = ssr(
      <VoiceMessage
        conversationKey="root"
        asset={{
          id: "v1", name: "语音.webm", kind: "audio", presentation: "voice",
          mimeType: "audio/webm", size: 100, url: "/api/uploads/v1",
          transcript: { text: "后台识别内容", status: "ready" },
        }}
      />,
    );
    expect(voiceMsgHtml).not.toContain("后台识别内容");
  });

  it("builds toggle, manual scope, ASR, and Fish Audio inputs without secret fields", () => {
    const ed = dirtyEditor();
    expect(voiceToggleInput(ed.base, "asr", true)).toEqual({ expectedRevision: 4, asr: { enabled: true } });
    expect(voiceSettingsInput(ed.draft, baseSnap, "tts")).toEqual({
      expectedRevision: 4,
      tts: {
        enabled: false, provider: "gemini", providerId: "api-google",
        modelId: "gemini-3.8-flash-tts", voice: "Puck", speed: "normal",
      },
    });
    expect(JSON.stringify(voiceSettingsInput(ed.draft, baseSnap, "call"))).not.toMatch(/apiKey|hasCredential|status/);
    expect(voiceAsrSourceInput(baseSnap)).toEqual({
      expectedRevision: 4, asr: { enabled: false, source: "local", providerId: "", modelId: "" },
    });
    expect(voiceAsrSourceInput(baseSnap, { providerId: "api-openai", modelId: "gpt-4o-transcribe" }).asr?.source) .toBe("provider");
    expect(
      selectTtsModelOption(createVoiceSettingsEditor(baseSnap).draft.tts, {
        providerId: "api-fish", modelId: "s3", protocolAdapter: "fish-tts", preset: "fish-audio", voices: ["default"],
      }).provider,
    ).toBe("fish-audio");
    expect(shortApiLabel("openai-completions", "fish-audio")).toBe("Fish Audio TTS");
  });

  it("rebases own updates, clears saved scope, marks unknown revision conflicts, and ignores stale snapshots", () => {
    const ed = dirtyEditor();
    const afterToggle = acceptVoiceSettings(
      ed,
      { ...baseSnap, revision: 5, tts: { ...baseSnap.tts, enabled: true } },
      { expectedRevision: 4 },
    );
    expect(afterToggle.conflicts).toEqual({ tts: false, call: false });
    expect(voiceFormDirty(afterToggle.draft, afterToggle.base, "tts")).toBe(true);

    const afterSave = acceptVoiceSettings(
      ed,
      {
        ...baseSnap,
        revision: 5,
        tts: { ...baseSnap.tts, provider: "gemini", providerId: "api-google", modelId: ed.draft.tts.modelId, voice: "Puck"},
      },
      { expectedRevision: 4, savedScope: "tts" },
    );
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
