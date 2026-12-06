import { Select } from "@heroui/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CapabilitiesWorkspaceSnapshot, ExtensionRecord,
  ExtensionWorkspaceSnapshot, SearchPlanView, SearchSnapshot,
  SetupInputRequest, SkillSnapshot, TicketCardView, TopicSummary,
  VoiceSnapshot,
} from "@kulo/protocol";
import {
  eq, makeCapability, makeEnvNode, makeSkill, makeTicket,
  makeTopic, mo, noop, rej,
} from "../../../test/helpers/fixtures";
import { btn, cnt, has, ord, ssr } from "../../../test/helpers/ssr-harness";
import { kuloRest } from "../../kulo-api";
import { KuloComposer } from "../../kulo-composer";
import { KuloSettingsBoard } from "../../kulo-settings";
import { VoiceMessage } from "../chat/voice-message";
import { readMicrophonePermission } from "../system-permissions/system-permissions";
import * as voiceCtx from "../voice/voice-context";
import { voiceTtsFingerprint } from "../voice/voice-context";
import { ArchivedConversationsModule } from "./archived-conversations-module";
import {
  CapabilitiesModule, capabilityStatusLabel, skillStatusLabel,
} from "./capabilities-module";
import {
  CapabilitySetupInputs, safeSetupInputError,
  submitSetupInput, visibleSetupInputs,
} from "./capability-setup-inputs";
import { capabilityTargetView, type CapabilityView } from "./capability-views";
import {
  acceptComputerUseState, ComputerUseModule,
  type ComputerUseSnapshotState,
} from "./computer-use-module";
import { OtherExtensionsModule, extensionVersionLabel } from "./other-extensions-module";
import { ScheduledTasksModule } from "./scheduled-tasks-module";
import {
  SearchModule, SearchPlanFields, acceptSearchSnapshot,
  reorderedSearchIds, searchPlanDraft, searchPlanInput,
  type SearchPlanDraft,
} from "./search-module";
import {
  SETTINGS_MODULES, shortApiLabel, type ConfiguredPurposeModelOption,
} from "./settings-helpers";
import { acceptSkillSnapshot, SkillSettingsFields, SkillsModule } from "./skills-module";
import { SystemPermissionsModule } from "./system-permissions-module";
import { useCapabilitiesWorkspace } from "./use-capabilities-workspace";
import {
  VoiceModule, VoiceSettingsFields, acceptVoiceSettings,
  createVoiceSettingsEditor, discardVoiceSettingsScope,
  selectCallModelOption, selectTtsModelOption, voiceAsrSourceInput,
  voiceFormDirty, voiceSettingsDraft, voiceSettingsInput,
  voiceToggleInput, voiceTtsStatusLabel,
} from "./voice-module";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("capability workspace", () => {
  const cap = makeCapability();
  const skill = makeSkill({
    id: "builtin:image-generation",
    name: "image-generation",
    description: "图片生成与编辑",
  });
  const snap: CapabilitiesWorkspaceSnapshot = {
    revision: 1, capabilities: [cap],
    connections: [{
      id: "connection-a", name: "图片服务", adapter: "openai-image",
      baseUrl: "https://example.test/v1", origin: "https://example.test",
      hasCredential: true, revision: 1,
    }],
    skills: [skill], skillRevision: 1, jobs: [], inputs: [],
  };
  const secReq: SetupInputRequest = {
    id: "input-one", kind: "secret", label: "保存图片服务密钥",
    clientId: "tab-a", capabilityId: cap.id, expectedRevision: 1,
    status: "pending", createdAt: 1, expiresAt: Date.now() + 60_000,
  };
  const dev = makeEnvNode({
    id: "mac-one", name: "书房 Mac", capabilities: ["flow-browser"],
  });
  const renWs = (
    next: CapabilitiesWorkspaceSnapshot | null = snap,
    target?: { kind: "capability" | "skill" | "extension"; id: string },
    view?: CapabilityView,
    extra = {},
  ) =>
    ssr(
      <CapabilitiesModule
        snapshot={next} connected loading={false} error={null}
        envs={[dev]} target={target} view={view}
        onRequest={noop} onRefresh={noop} {...extra}
      />,
    );

  it("renders read-only views, statuses, and 7 tabs", () => {
    const html = renWs();
    has(html, ["产品图片", "可用", "GIF", 'aria-label="管理产品图片"']);
    expect(html).not.toMatch(/<(input|select|form)\b/);
    cnt(html, /role="columnheader"/g, 5);
    eq([
      capabilityStatusLabel(cap),
      capabilityStatusLabel({ ...cap, kind: "video", formats: ["mp4"] }),
      capabilityStatusLabel({ ...cap, allowTaskGeneration: false, status: "ready" }),
      capabilityStatusLabel({ ...cap, enabled: false }),
      skillStatusLabel(skill),
      skillStatusLabel({ ...skill, diagnostics: ["缺少依赖"] }),
    ], ["可用", "待验证", "待授权", "已停用", "已启用", "需处理"]);

    has(renWs(snap, { kind: "skill", id: skill.id }), [
      'aria-label="编辑image-generation"', "导入技能",
    ]);
    const vidSnap: CapabilitiesWorkspaceSnapshot = {
      ...snap,
      capabilities: [{
        ...cap, id: "video-a", name: "Flow 视频", kind: "video",
        formats: ["mp4"], modelId: "veo", status: "needs_auth",
      }],
      connections: [{
        id: "connection-a", name: "Flow", adapter: "flow-browser",
        browserEnvId: dev.id, profileRef: "flow-one",
        hasCredential: false, revision: 1,
      }],
    };
    has(
      renWs(vidSnap, { kind: "capability", id: "video-a" }, "video"),
      ["Google Flow · 会员网页", "书房 Mac", 'aria-pressed="true"'],
    );
    eq(capabilityTargetView({ kind: "capability", id: "video-a" }, vidSnap), "video");

    const other = renWs(snap, undefined, "other");
    ord(
      other,
      ...["图像", "语音", "视频", "搜索", "电脑操控", "技能", "其他"].map((l) => `>${l}<`),
    );
    expect(renWs({ ...snap, computerUse: { browserEnabled: true, desktopEnabled: false } }, undefined, "computer"))
      .toContain("浏览器操控");
    expect(renWs(null, undefined, undefined, { loading: true })).toContain("加载中");
    expect(renWs(snap, undefined, undefined, { connected: false, error: "失败" })).toContain("失败");
  });

  it("scopes setup inputs, redacts errors, and avoids storage", async () => {
    eq(visibleSetupInputs([secReq, { ...secReq, id: "other", clientId: "tab-b" }], "tab-a"), [secReq]);
    eq(visibleSetupInputs([secReq], "tab-a", { kind: "capability", id: "other" }), []);
    has(
      ssr(<CapabilitySetupInputs inputs={[secReq]} clientId="tab-a" connected envs={[]} onChanged={noop} />),
      ['type="password"', 'autoComplete="new-password"'],
    );

    const store = vi.fn();
    vi.stubGlobal("localStorage", { setItem: store });
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal("fetch", fetcher);
    await submitSetupInput(secReq, "tab-a", "sample-credential");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(store).not.toHaveBeenCalled();

    const submit = vi.spyOn(kuloRest, "submitCapabilityInput").mockResolvedValue(undefined);
    const complete = vi.spyOn(kuloRest, "completeCapabilityBrowserInput").mockResolvedValue(undefined);
    await rej(submitSetupInput(secReq, "tab-b", "s"), "发起配置的窗口");
    await rej(submitSetupInput({ ...secReq, expiresAt: 0 }, "tab-a", "s"), "过期");
    await submitSetupInput({ ...secReq, kind: "browser", envId: dev.id }, "tab-a", "");
    expect(complete).toHaveBeenCalledWith(secReq.id, "tab-a");
    await submitSetupInput(secReq, "tab-a", "s", true);
    expect(submit).toHaveBeenCalledWith(secReq.id, { clientId: "tab-a", cancel: true });
    eq(safeSetupInputError(new Error("Rejected sample-credential"), " sample-credential "), "Rejected [已隐藏]");
  });

  it("loads capabilities workspace with clientId", async () => {
    const empty: CapabilitiesWorkspaceSnapshot = {
      revision: 2, capabilities: [], connections: [], skills: [], skillRevision: 2, jobs: [], inputs: [],
    };
    const load = vi.spyOn(kuloRest, "getCapabilitiesWorkspace").mockResolvedValue(empty);
    expect(typeof useCapabilitiesWorkspace).toBe("function");
    eq(await kuloRest.getCapabilitiesWorkspace("tab-a"), empty);
    expect(load).toHaveBeenCalledWith("tab-a");
  });
});

describe("skills, extensions, and computer-use settings", () => {
  const skill = makeSkill({
    id: "import-one", name: "report-workflow", description: "整理工作报告",
    source: "local", sourceUrl: "/fixture/report", version: "version-one",
  });
  const skillSnap: SkillSnapshot = { revision: 5, skills: [skill] };
  const ext: ExtensionRecord = {
    id: "billion-context", name: "Billion Context 上下文压缩",
    sourceUrl: "https://github.com/ranxianglei/billion-context",
    packageName: "acp-kernel", availableVersion: "0.0.101", adapterVersion: "1",
    enabled: false, status: "not_installed", revision: 1, updatedAt: 1,
  };
  const extSnap = (item = ext): ExtensionWorkspaceSnapshot => ({
    revision: item.revision, items: [item], jobs: [],
  });
  const mac = makeEnvNode({
    name: "本机 Mac", kind: "local",
    capabilities: ["agent-browser", "agent-desktop"],
  });
  const phone = makeEnvNode({
    id: "phone-1", name: "测试手机", platform: "android", rootDir: "",
    executionKind: "native-device", capabilities: ["android-device"],
  });

  it("renders skills table, built-in guard, and snapshots", () => {
    const html = ssr(<SkillsModule snapshot={skillSnap} connected onRefresh={noop} />);
    has(html, [
      'aria-label="技能列表"',
      'aria-label="编辑report-workflow"',
      'aria-label="删除report-workflow"',
    ]);
    cnt(html, /role="columnheader"/g, 5);

    const bi = ssr(
      <SkillsModule
        snapshot={{ revision: 5, skills: [{ ...skill, id: "genui-cards", name: "genui-cards", source: "builtin" }] }}
        connected onRefresh={noop}
      />,
    );
    expect(btn(bi, "删除genui-cards")).toContain("disabled");
    expect(bi).toContain("内置技能随应用维护，不能删除");
    expect(ssr(<SkillsModule snapshot={null} connected onRefresh={noop} />)).toContain('aria-label="加载技能"');
    expect(ssr(<SkillsModule snapshot={{ revision: 1, skills: [] }} connected onRefresh={noop} />)).toContain("尚无技能");
    eq(
      [skillStatusLabel({ ...skill, enabled: false, diagnostics: ["x"] }), skillStatusLabel({ ...skill, diagnostics: ["x"] })],
      ["已停用", "需处理"],
    );

    const fHtml = ssr(<SkillSettingsFields value={skill} onChange={noop} />);
    cnt(fHtml, /type="checkbox"/g, 4);
    expect(fHtml).not.toContain("/fixture/report");

    const edited: SkillSnapshot = { revision: 6, skills: [{ ...skill, enabled: false }] };
    eq([acceptSkillSnapshot(edited, skillSnap), acceptSkillSnapshot(skillSnap, edited)], [edited, edited]);
    expect(SkillsModule({ snapshot: skillSnap, connected: true, onRefresh: noop }).key)
      .not.toEqual(SkillsModule({ snapshot: null, connected: true, onRefresh: noop }).key);
  });

  it("renders extensions lifecycle and redacts secrets", () => {
    has(
      ssr(<OtherExtensionsModule snapshot={extSnap()} connected onRequest={noop} onRefresh={noop} />),
      ["可安装 acp-kernel 0.0.101"],
      [`aria-label="删除${ext.name}"`],
    );
    const inst = { ...ext, installedVersion: "0.0.99", status: "stopped" as const };
    eq(extensionVersionLabel(inst), "acp-kernel 0.0.99");
    has(
      ssr(<OtherExtensionsModule snapshot={extSnap(inst)} connected onRequest={noop} onRefresh={noop} />),
      ["acp-kernel 0.0.99", `aria-label="删除${ext.name}"`],
    );
    expect(ssr(<OtherExtensionsModule snapshot={extSnap({ ...ext, status: "error", error: "fail api_key=secret-123" })} connected onRequest={noop} onRefresh={noop} />))
      .not.toContain("secret-123");

    const ws: CapabilitiesWorkspaceSnapshot = {
      revision: 1, capabilities: [], connections: [], skills: [],
      skillRevision: 1, jobs: [], inputs: [], extensions: extSnap(),
    };
    has(
      ssr(<CapabilitiesModule snapshot={ws} loading={false} error={null} connected envs={[]} target={{ kind: "extension", id: ext.id }} onRequest={noop} onRefresh={noop} />),
      ["其他扩展列表", 'aria-pressed="true"'],
    );
  });

  it("renders computer-use controls and sends REST payloads", async () => {
    const cu: ComputerUseSnapshotState = { revision: 3, computerUse: { browserEnabled: true, desktopEnabled: false } };
    has(ssr(<ComputerUseModule state={cu} envs={[mac, phone]} connected onRefresh={noop} />),
      ["浏览器操控", "本机 Mac", "macOS"], ["测试手机"]);
    expect(ssr(<ComputerUseModule state={null} envs={[mac]} connected onRefresh={noop} />))
      .toContain('aria-label="加载电脑操控设置"');
    const newer: ComputerUseSnapshotState = { revision: 4, computerUse: { browserEnabled: false, desktopEnabled: false } };
    expect(acceptComputerUseState(newer, cu)).toBe(newer);

    const fMock = vi.fn(async () => new Response(JSON.stringify(skillSnap), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fMock);
    await kuloRest.updateSkill("import-one", { enabled: false, expectedRevision: 5, commandId: "c1" });
    await kuloRest.deleteSkill("import-one", { expectedRevision: 5, commandId: "c2" });
    await kuloRest.importSkill({ source: "owner/repo", expectedRevision: 5, commandId: "c3" });
    await kuloRest.manageExtension("a/b", { operation: "install", expectedRevision: 1, commandId: "c4" });
    await kuloRest.updateComputerUse({ browserEnabled: false, desktopEnabled: false, expectedRevision: 3, commandId: "c5" });
    for (const [url, method] of [
      ["/api/skills/import-one", "PATCH"], ["/api/skills/import", "POST"],
      ["/api/extensions/a%2Fb/operations", "POST"], ["/api/capabilities/computer-use", "PUT"],
    ]) {
      expect(fMock).toHaveBeenCalledWith(url, expect.objectContaining({ method }));
    }
  });
});

describe("search ordering, health snapshots, and forms", () => {
  const plan: SearchPlanView = {
    id: "first", name: "Tavily 工作", adapter: "tavily", enabled: true,
    baseUrl: "https://mcp.tavily.com/mcp", hasCredential: true,
    revision: 3, status: "ready", createdAt: 1, updatedAt: 1,
  };
  const draft: SearchPlanDraft = {
    original: plan, name: plan.name, adapter: "tavily",
    baseUrl: plan.baseUrl!, apiKey: "", enabled: true,
  };
  const fields = (v: SearchPlanDraft) => ssr(<SearchPlanFields draft={v} onChange={noop} />);
  const pw = (h: string) => h.match(/<input\b(?=[^>]*type="password")[^>]*>/)?.[0] ?? "";

  it("reorders priorities and accepts monotonic snapshots", () => {
    eq(reorderedSearchIds(["a", "b", "c", "d"], new Set(["c", "d"]), "a", "before"), ["c", "d", "a", "b"]);
    eq(reorderedSearchIds(["a", "b", "c", "d"], new Set(["a"]), "c", "after"), ["b", "c", "a", "d"]);
    const ids = ["a", "b", "c"];
    expect(reorderedSearchIds(ids, new Set(["a"]), "a", "after")).toBe(ids);
    expect(reorderedSearchIds(ids, new Set(["ext"]), "b", "before")).toBe(ids);

    const ready: SearchSnapshot = { revision: 4, healthRevision: 7, plans: [plan] };
    const stale: SearchSnapshot = { revision: 4, healthRevision: 6, plans: [{ ...plan, status: "error" }] };
    const removed: SearchSnapshot = { revision: 5, healthRevision: 7, plans: [] };
    eq([
      acceptSearchSnapshot(ready, stale),
      acceptSearchSnapshot(stale, ready),
      acceptSearchSnapshot(ready, removed),
      acceptSearchSnapshot(removed, { ...ready, healthRevision: 8 }),
    ], [ready, ready, removed, removed]);
  });

  it("validates credentials, endpoints, and serialization", () => {
    for (const adapter of ["exa", "tavily", "brave", "duckduckgo"] as const) {
      expect(fields({ ...draft, adapter })).not.toContain("搜索模型");
    }
    const exa = fields({ ...draft, original: undefined, adapter: "exa", baseUrl: "https://mcp.exa.ai/mcp" });
    expect(exa).toContain("免费搜索可留空");
    expect(pw(exa)).not.toContain("required");
    has(fields({ ...draft, original: undefined, adapter: "duckduckgo" }), [], ["API Key", 'type="url"']);

    expect(searchPlanInput(draft)).not.toHaveProperty("apiKey");
    expect(searchPlanInput({ ...draft, apiKey: "  new-key  " })).toHaveProperty("apiKey", "new-key");
    expect(pw(fields(draft))).not.toContain("required");
    for (const d of [
      { ...draft, original: undefined },
      { ...draft, original: undefined, adapter: "brave" as const },
      { ...draft, baseUrl: "https://other.example/mcp" },
    ]) {
      expect(pw(fields(d))).toContain("required");
    }
    const legacy = searchPlanDraft({
      ...plan, adapter: "brave", baseUrl: "https://legacy.example/v1",
      hasCredential: false, status: "needs_auth",
    });
    eq(legacy.baseUrl, "https://api.search.brave.com");
    expect(pw(fields(legacy))).toContain("required");
    expect(searchPlanInput({ ...draft, adapter: "duckduckgo", apiKey: "ignored" })).not.toHaveProperty("apiKey");
  });

  it("renders loading, empty, prioritized rows, and failures", () => {
    has(ssr(<SearchModule snapshot={{ revision: 1, plans: [] }} connected onRefresh={noop} />), ["尚未添加搜索方案"], ["加载搜索配置"]);
    expect(ssr(<SearchModule connected onRefresh={noop} />)).toContain("加载搜索配置");

    const custom = { ...plan, name: "日常搜索", adapter: "exa" as const, hasCredential: false, status: "unverified" as const };
    const html = ssr(<SearchModule snapshot={{ revision: 5, plans: [custom, { ...plan, id: "second", name: "Tavily 备用" }] }} connected onRefresh={noop} />);
    const hdr = html.match(/class="kulo-search-plan-head[^"]*"[^>]*>(.*?)<\/div>/)?.[1] ?? "";
    eq([...hdr.matchAll(/<span\b[^>]*>(.*?)<\/span>/g)].map((m) => m[1]), ["", "优先级", "方案名称", "搜索服务", "状态", "启用", "操作"]);
    has(html, ["优先级 1", "优先级 2", "测试日常搜索", "重新测试Tavily 备用", "免费"]);

    const fHtml = ssr(<SearchModule snapshot={{
      revision: 5, healthRevision: 1,
      plans: [{ ...plan, status: "error", error: "连接失败详情", failure: { kind: "network", message: "连接失败详情", retryable: true } }],
    }} connected onRefresh={noop} />);
    expect(fHtml.split("连接失败详情")).toHaveLength(2);
    expect(fHtml).toContain("连接失败");
  });
});

describe("scheduled tasks and archived conversations", () => {
  const act = { canQueue: true, stop: async () => {}, delete: async () => {} };
  const exAt = Date.parse("2026-11-17T09:00:00+08:00");
  const tk = (id: string, patch: Partial<TicketCardView> = {}) => makeTicket({
    id, title: id, status: "waiting", waiting: { reason: "time", since: 1, until: exAt },
    schedule: { executeAt: exAt, nextRunAt: exAt }, ...patch,
  });
  const arch = (id: string, patch: Partial<TopicSummary> = {}) => makeTopic({ id, title: id, archived: true, ...patch });

  it("lists schedules and gates queue/connection", () => {
    const html = ssr(<ScheduledTasksModule loaded connected actions={act} tickets={[
      tk("待执行的晨报", { schedule: { executeAt: exAt, nextRunAt: exAt, repeatEverySeconds: 86400 } }),
      tk("已停止的巡检", { status: "stopped", waiting: undefined, schedule: { executeAt: exAt, nextRunAt: null } }),
      tk("已完成的提醒", { status: "ready", waiting: undefined, schedule: { executeAt: exAt, nextRunAt: null } }),
      tk("普通任务", { schedule: undefined }),
      tk("已删除的计划", { schedule: { executeAt: exAt, nextRunAt: null, deletedAt: 2 } }),
    ]} />);
    has(html, ["每天", "已停止的巡检"], ["普通任务", "已删除的计划"]);
    expect(btn(html, "停止「待执行的晨报」")).not.toContain('disabled=""');
    expect(btn(html, "停止「已停止的巡检」")).toContain('disabled=""');
    expect(btn(html, "删除「已停止的巡检」")).not.toContain('disabled=""');
    eq(SETTINGS_MODULES.filter((m) => m.id === "schedules").map((m) => m.title), ["定时任务"]);

    const off = ssr(<ScheduledTasksModule loaded connected={false} actions={act} tickets={[tk("离线巡检")]} />);
    expect(off).toContain("与中枢连接已断开");
    expect((off.match(/<button\b[^>]*>/g) ?? []).every((b) => !b.includes('disabled=""'))).toBe(true);
    const noQ = ssr(<ScheduledTasksModule loaded connected actions={{ ...act, canQueue: false }} tickets={[tk("只读巡检")]} />);
    expect((noQ.match(/<button\b[^>]*>/g) ?? []).every((b) => b.includes('disabled=""'))).toBe(true);
    expect(ssr(<ScheduledTasksModule connected loaded={false} tickets={[]} />)).toContain("加载中");
    expect(ssr(<ScheduledTasksModule connected loaded tickets={[]} />)).toContain("暂无定时任务");
    expect(ssr(<KuloSettingsBoard module="schedules" settings={{} as never} envs={[]} tickets={[tk("设置页的巡检")]} ticketsLoaded connected={false} scheduledTaskActions={act} onSettingsUpdated={noop} />))
      .toContain("设置页的巡检");
  });

  it("lists archived topics with restore and error states", () => {
    const html = ssr(<ArchivedConversationsModule loaded connected topics={[
      arch("普通归档话题"), arch("项目归档话题", { projectId: "p1" }), arch("主对话归档 · 2026", { archivedFromRoot: true }),
      arch("活跃话题", { archived: false }), arch("已删除话题", { deletedAt: 3 }), arch("root", { title: "主会话" }), arch("其他主会话", { master: true }),
    ]} projects={[{ id: "p1", name: "照明项目" }]} />);
    has(html, ["普通归档话题", "项目归档话题", "照明项目", "主对话归档", "kulo-settings-table-scroll"], ["活跃话题", "已删除话题", "主会话", "其他主会话"]);
    cnt(html, /<button\b[^>]*>/g, 3);
    expect(ssr(<ArchivedConversationsModule loaded connected={false} topics={[arch("离线归档")]} projects={[]} />).match(/<button\b[^>]*>/)?.[0]).toContain('disabled=""');
    expect(ssr(<ArchivedConversationsModule connected loaded={false} topics={[]} projects={[]} />)).toContain("加载中");
    expect(ssr(<ArchivedConversationsModule connected loaded topics={[]} projects={[]} />)).toContain("暂无已归档会话");
    has(ssr(<KuloSettingsBoard module="archives" settings={{} as never} envs={[]} topics={[]} projects={[]} topicsLoaded={false} snapshotError="存储异常" onSnapshotRefresh={noop} onSettingsUpdated={noop} />),
      ["存储异常", "重试"]);
  });
});

describe("system permissions and cross-platform convergence", () => {
  const darwinEnv = makeEnvNode({ id: "remote", name: "办公室 Mac", capabilities: ["agent-desktop"] });

  it("registers permissions and scopes by device", () => {
    mo(SETTINGS_MODULES.find((m) => m.id === "permissions")!, { title: "系统权限", icon: "shield" });
    vi.spyOn(Select, "Popover").mockImplementation(({ children }) => <>{children}</>);

    const unmatched = ssr(<SystemPermissionsModule envs={[darwinEnv]} />);
    has(unmatched, ["当前客户端", "办公室 Mac"]);
    has(unmatched.slice(unmatched.indexOf('aria-label="系统权限列表"')), ["麦克风"], ["辅助功能"]);

    const localMac = makeEnvNode({ id: "local", name: "MacBook-Pro.local", kind: "local", capabilities: ["agent-desktop"] });
    const offlineMac = makeEnvNode({ id: "offline", name: "离线工作站", online: false, capabilities: ["agent-desktop"] });
    const allThree = ssr(<SystemPermissionsModule envs={[offlineMac, darwinEnv, localMac]} currentDeviceId="local" />);
    expect(allThree.split('<span class="kulo-device-local-tag">本机</span>').length - 1).toBeGreaterThanOrEqual(2);
    ord(allThree.slice(allThree.indexOf('role="listbox"')), "MacBook-Pro.local", "办公室 Mac", "离线工作站");
    has(allThree, ["辅助功能", "屏幕录制"]);

    const rem = ssr(<SystemPermissionsModule envs={[localMac, { ...darwinEnv, id: "macmini", name: "MacMini" }]} currentDeviceId="local" entry={{ id: "e1", kind: "accessibility", envId: "macmini" }} />);
    has(rem.slice(rem.indexOf('aria-label="系统权限列表"')), ["辅助功能"], ["麦克风"]);

    const lin = ssr(<SystemPermissionsModule envs={[
      makeEnvNode({ id: "linux-local", name: "LocalStation", kind: "local", platform: "linux", capabilities: ["fs", "bash"] }),
      makeEnvNode({ id: "win-remote", name: "WinPC", platform: "win32", capabilities: ["fs"] }),
    ]} currentDeviceId="linux-local" />);
    has(lin, [], ["WinPC", "不支持 macOS 系统权限检查"]);
  });

  it("checks browser mic fallback", async () => {
    const query = vi.fn().mockResolvedValue({ state: "prompt" });
    vi.stubGlobal("window", {
      isSecureContext: true,
      kuloDesktop: {
        systemPermissions: {
          status: vi.fn().mockResolvedValue({ platform: "linux", permissions: [{ kind: "microphone", state: "unsupported" }] }),
          requestMicrophone: vi.fn(), openSettings: vi.fn(),
        },
      },
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() }, permissions: { query } });
    eq(await readMicrophonePermission(), { kind: "microphone", state: "not-determined" });
    expect(query).toHaveBeenCalledOnce();
  });
});

describe("voice configuration UI and save policy", () => {
  const mkOpt = (
    pId: string, pName: string, mId: string, api: string, baseUrl: string,
    preset: string, protocolAdapter: ConfiguredPurposeModelOption["protocolAdapter"], voices: string[],
  ): ConfiguredPurposeModelOption => ({
    selectionKey: `${pId}::${mId}`, providerId: pId, providerName: pName,
    modelId: mId, modelName: mId, label: `${mId} · ${pName}`, api: api as never,
    baseUrl, preset, protocolAdapter, voices, authenticated: true,
  });
  const snapshot: VoiceSnapshot = {
    revision: 4, asr: { enabled: true, status: "ready" },
    tts: { enabled: true, provider: "minimax-cn", providerId: "api-minimax-cn", modelId: "speech-2.8-turbo", voice: "male-qn-qingse", speed: "normal", hasCredential: true },
    call: { enabled: true, provider: "vertex", providerId: "api-vertex", modelId: "gemini-3.8-live", voice: "Aoede", hasCredential: true, status: "unverified" },
  };
  const sampleTts = [
    mkOpt("api-minimax-cn", "MiniMax · 国内", "speech-2.8-turbo", "anthropic-messages", "https://api.minimaxi.com/anthropic", "minimax-cn", "minimax-t2a", ["male-qn-qingse", "female-shaonv"]),
    mkOpt("api-openai", "OpenAI / Codex", "gpt-4o-mini-tts", "openai-responses", "https://api.openai.com/v1", "openai", "openai-speech", ["alloy", "nova"]),
  ];
  const sampleLive = [mkOpt("api-vertex", "Google Vertex AI", "gemini-3.8-live", "google-vertex", "https://aiplatform.googleapis.com", "google-vertex", "vertex-live", ["Aoede", "Kore"])];
  const baseSnap: VoiceSnapshot = { ...snapshot, asr: { enabled: false, status: "ready" }, tts: { ...snapshot.tts, enabled: false }, call: { ...snapshot.call, enabled: false, status: "ready" } };
  const dirtyEd = () => {
    const ed = createVoiceSettingsEditor(baseSnap);
    ed.draft.tts = { ...selectTtsModelOption(ed.draft.tts, { providerId: "api-google", modelId: "gemini-3.8-flash-tts", protocolAdapter: "gemini-tts", voices: ["Kore", "Puck"] }), voice: "Puck" };
    ed.draft.call = { ...selectCallModelOption(ed.draft.call, { providerId: "api-openai", modelId: "gpt-live-1", protocolAdapter: "openai-realtime", voices: ["marin", "quartz"] }), voice: "quartz" };
    return ed;
  };
  const renF = (s = snapshot, extra: Partial<Parameters<typeof VoiceSettingsFields>[0]> = {}) =>
    ssr(<VoiceSettingsFields snapshot={s} draft={voiceSettingsDraft(s)} ttsModels={sampleTts} liveModels={sampleLive} onChange={noop} onToggle={noop} {...extra} />);

  it("keeps passive status, header actions, and compact ASR", () => {
    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue({
      snapshot: { ...snapshot, asr: { ...snapshot.asr, status: "unprepared" } },
      clientId: "voice-settings", call: { active: false },
    } as unknown as voiceCtx.VoiceWorkspace);
    const html = ssr(<VoiceModule connected />);
    const sts = [...html.matchAll(/<div class="kulo-settings-section-title-group">([\s\S]*?)<\/div>/g)].map((m) => m[1]!);
    expect(sts).toHaveLength(3);
    for (const s of sts) has(s, ["<h2", "chip"], ["<button"]);
    has(sts.join(""), ["已配置", "待验证"]);
    const acts = [...html.matchAll(/<div class="kulo-voice-settings-header-actions">([\s\S]*?)<\/div>/g)].map((m) => m[1]!);
    expect(acts).toHaveLength(3);
    for (const a of acts) {
      expect(a).toContain("button--ghost");
      ord(a, "<button", 'role="switch"');
    }
    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue({ snapshot, clientId: "voice-settings", call: { active: false } } as unknown as voiceCtx.VoiceWorkspace);
    has(ssr(<VoiceModule connected />).match(/<section\b[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? "", ["本地可用"], ["<button"]);
  });

  it("renders selectors, busy locks, and empty drafts", () => {
    const html = renF(snapshot, { ttsFooter: <span>TTS_SAVE</span>, callFooter: <span>CALL_SAVE</span> });
    cnt(html, /class="[^"]*\bkulo-form-field\b/g, 5);
    has(html, ["speech-2.8-turbo · MiniMax · 国内", "gemini-3.8-live · Google Vertex AI"], ['type="password"']);
    const forms = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)].map((m) => m[1]!);
    eq([forms[0]?.includes("TTS_SAVE"), forms[1]?.includes("CALL_SAVE")], [true, true]);
    has(renF(snapshot, { busy: true }), ['inert=""', 'aria-readonly="true"']);

    const empty: VoiceSnapshot = {
      revision: 0, asr: { enabled: true, status: "ready" },
      tts: { enabled: false, modelId: "", voice: "", speed: "normal", hasCredential: false },
      call: { enabled: false, modelId: "", voice: "", hasCredential: false, status: "unverified" },
    };
    const vals = [...renF(empty).matchAll(/<span\b[^>]*data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/g)].map((m) => m[1]);
    expect(vals).toContain("未选择");
    expect(vals.join(" ")).not.toContain("speech-2.8-turbo");
  });

  it("reports TTS status, fingerprints, and chat voice controls", () => {
    eq([
      voiceTtsStatusLabel(snapshot),
      voiceTtsStatusLabel({ ...snapshot, tts: { ...snapshot.tts, enabled: false } }),
      voiceTtsStatusLabel({ ...snapshot, tts: { ...snapshot.tts, hasCredential: false } }),
    ], ["已配置", "已关闭", "待连接"]);

    const before = voiceTtsFingerprint(snapshot);
    for (const p of [{ providerId: "api-other" }, { provider: "gemini" as const }, { modelId: "diff" }, { voice: "other" }, { speed: "fast" as const }]) {
      expect(voiceTtsFingerprint({ ...snapshot, tts: { ...snapshot.tts, ...p } })).not.toBe(before);
    }
    expect(voiceTtsFingerprint({ ...snapshot, revision: 5 })).not.toBe(before);

    const mkWs = (active = false, callEnabled = true) => ({
      snapshot: { ...snapshot, call: { ...snapshot.call, enabled: callEnabled } },
      connected: true, clientId: "voice-test", recordingActive: false, setRecordingActive: vi.fn(), call: { active, start: vi.fn(), expand: vi.fn() },
    }) as unknown as voiceCtx.VoiceWorkspace;
    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue(mkWs(true));
    const ch = ssr(
      <KuloComposer draftText="" onDraftTextChange={noop} attachments={[]} onEnqueueFiles={noop}
        onRemoveAttachment={noop} onSubmit={noop} onTranscribeVoice={async () => ""}
        connected placeholder="输入消息" conversationKey="root" />,
    );
    expect(ch).not.toContain('aria-label="开始通话"');
    expect(btn(ch, "语音输入")).toMatch(/disabled|aria-disabled="true"/);

    vi.spyOn(voiceCtx, "useVoiceWorkspace").mockReturnValue(mkWs(false, false));
    expect(ssr(<VoiceMessage conversationKey="root" asset={{ id: "v1", name: "语音.webm", kind: "audio", presentation: "voice", mimeType: "audio/webm", size: 100, url: "/api/uploads/v1", transcript: { text: "后台识别内容", status: "ready" } }} />))
      .not.toContain("后台识别内容");
  });

  it("builds voice inputs without secrets", () => {
    const ed = dirtyEd();
    eq(voiceToggleInput(ed.base, "asr", true), { expectedRevision: 4, asr: { enabled: true } });
    eq(voiceSettingsInput(ed.draft, baseSnap, "tts"), {
      expectedRevision: 4,
      tts: { enabled: false, provider: "gemini", providerId: "api-google", modelId: "gemini-3.8-flash-tts", voice: "Puck", speed: "normal" },
    });
    expect(JSON.stringify(voiceSettingsInput(ed.draft, baseSnap, "call"))).not.toMatch(/apiKey|hasCredential|status/);
    eq(voiceAsrSourceInput(baseSnap), { expectedRevision: 4, asr: { enabled: false, source: "local", providerId: "", modelId: "" } });
    eq(voiceAsrSourceInput(baseSnap, { providerId: "api-openai", modelId: "gpt-4o-transcribe" }).asr?.source, "provider");
    eq(selectTtsModelOption(createVoiceSettingsEditor(baseSnap).draft.tts, { providerId: "api-fish", modelId: "s3", protocolAdapter: "fish-tts", preset: "fish-audio", voices: ["default"] }).provider, "fish-audio");
    eq(shortApiLabel("openai-completions", "fish-audio"), "Fish Audio TTS");
  });

  it("rebases updates, clears saved scope, and detects conflicts", () => {
    const ed = dirtyEd();
    const t = acceptVoiceSettings(ed, { ...baseSnap, revision: 5, tts: { ...baseSnap.tts, enabled: true } }, { expectedRevision: 4 });
    eq([t.conflicts, voiceFormDirty(t.draft, t.base, "tts")], [{ tts: false, call: false }, true]);
    const s = acceptVoiceSettings(ed, { ...baseSnap, revision: 5, tts: { ...baseSnap.tts, provider: "gemini", providerId: "api-google", modelId: ed.draft.tts.modelId, voice: "Puck" } }, { expectedRevision: 4, savedScope: "tts" });
    eq([voiceFormDirty(s.draft, s.base, "tts"), voiceFormDirty(s.draft, s.base, "call")], [false, true]);
    const c = acceptVoiceSettings(ed, { ...baseSnap, revision: 5 });
    eq(c.conflicts, { tts: true, call: true });
    eq(discardVoiceSettingsScope(c, { ...baseSnap, revision: 5 }, "tts").conflicts, { tts: false, call: true });
    eq(acceptVoiceSettings(ed, { ...baseSnap, call: { ...baseSnap.call, status: "error", error: "fail" } }).conflicts, { tts: false, call: false });
    const newer = createVoiceSettingsEditor({ ...baseSnap, revision: 6, tts: { ...baseSnap.tts, voice: "new-voice" } });
    newer.draft.tts.voice = "draft";
    expect(acceptVoiceSettings(newer, baseSnap)).toBe(newer);
    eq(discardVoiceSettingsScope(newer, baseSnap, "tts").draft.tts.voice, "new-voice");
  });
});
