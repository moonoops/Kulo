import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
  createModels, createProvider, fauxAssistantMessage, fauxProvider, fauxText, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  AgentDoc, ROOT_CONVERSATION_ID, defineExtension, defineTool, type ConversationId, type ConversationView, type EntryRecord,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { compile, obj } from "@earendil-works/pi-schema";
import {
  ANDROID_TOOL_CATALOG, inspectSensitiveText, redactSensitiveText, type AndroidEnvStatus, type RolePreset,
  type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import {
  KuloStateDoc, KuloUploadStore, buildLiveToolActionMeta as liveMeta, classifyToolAction, extractDisplayMessages, extractLiveState,
  extractSafeHostname, finalizeToolActionMeta as finMeta, resolveHubConfig,
} from "@kulo/hub";
import { ASSET_INSPECTION_MAX_SERIALIZED_BYTES as MAX_ASSET_BYTES, inspectAssetContent } from "../packages/hub/src/asset-inspection.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { buildPhilosophyPrompt, buildSettingsPhilosophyPrompt, createOrchestratorSections } from "../packages/hub/src/prompts.js";
import { buildComputerWorkerCraftSection } from "../packages/hub/src/prompts/worker-craft.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/recent-work.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { normalizeToolActionName } from "../packages/hub/src/tool-step-summary.js";
import {
  ANDROID_HIGH_RISK_PERMISSIONS, TOOL_SURFACE_BY_NAME, TOOL_SURFACE_ENTRIES, assertUniqueExtensionTools, resolveSettingsPreloadedTools,
  resolveSurfaceTools, type ToolSurfaceRuntimeState,
} from "../packages/hub/src/tool-surface.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../packages/hub/src/tools-router.js";
import { createWebFetchTool } from "../packages/hub/src/tools-worker.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { collectContextTools, createHubFixture, toolTurn } from "./helpers/hub-harness.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { useTempDir, waitFor } from "./helpers/temp-env.js";

const cls = (
  name: string,
  args: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => classifyToolAction({ name, args, ...extra } as Parameters<typeof classifyToolAction>[0]);

afterEach(() => {
  vi.restoreAllMocks();
});

const surf = (
  audience: ToolSurfaceRuntimeState["audience"],
  extra: Partial<ToolSurfaceRuntimeState> = {},
): ToolSurfaceRuntimeState => ({
  audience, memoryEnabled: false, sharedMemoryEnabled: false, ttsEnabled: false, webSearchAvailable: true, customizationEnabled: false,
  deviceInviteAvailable: false, ...extra,
});

const ORCHESTRATOR_BENCHMARK: ReadonlyArray<[string, readonly string[]]> = [
  ["把深色模式打开，切换夜间主题", ["kulo_settings_appearance"]], ["切换成浅色模式外观", ["kulo_settings_appearance"]],
  ["查看当前的并发和角色设置配置", ["kulo_settings_read"]], ["读取一下现在的模型和设备设置", ["kulo_settings_read"]], ["修改并发上限和子智能体数量设置", ["kulo_settings_update"]],
  ["把自动归档天数改一下", ["kulo_settings_update"]], ["帮我打开设置页面去添加 API 密钥", ["kulo_settings_navigate"]],
  ["跳转到长期记忆设置页配置", ["kulo_settings_navigate"]], ["检查本机是否安装了 Hindsight 长期记忆服务", ["kulo_memory_service_read"]],
  ["卸载删除本机 Hindsight 记忆服务", ["kulo_memory_service_prepare"]], ["查看后台处理模型和本机小模型硬件建议", ["kulo_assistant_read"]],
  ["切换后台处理模型到已接入的 kulo-provider 或部署本机小模型", ["kulo_assistant_configure"]],
  ["注册局域网自建推理服务的免密 OpenAI 兼容模型（Ollama / vLLM）", ["kulo_local_model_register"]], ["搜索以前聊过的历史聊天记录", ["kulo_history_search"]],
  ["查找之前对话里提到过的原文", ["kulo_history_search"]], ["读取历史消息 entry_id 的完整原文", ["kulo_history_read"]], ["查看所有项目列表和绑定的工作目录", ["kulo_projects"]],
  ["列出这个项目下面的所有对话话题", ["kulo_project_conversations"]], ["新建一个项目并绑定本地工程目录", ["kulo_project_create"]],
  ["修改项目名称和项目备注", ["kulo_project_update"]], ["删除归档这个旧项目", ["kulo_project_delete"]], ["恢复刚才误删的项目", ["kulo_project_restore"]],
  ["给当前对话改个名字，修改话题标题", ["kulo_conversation_rename"]], ["把这个对话话题移入指定项目", ["kulo_conversation_move"]],
  ["找回还原已删除的历史对话话题", ["kulo_conversation_restore"]], ["搜索同一个项目里其他话题的聊天历史", ["kulo_project_history"]],
  ["看看当前有哪些可用的生图和视频生成模型能力", ["kulo_media_capabilities"]], ["帮我画一张赛博朋克猫咪插画图片", ["kulo_generate_image"]],
  ["生成一张产品海报生图", ["kulo_generate_image"]], ["生成一段五秒钟的海浪动画视频", ["kulo_generate_video"]], ["查询刚才提交的生图视频媒体任务进度", ["kulo_media_job"]],
  ["把这段文字转成语音朗读配音发给我", ["kulo_synthesize_speech"]], ["查看已保存的 SSH 服务器和应用连接列表", ["kulo_connections"]],
  ["使用已保存的 SSH 连接执行远程命令", ["kulo_connection_use"]], ["给运行中的工单分配授权连接权限", ["kulo_connection_grant"]],
  ["读取身份协议和协作关系身份文档", ["kulo_identity_read"]], ["提交一份新的人设身份协议修改提案", ["kulo_identity_propose"]],
  ["记住我的沟通偏好，更新协作关系", ["kulo_relationship_update"]], ["把侧边栏猫咪头像表情切成开心状态", ["kulo_expression"]],
  ["生成设备配对码邀请另一台电脑接入互联", ["kulo_device_invite"]], ["查看后台工单的实时运行进度和子任务详情", ["kulo_inspect"]], ["关闭清理已经废弃的旧工单", ["kulo_close"]],
  ["刷新更新刚才那张交互卡片的内容", ["kulo_ui_update"]], ["画一个系统架构流程图或者柱状图 SVG 图表", ["kulo_ui_diagram"]],
  ["把工作区里的报告文件作为附件发送发布到聊天", ["kulo_publish_asset"]], ["打开浏览器访问动态渲染网页获取快照", ["kulo_browser"]],
  ["对长期记忆做深度反思归纳历史原因", ["hindsight_reflect"]], ["查看长期记忆里的心智模型列表和主题综述", ["hindsight_list_mental_models", "hindsight_get_mental_model"]],
  ["新建创建一个长期心智模型综述", ["hindsight_create_mental_model"]],
  ["浏览长期记忆知识页目录树结构", ["hindsight_get_page_tree", "hindsight_list_knowledge_pages"]],
  ["把那条过时错误的旧记忆标记失效作废掉", ["hindsight_invalidate_memory"]],
];

const ANDROID_BENCHMARK: ReadonlyArray<[string, readonly string[]]> = [
  ["翻页滚动自动采集收集手机长列表里的多页内容", ["android_collect"]], ["在后台虚拟屏幕创建管理虚拟屏运行手机应用不打扰主屏", ["android_virtual_screen"]],
  ["查询手机里某个安装软件应用的包名版本和详细信息", ["android_app_info"]], ["查看手机通知栏里的最新消息提醒", ["android_notifications_query"]],
  ["查询手机日历里的今天会议日程安排", ["android_calendar_query"]], ["在手机通讯录里查找联系人的电话号码", ["android_contacts_query"]],
  ["查看手机短信和通话记录以及剪贴板", ["android_device_data"]], ["获取手机当前的 GPS 定位经纬度位置", ["android_location"]], ["扫描附近的 WiFi 无线网络热点", ["android_wifi"]],
  ["蓝牙扫描并连接蓝牙耳机设备", ["android_bluetooth"]], ["在手机屏幕上执行双指缩放或多点手势滑动操作", ["android_gesture"]],
  ["按精确像素坐标点击手机屏幕上的指定坐标位置", ["android_tap_xy"]], ["遇到验证码或密码登录页面请求人工接管操作手机", ["android_handoff"]],
  ["向手机推送发送一条本地通知消息提醒", ["android_notify"]], ["调节手机媒体音量和屏幕亮度勿扰模式", ["android_settings_set", "android_settings_get"]],
  ["浏览列出手机授权文件夹里的文件列表", ["android_file_list", "android_file_grants"]], ["把手机里的照片文档导出提取出来", ["android_file_export"]],
  ["用手机浏览器打开指定网址网页", ["android_browser_open"]], ["开启手机麦克风开始录音", ["android_audio_start"]],
  ["把录音音频语音转文字听写出来", ["android_audio_transcribe"]], ["统计今天手机屏幕使用时间和应用前台时长", ["android_usage_query"]],
  ["查看手机电池耗电排行情况", ["android_battery_usage"]], ["测试手机网络 ping 和 DNS 延迟连通性", ["android_network_probe"]],
  ["打开手机手电筒快捷开关", ["android_device_shortcut"]], ["用手机红外遥控器控制空调电视", ["android_infrared"]],
];

describe("Declarative Tool Surface, WebFetch SSRF Guard & Live Sync", () => {
  it("enforces surface entries, audience/Android gates, and web_fetch SSRF guard", async () => {
    const names = TOOL_SURFACE_ENTRIES.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
    for (const a of ANDROID_TOOL_CATALOG) {
      expect(TOOL_SURFACE_BY_NAME.has(a.name)).toBe(true);
    }

    const mkTool = (name: string, desc = name) =>
      defineTool({ name, description: desc, parameters: obj({}), execute: async () => ({ output: [] }) });
    expect(() =>
      assertUniqueExtensionTools([
        defineExtension({ name: "a", tools: [mkTool("dup", "a")] }), defineExtension({ name: "b", tools: [mkTool("dup", "b")] }),
      ]),
    ).toThrow(/Duplicate tool registration 'dup'/);

    const mockTools = TOOL_SURFACE_ENTRIES.map((e) => mkTool(e.name));
    const sNames = (
      aud: ToolSurfaceRuntimeState["audience"],
      extra?: Partial<ToolSurfaceRuntimeState>,
    ) => resolveSurfaceTools(mockTools, surf(aud, extra)).map((t) => t.name);
    const winTools = TOOL_SURFACE_ENTRIES.filter((e) => e.scope === "window").map((e) => e.name);
    expect(winTools.length).toBeGreaterThan(15);

    const allOn = {
      memoryEnabled: true, sharedMemoryEnabled: true, ttsEnabled: true, customizationEnabled: true, deviceInviteAvailable: true,
      allowSubagents: true,
    };
    const nonSettings = ["chat", "computer-worker", "computer-subagent", "android-worker", "android-subagent"] as const;
    for (const aud of nonSettings) {
      const got = sNames(aud, allOn);
      for (const wt of winTools) {
        expect(got).not.toContain(wt);
      }
    }

    const setTools = sNames("settings", { deviceInviteAvailable: true, settingsModule: "machines" });
    expect(setTools).not.toContain("kulo_device_invite");
    expect(setTools).toContain("kulo_devices_manage");
    for (const mod of ["models", "connections"] as const) {
      const pre = resolveSettingsPreloadedTools(surf("settings", { settingsModule: mod }));
      expect(pre).toEqual(expect.arrayContaining(["kulo_assistant_read", "kulo_assistant_configure"]));
    }
    const wkPre = resolveSettingsPreloadedTools(surf("settings", { settingsModule: "workers" }));
    expect(wkPre).not.toContain("kulo_assistant_read");

    const roWork = sNames("computer-worker", { readOnly: true, ttsEnabled: true });
    for (const h of ["kulo_media_export", "kulo_synthesize_speech", "kulo_ui_show", "kulo_inspect_asset"]) {
      expect(roWork).not.toContain(h);
    }
    const subT = sNames("computer-subagent", { readOnly: false, allowSubagents: true });
    for (const h of ["kulo_report", "kulo_wait", "kulo_subagent"]) {
      expect(subT).not.toContain(h);
    }
    expect(subT).toContain("kulo_media_export");

    const ungranted: AndroidEnvStatus = {
      version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device", "observe", "control", "apps"],
      capabilities: ANDROID_TOOL_CATALOG.map((i) => ({ action: i.action, available: true })),
    };
    const phone1 = makeEnvDescriptor({
      id: "phone-1", name: "Phone", kind: "reverse-ws", platform: "android", rootDir: "", executionKind: "native-device",
      capabilities: ["android-device", "android-native-v1"], android: ungranted,
    });
    const aUng = sNames("android-worker", { androidTargets: [phone1] });
    const granted = { ...ungranted, grants: [...ungranted.grants, "memoryRead", "memoryWrite", "nfcEmulation"] };
    const aGr = sNames("android-worker", { androidTargets: [{ ...phone1, android: granted }] });
    for (const hr of Object.keys(ANDROID_HIGH_RISK_PERMISSIONS)) {
      expect(aUng).not.toContain(hr);
      expect(aGr).toContain(hr);
    }
    expect(TOOL_SURFACE_BY_NAME.get("android_open")!.tierFor(surf("android-worker", { readOnly: false }))).toBe("resident");
    expect(TOOL_SURFACE_BY_NAME.get("android_open")!.tierFor(surf("android-worker", { readOnly: true }))).toBe("deferred");
    expect(TOOL_SURFACE_BY_NAME.get("android_apps")!.tierFor(surf("android-worker", { readOnly: true }))).toBe("resident");

    const fetchPage = vi.fn(async (url: string) => ({
      url, title: "Spec", content: "Public spec body", truncated: false, sources: [{ id: "s1", title: "Spec", url }],
    }));
    const wf = createWebFetchTool(() => ({ fetch: fetchPage }) as never);
    const mkApi = (status: string) =>
      ({
        conversationId: 42,
        snapshot: async (doc: { kind: string }) => {
          if (doc.kind === KuloStateDoc.kind) {
            return {
              tickets: { "T-1": { id: "T-1", status, workerConversationId: 42, runEpoch: 1 } }, conversationToTicket: { "42": "T-1" },
              conversationToTopic: {}, topics: {},
            };
          }
          return doc.kind === SettingsAssistantDoc.kind ? { conversationId: null } : undefined;
        },
      }) as unknown as ToolExecutionApi;
    expect((await wf.execute({ url: "https://93.184.216.34/spec" }, mkApi("stopped"), ctx)).isError).toBe(true);
    expect(fetchPage).not.toHaveBeenCalled();
    const ok = await wf.execute({ url: "https://93.184.216.34/spec" }, mkApi("running"), ctx);
    expect(ok.isError).toBeUndefined();
    expect(JSON.stringify(ok.output)).toContain("Public spec body");
    expect((await wf.execute({ url: "http://127.0.0.1:8080/internal" }, mkApi("running"), ctx)).isError).toBe(true);
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  it("synchronizes live settings across Chat, Settings Assistant, Workers, and Lark/notif guard", async () => {
    const seenMain: string[][] = [];
    const seenSet: string[][] = [];
    const seenWork: string[][] = [];
    let phase = 0;
    let wRuns = 0;
    const prov = fauxProvider({ provider: "surf-t", models: [{ id: "m1" }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(prov));
    prov.setResponses(
      Array.from({ length: 40 }, () => (req: TranscriptContext) => {
        const offered = [...collectContextTools(req)];
        if (offered.includes("kulo_report")) {
          seenWork.push(offered);
          return ++wRuns === 1
            ? toolTurn("kulo_wait", { reason: "user", detail: "wait" })
            : toolTurn("kulo_report", { state: "ready", summary: "ok" });
        }
        if (offered.includes("kulo_connection_prepare")) {
          seenSet.push(offered);
          const readDone = req.messages.some((m) => m.role === "toolResult" && m.toolName === "kulo_skill_read");
          return readDone
            ? fauxAssistantMessage([fauxText("read-genui")])
            : toolTurn("kulo_skill_read", { id: "genui-cards" });
        }
        seenMain.push(offered);
        phase += 1;
        if (phase === 1) return toolTurn("tool_search", { query: "读取设置 修改设置", limit: 3 });
        if (phase === 2) return toolTurn("kulo_settings_read", { section: "workers" });
        if (phase === 3) {
          return toolTurn("kulo_settings_update", {
            block: "executor", changes: JSON.stringify({ maxSubagentsPerTicket: 5 }), title: "cap",
          });
        }
        if (phase === 4) return fauxAssistantMessage([fauxText("updated")]);
        if (phase === 5) return toolTurn("kulo_skill_read", { id: "diagram-design" });
        return fauxAssistantMessage([fauxText("mounted")]);
      }),
    );

    const fx = await createHubFixture({
      models,
      provider: "surf-t",
      modelId: "m1",
      enableLocalEnv: true,
      config: {
        memory: {
          enabled: false,
          endpoint: "http://127.0.0.1:19999",
          accessMode: "kulo",
          routerApiKey: "r".repeat(36),
          workerApiKey: "w".repeat(36),
        },
      },
    });

    await (await fx.hub.sendUserMessage("cap 5")).wait(ctx);
    expect(fx.hub.getSettingsView().blocks.executor.value.maxSubagentsPerTicket).toBe(5);
    expect(seenMain[0]).not.toContain("hindsight_recall");
    expect(seenMain[0]).not.toContain("kulo_settings_read");

    await (await fx.hub.sendUserMessage("diagram")).wait(ctx);
    expect(seenMain[4]).not.toContain("kulo_ui_diagram");
    expect(seenMain[5]).toContain("kulo_ui_diagram");
    const rDoc = await fx.hub.harness.snapshot(AgentDoc, fx.hub.rootConversation.id, ctx);
    const addedTools = rDoc?.modelTools && !Array.isArray(rDoc.modelTools) ? rDoc.modelTools.add : [];
    expect(addedTools).toContain("kulo_ui_diagram");

    const sCtx: SettingsAssistantContext = {
      module: "connections", active: true, hasUnsavedChanges: false, appearance: "light", clientId: "win-1",
    };
    fx.hub.settingsAssistant.updateContext(sCtx);
    await fx.hub.settingsAssistant.send("genui", sCtx, "s-skill");
    await waitFor(async () => {
      const snap = await fx.hub.settingsAssistant.getSnapshot();
      return !snap.live.busy && snap.messages.some((m) => m.role === "assistant" && m.text.includes("read-genui"));
    });
    expect(seenSet[0]).not.toContain("kulo_device_invite");

    const pDir = path.join(fx.dir, "proj");
    fs.mkdirSync(pDir, { recursive: true });
    const proj = await fx.hub.projects.create({ commandId: "p-sync", name: "Sync", deviceId: "local", workspaceDir: pDir });
    const disp = await fx.hub.dispatchTicket({
      commandId: "w-sync", title: "S", goal: "w", scope: "r", role: "coder", projectId: proj.id,
    });
    const ug = await fx.hub.dispatchTicket({
      commandId: "w-ug", title: "U", goal: "w", scope: "r", role: "coder", executeAt: "2099-01-01T00:00:00Z",
    });
    await waitFor(async () => {
      const s = await fx.hub.harness.snapshot(KuloStateDoc, ctx);
      return s?.tickets[disp.id]?.status === "waiting" && s?.tickets[ug.id]?.status === "waiting";
    });
    expect(seenWork[0]).not.toContain("hindsight_recall");

    const mv = fx.hub.getSettingsView().blocks.memory;
    await fx.hub.updateSettingsBlock("memory", mv.revision, { ...mv.value, enabled: true });
    const st = (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!;
    const allNames = async (cid: ConversationId) => {
      const a = await (await fx.hub.harness.conversation(cid, ctx))!.agent(ctx);
      return [...a.tools, ...a.deferred].map((t) => t.name);
    };
    expect(await allNames(st.tickets[disp.id]!.workerConversationId as ConversationId)).toContain("hindsight_recall");
    expect(await allNames(st.tickets[ug.id]!.workerConversationId as ConversationId)).not.toContain("hindsight_recall");
    const sDoc = await fx.hub.harness.snapshot(SettingsAssistantDoc, ctx);
    expect(await allNames(sDoc!.conversationId as ConversationId)).toContain("hindsight_recall");

    await fx.hub.steerTicket({ commandId: "w-res", ticketId: disp.id, text: "go" });
    await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[disp.id]?.status === "ready");

    await fx.hub.configureAssistantLark({ enabled: true }, ctx);
    await fx.hub.configureAssistantNotifications({ enabled: true }, ctx);
    await fx.hub.configureAssistantNotifications({ enabled: false }, ctx);
    const ra = await fx.hub.rootConversation.agent(ctx);
    expect([...ra.callable, ...ra.deferred].map((t) => t.name)).toContain("kulo_assistant_watch");
  });
});

describe("Tool Search Bilingual Recall, Event Injection & Compaction Pruning", () => {
  it("achieves >=90% Top-3 bilingual recall across Orchestrator and Android pools", async () => {
    const disc = buildPhilosophyPrompt("Kulo").split("\n").find((l) => l.includes("Tool Discovery"));
    expect(disc).toBeTruthy();
    expect(disc!.length).toBeLessThanOrEqual(400);
    expect(disc).toContain("tool_search");
    expect(disc).toContain("<= 3");

    let phase = 0;
    const seen: string[][] = [];
    const prov = fauxProvider({ provider: "rec-t", models: [{ id: "m1" }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(prov));
    prov.setResponses(
      Array.from({ length: 30 }, () => (req: TranscriptContext) => {
        const offered = [...collectContextTools(req)];
        if (offered.includes("kulo_wait")) return toolTurn("kulo_wait", { reason: "user", detail: "inspect" });
        seen.push(offered);
        phase += 1;
        if (phase === 1) return toolTurn("tool_search", { query: "深色模式 外观", limit: 2 });
        return fauxAssistantMessage([fauxText(`P${phase} ${"padding content. ".repeat(80)}`)]);
      }),
    );

    const fx = await createHubFixture({
      models,
      provider: "rec-t",
      modelId: "m1",
      enableLocalEnv: true,
      config: {
        customization: { repoRoot: useTempDir("kulo-rc-") } as never,
        memory: {
          enabled: true,
          endpoint: "http://127.0.0.1:19999",
          accessMode: "kulo",
          routerApiKey: "r".repeat(36),
          workerApiKey: "w".repeat(36),
        },
        model: {
          compaction: { enabled: true, reserveTokens: 256, keepRecentTokens: 120, backgroundTokens: 50_000 },
        },
      },
    });

    vi.spyOn(fx.hub.voice, "snapshot").mockResolvedValue({
      asr: { enabled: false, status: "not_installed" },
      tts: { enabled: true, provider: "openai", model: "tts-1", voice: "alloy", hasCredential: true },
    } as never);
    fx.hub.bindDeviceController({
      view: () => ({ role: "hub", enabled: true, canSwitchRole: false, devices: [], sshScans: [] }) as never,
      canSwitchRole: () => false, setEnabled: async () => ({}) as never, removeDevice: async () => {},
      inspectSshCredential: () => ({ eligible: false, reason: "u" }), addSsh: async () => ({}) as never,
    });
    const pv = fx.hub.getSettingsView().blocks.presentation;
    await fx.hub.updateSettingsBlock("presentation", pv.revision, pv.value);
    const rootA = await fx.hub.rootConversation.agent(ctx);
    const synthT = rootA.extensions.flatMap((e) => e.tools ?? []).find((t) => t.name === "kulo_synthesize_speech")!;
    const hasSynth = rootA.deferred.some((t) => t.name === "kulo_synthesize_speech");
    const orchPool = [...rootA.deferred, ...(hasSynth ? [] : [synthT])];

    const searchTool = createToolSearchTool();
    const score = async (label: string, pool: typeof orchPool, bench: ReadonlyArray<[string, readonly string[]]>) => {
      let hits = 0;
      const misses: string[] = [];
      for (const [query, exp] of bench) {
        const api = { agent: async () => ({ deferred: pool }) as never } as unknown as ToolExecutionApi;
        const res = await searchTool.execute({ query, limit: 3 }, api, ctx);
        const top3 = (res.details as { loaded: string[] }).loaded;
        if (exp.some((n) => top3.includes(n))) hits += 1;
        else misses.push(`[${label}] "${query}" -> [${top3.join(",")}] vs [${exp.join("|")}]`);
      }
      expect(hits / bench.length, misses.join("\n")).toBeGreaterThanOrEqual(0.9);
    };
    await score("orch", orchPool, ORCHESTRATOR_BENCHMARK);

    fx.hub.setAndroidHubIdentity("recall-and");
    const aStatus: AndroidEnvStatus = {
      version: 1,
      catalogVersion: 3,
      enabled: true,
      paused: false,
      revision: 1,
      grants: [
        "device", "observe", "control", "apps", "screenshot", "notifications", "calendar", "contacts", "usage", "files", "fileExport",
        "browser", "browserControl", "compute", "audioMicrophone", "audioTranscription", "sensors", "location", "infrared",
        "bluetoothRead", "bluetoothControl", "wifiRead", "wifiWrite", "cellularRead", "networkProbe", "deviceDataRead",
      ],
      capabilities: ANDROID_TOOL_CATALOG.map((t) => ({ action: t.action, available: true })),
    };
    const phone = makeEnvDescriptor({
      id: "phone-recall", name: "Pixel", kind: "reverse-ws", platform: "android", rootDir: "", executionKind: "native-device",
      capabilities: ["android-device", "android-native-v1"], android: aStatus,
    });
    const oList = fx.hub.envManager.listEnvs.bind(fx.hub.envManager);
    const oGet = fx.hub.envManager.getEnvDescriptor.bind(fx.hub.envManager);
    vi.spyOn(fx.hub.envManager, "listEnvs").mockImplementation(() => [...oList(), phone]);
    vi.spyOn(fx.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "phone-recall" ? phone : oGet(id)));

    const tk = await fx.hub.dispatchTicket({
      commandId: "and-pool", title: "A", goal: "g", scope: "s", role: "coder", envId: "phone-recall", executionDomain: "android",
    });
    await waitFor(async () => (await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[tk.id]?.status === "waiting");
    const aCid = (await fx.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[tk.id]!.workerConversationId as ConversationId;
    const andAgent = await (await fx.hub.harness.conversation(aCid, ctx))!.agent(ctx);
    await score("and", andAgent.deferred, ANDROID_BENCHMARK);

    await (await fx.hub.sendUserMessage("dark mode")).wait(ctx);
    expect(seen[0]).toContain("tool_search");
    expect(seen[0]).not.toContain("kulo_settings_appearance");
    expect(seen[0]).toContain("kulo_inspect_asset");

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
      "base64",
    );
    const up = fx.hub.uploads.saveUpload({ name: "s.png", bytes: png, ownerId: "local" });
    await (await fx.hub.sendUserMessage("img", { attachments: [up] })).wait(ctx);
    const addedOf = async () => {
      const d = await fx.hub.harness.snapshot(AgentDoc, fx.hub.rootConversation.id, ctx);
      return d?.modelTools && !Array.isArray(d.modelTools) ? (d.modelTools.add ?? []) : [];
    };
    const adds = await addedOf();
    expect(adds.indexOf("kulo_inspect_asset")).toBeGreaterThan(adds.indexOf("kulo_settings_appearance"));
    expect(adds).toContain("kulo_publish_asset");
    expect(new Set(adds).size).toBe(adds.length);

    for (let i = 0; i < 4; i++) {
      await (await fx.hub.sendUserMessage(`msg ${i}: ${"compaction filler text. ".repeat(60)}`)).wait(ctx);
    }
    const done = await fx.hub.harness.waitForTask(await fx.hub.rootConversation.compact(undefined, ctx), ctx);
    const out = done.state.outcome;
    if (out.status === "completed" && "submissionId" in out.result && out.result.submissionId !== undefined) {
      await (await fx.hub.harness.submission(out.result.submissionId, ctx))?.wait(ctx);
    }
    await waitFor(async () => !(await addedOf()).includes("kulo_settings_appearance"));
  });
});

describe("Tool Step Summary, Prompt Budgets, Prefix Stability & OpenAI Responses Schema", () => {
  it("classifies tool actions, normalizes ACP titles, redacts errors, and projects 1:1 items", () => {
    for (const a of ["list_chats", "read_chat", "search_messages"] as const) {
      expect(cls("kulo_lark_bridge", { action: a, profile: "ent" })).toEqual({
        category: "read", labelKey: `lark_${a}`, targetLabel: "ent", status: "running",
      });
    }
    expect(cls("kulo_lark_bridge", { action: "propose_reply", chat_id: "oc_1", text: "sec" })).toEqual({
      category: "confirm", labelKey: "lark_propose_reply", status: "running",
    });
    for (const a of ["configure", "sync_now", "status", "send_message", "unknown_op"]) {
      expect(cls("kulo_lark_bridge", { action: a }).category).toBe("write");
    }
    for (const a of ["snapshot", "screenshot", "get-url", "get_text", "read", "status"]) {
      expect(cls("kulo_browser", { action: a })).toMatchObject({ category: "read", labelKey: "browser_observe" });
    }
    for (const a of ["click", "fill", "type", "navigate", "open", "close"]) {
      expect(cls("kulo_browser", { action: a, url: "https://docs.example.com/login?token=s" })).toMatchObject({
        category: "write", labelKey: "browser_interact", targetLabel: "docs.example.com",
      });
    }
    expect(cls("kulo_browser", { action: "batch", steps: [{ action: "get-url" }, { action: "snapshot" }] }).category).toBe("read");
    expect(cls("kulo_browser", { action: "batch", steps: [{ action: "fill" }, { action: "click" }] }).category).toBe("write");

    const baseCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["bash", { command: "ls" }, { category: "write" }], ["write", { path: "/r/a.ts" }, { category: "write", targetLabel: "a.ts" }],
      ["edit", { file_path: "/r/b.ts" }, { category: "write", targetLabel: "b.ts" }],
      ["kulo_host_action", { action: "inspect" }, { category: "other" }], ["mcp_custom_unknown", {}, { category: "other" }],
    ];
    for (const [n, a, exp] of baseCases) {
      expect(cls(n, a)).toMatchObject(exp);
    }

    const readCases: Array<[string, Record<string, unknown>]> = [
      ["read", { path: "/a/README.md" }],
      ["web_search", { query: "q" }],
      ["web_fetch", { url: "https://u:p@docs.github.com/a?k=1" }],
      ["kulo_history_search", { query: "d" }],
      ["kulo_history_read", { entry_id: 1 }],
      ["kulo_memory_recall", { query: "priv" }],
      ["hindsight_recall", { query: "priv" }],
    ];
    for (const [n, a] of readCases) {
      expect(cls(n, a).category, n).toBe("read");
    }
    expect(cls("kulo_memory_recall", { query: "sec" }).targetLabel).toBeUndefined();
    expect(extractSafeHostname("javascript:alert(1)")).toBeUndefined();
    expect(extractSafeHostname("https://alice:hunter2@api.example.org:8443/v1?token=sk-123")).toBe("api.example.org");

    expect(liveMeta("kulo_lark_bridge")).toEqual({ category: "other", labelKey: "kulo_lark_bridge", status: "running" });
    expect(liveMeta("bash").category).toBe("write");
    expect(liveMeta("web_fetch").category).toBe("read");
    const live = extractLiveState({
      conversation: { id: 1 },
      entries: [],
      docs: {
        "pi.live": {
          run: { id: 1 },
          tools: [
            { callId: "l1", name: "kulo_lark_bridge", status: "running" }, { callId: "l2", name: "kulo_browser", status: "pending" },
          ],
        },
        "pi.inbox": { items: [] },
      },
    } as unknown as ConversationView);
    expect(live.activeTools?.map((t) => t.actionMeta.category)).toEqual(["other", "other"]);

    const sen = "synthetic-p23-vault-secret-9876543210";
    const redact = (t: string) => redactSensitiveText(t, [sen]);
    const sm = cls("web_search", { query: `${"q".repeat(50)} ${sen} tail` }, { redactText: redact });
    expect(sm.targetLabel!.length).toBeLessThanOrEqual(60);
    expect(sm.targetLabel).not.toContain("synthetic-p23");
    const connEx = { redactText: redact, resolveConnectionLabel: () => "GitHub" };
    const connGet = cls("kulo_connection_use", { connection_id: "gh", operation: "http", method: "GET", path: "/r" }, connEx);
    expect(connGet).toMatchObject({ category: "read", targetLabel: "GitHub" });
    const connPost = cls("kulo_connection_use", { connection_id: "gh", operation: "http", method: "POST", path: "/i", body: sen }, connEx);
    expect(connPost.category).toBe("write");
    const failed = finMeta(cls("bash", { command: "deploy" }, { redactText: redact }), {
      name: "bash", isError: true, content: [{ type: "text", text: `Error: ${"a".repeat(80)}${sen}\nline2` }], redactText: redact,
    });
    expect(failed.status).toBe("error");
    expect(failed.errorBrief!.length).toBeLessThanOrEqual(96);
    expect(failed.errorBrief).not.toMatch(/synthetic-p23|line2/);
    const memFail = finMeta(cls("kulo_memory_recall", { query: "s" }), {
      name: "kulo_memory_recall", isError: true, content: [{ type: "text", text: "SECRET" }],
    });
    expect(memFail.errorBrief).toBeUndefined();

    const mkE = (id: number, kind: string, model: unknown) =>
      ({ id, kind, conversationId: 1, model: [model] }) as unknown as EntryRecord;
    const mkAsst = (id: number, calls: unknown[]) => mkE(id, "pi.assistant", { role: "assistant", timestamp: id, content: calls });
    const mkTr = (id: number, toolCallId: string, toolName: string, text: string) =>
      mkE(id, "pi.tool-result", { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: id });
    const ord = extractDisplayMessages([
      mkAsst(10, [
        { type: "toolCall", id: "c1", name: "web_search", arguments: { query: "Kulo" } },
        { type: "toolCall", id: "c2", name: "kulo_lark_bridge", arguments: { action: "read_chat", profile: "work" } },
      ]),
      mkAsst(11, [{ type: "toolCall", id: "c3", name: "kulo_lark_bridge", arguments: { action: "propose_reply" } }]),
      mkAsst(12, [{ type: "toolCall", id: "c4", name: "bash", arguments: { command: "pnpm test" } }]),
      mkTr(13, "c2", "kulo_lark_bridge", "RAW LARK"),
      mkTr(14, "c3", "kulo_lark_bridge", JSON.stringify({ proposed: true })),
      mkTr(15, "c1", "web_search", "RAW SEARCH"),
    ]);
    expect(ord.map((i) => i.id)).toEqual([10, 11, 12]);
    expect(ord[0]?.toolCalls?.map((t) => t.actionMeta?.status)).toEqual(["ok", "ok"]);
    expect(ord[1]?.toolCalls?.[0]?.actionMeta?.status).toBe("awaiting_confirm");
    expect(ord[2]?.toolCalls?.[0]?.actionMeta?.status).toBe("running");
    expect(JSON.stringify(ord)).not.toMatch(/RAW LARK|RAW SEARCH/);

    const normCases = [
      ["Run mcp_kulo-brain_kulo_memory", "kulo_memory"], ["run mcp_kulo-brain_kulo_dispatch", "kulo_dispatch"],
      ["search_web: Tokyo", "web_search"],
    ] as const;
    for (const [raw, exp] of normCases) {
      expect(normalizeToolActionName(raw)).toBe(exp);
    }
    expect(liveMeta("Run mcp_kulo-brain_kulo_memory")).toEqual({ category: "other", labelKey: "memory_access", status: "running" });
    expect(cls("mcp_kulo-brain_kulo_memory", { action: "recall" }).labelKey).toBe("memory_recall");
    expect(cls("mcp_kulo-brain_kulo_memory", { action: "retain" }).labelKey).toBe("memory_retain");
    expect(cls("mcp_kulo-brain_kulo_tasks", { action: "status" }).labelKey).toBe("kulo_status");
    expect(cls("mcp_kulo-brain_kulo_tasks", { action: "stop" }).labelKey).toBe("kulo_stop");
    expect(liveMeta("mcp_kulo-brain_kulo_memory_extra").labelKey).toBe("generic_action");
    expect(liveMeta("search_web_extra").labelKey).toBe("generic_action");
    const brainFail = finMeta(liveMeta("Run mcp_kulo-brain_kulo_memory"), {
      name: "Run mcp_kulo-brain_kulo_memory", isError: true, content: [{ type: "text", text: "PRIV" }],
    });
    expect(brainFail.errorBrief).toBeUndefined();
  });

  it("enforces prompt budgets, prefix stability, asset pagination <=44 KiB, and OpenAI schema", async () => {
    const trusted = buildPhilosophyPrompt("Kulo", "zh-CN", "trusted");
    const sandboxed = buildPhilosophyPrompt("Kulo", "zh-CN", "sandboxed");
    const settingsP = buildSettingsPhilosophyPrompt("Kulo", "zh-CN");
    expect(trusted.length).toBeLessThan(2_400);
    expect(sandboxed.length).toBeLessThan(2_400);
    expect(settingsP.length).toBeLessThan(1_800);
    expect(trusted).toContain("[KULO_MESSAGE_SOURCE]");
    expect(settingsP).not.toMatch(/kulo_ui_diagram|kulo_dispatch|`bash`/);
    const craftRo = buildComputerWorkerCraftSection({ isReadOnly: true, hasScratchDir: false });
    const craftRw = buildComputerWorkerCraftSection({ isReadOnly: false, hasScratchDir: true });
    expect(craftRo).not.toContain("scratch directory");
    expect(craftRw).toContain("scratch directory");
    for (const t of [trusted, sandboxed, settingsP, craftRo, craftRw]) {
      expect(inspectSensitiveText(t).secrets).toHaveLength(0);
    }

    let online = true;
    let paused = false;
    const sections = createOrchestratorSections({
      getIdentityDir: () => "/nonexistent",
      getRoles: () => ({
        codex_peer: {
          id: "codex_peer", label: "Codex", whenToUse: "Code", prompt: "Code", enabled: true,
          external: { kind: "codex", envId: "local" },
        } as RolePreset,
      }),
      getExternalClients: () => ({
        "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, models: [], updatedAt: 1 },
      }),
      getEnvs: () => [
        makeEnvDescriptor({ id: "local", name: "MacBook", online, capabilities: ["worker-isolation"] }),
        makeEnvDescriptor({
          id: "android-1", name: "Pixel", kind: "reverse-ws", executionKind: "native-device", platform: "android", rootDir: "", online,
          capabilities: [],
          android: { version: 1, catalogVersion: 3, enabled: true, paused, revision: 1, grants: [], capabilities: [] },
        }),
      ],
      getMemoryConfig: () => resolveHubConfig({}).memory,
    });
    const envS = sections.find((s) => s.key === "kulo_envs")!;
    const roleS = sections.find((s) => s.key === "kulo_roles")!;
    const rIn = {
      conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined },
    } as unknown as Parameters<typeof envS.render>[0];
    const e1 = await envS.render(rIn, ctx);
    const r1 = await roleS.render(rIn, ctx);
    online = false;
    paused = true;
    expect(await envS.render(rIn, ctx)).toBe(e1);
    expect(await roleS.render(rIn, ctx)).toBe(r1);
    expect(e1).not.toMatch(/\| Status \||android \(paused\)/);

    const rwSt = {
      tickets: {
        t1: {
          id: "t1", commandId: "c1", title: "R", goal: "R", scope: "p", status: "queued", role: "coder", envId: "local",
          workspaceDir: "/r", workerConversationId: 100, runEpoch: 1, createdAt: 10, updatedAt: 10,
        } as TicketRecord,
      },
      topics: { root: { id: "root", conversationId: 1, title: "Kulo", master: true, createdAt: 1, updatedAt: 1 } },
      conversationToTopic: { "1": "root" },
      conversationToTicket: { "100": "t1" },
      conversationToSubagent: {},
      slots: { max: 2, holders: [] },
      processedCommands: {},
    };
    const rw = () => buildRecentWorkSnapshot({ state: rwSt, projects: undefined, conversationId: 1, enabled: true });
    const qS = rw();
    rwSt.tickets.t1.status = "running";
    const rS = rw();
    expect(rS.revision).toBe(qS.revision);
    rwSt.tickets.t1.status = "waiting";
    rwSt.tickets.t1.waiting = { reason: "user", since: 20, detail: "w" };
    const wS = rw();
    expect(wS.revision).not.toBe(rS.revision);
    expect(wS.content).toContain("waiting");

    const uploads = new KuloUploadStore(path.join(useTempDir("kulo-v6-"), "uploads"));
    const emoji = '测试"换行\n\x1b[31m🚀'.repeat(2_200);
    const saved = uploads.saveUpload({
      name: "cjk.txt", mimeType: "text/plain", bytes: Buffer.from(emoji, "utf8"), ownerId: "agent:1",
    });
    let off = 0;
    let recon = "";
    let pages = 0;
    while (pages < 30) {
      const res = inspectAssetContent({ assetId: saved.id, offset: off, limit: 24_000 }, uploads);
      const raw = (res.output![0] as { text: string }).text;
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(MAX_ASSET_BYTES);
      expect(raw.indexOf('"nextOffset":')).toBeLessThan(raw.indexOf('"text":'));
      const p = JSON.parse(raw) as { nextOffset: number | null; text: string };
      expect(Buffer.from(p.text, "utf8").toString("utf8")).toBe(p.text);
      recon += p.text;
      pages += 1;
      if (p.nextOffset === null) break;
      off = p.nextOffset;
    }
    expect(pages).toBeGreaterThan(1);
    expect(recon).toBe(emoji);

    const dispatchTicket = vi.fn(async () => ({ id: "T-0001" }));
    const orchCtrl = { dispatchTicket } as unknown as OrchestratorController;
    const dTool = createOrchestratorToolsExtension(orchCtrl, [], () => ({ enabled: false }) as never).tools!.find(
      (t) => t.name === "kulo_dispatch",
    )!;
    const checkSchema = async (baseUrl: string, regMode: "standalone" | "configured-provider") => {
      let model = createOpenAIModelEntry("gpt-6.1-sol", baseUrl, "openai-responses", "api-openai");
      let ms = createModels();
      if (regMode === "configured-provider") {
        const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-oai-") });
        const cfg: KuloModelConfig = {
          baseUrl,
          apiMode: "openai-responses",
          defaultProvider: "api-openai",
          defaultModel: "gpt-6.1-sol",
          thinkingLevel: "off",
          contextWindow: 256_000,
          gatewayDisabled: true,
          compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 24_000, backgroundTokens: 32_768 },
          customProviders: [
            {
              id: "api-openai", name: "OAI", api: "openai-responses", baseUrl,
              models: [{ id: "gpt-6.1-sol", contextWindow: 64_000, maxTokens: 2048, reasoning: false, vision: false }],
            },
          ],
        };
        mgr.syncProviders(cfg, {});
        await mgr.setApiKey("api-openai", "syn-key");
        ms = mgr.models;
        model = ms.getModel("api-openai", "gpt-6.1-sol")! as typeof model;
      } else {
        ms.setProvider(
          createProvider({
            id: model.provider, models: [model], api: openAIResponsesApi(),
            auth: { apiKey: { resolve: async () => ({ auth: { apiKey: "syn-key" } }) } },
          }),
        );
      }
      const reqs: Record<string, unknown>[] = [];
      const mockFetch = vi.fn<typeof globalThis.fetch>(async (_u, init) => {
        reqs.push(JSON.parse(String(init?.body)));
        const evs = [
          { type: "response.created", response: { id: "r1" } },
          {
            type: "response.completed",
            response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } },
          },
        ];
        const body = evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      });
      await ms.completeSimple(model, { tools: [dTool], messages: [{ role: "user", content: "go", timestamp: 1 }] }, { fetch: mockFetch });
      const tools = reqs[0]!.tools as Array<{ name: string; strict?: boolean; parameters: { required: string[]; properties: Record<string, unknown> } }>;
      return { model, tool: tools.find((t) => t.name === "kulo_dispatch")! };
    };

    for (const mode of ["standalone", "configured-provider"] as const) {
      for (const u of ["https://api.openai.com/v1", "https://api.openai.com:443/v1/"]) {
        const { model, tool } = await checkSchema(u, mode);
        expect(model.compat).toMatchObject({ supportsStrictMode: true });
        expect(tool.strict).toBe(false);
        expect(tool.parameters.required).toEqual(["command_id", "title", "goal", "scope"]);
        expect(compile(tool.parameters).check({ command_id: "once", title: "t", goal: "g", scope: "s" })).toBe(true);
      }
      const nonOpenAi = [
        "https://gateway.example/v1",
        "https://api.openai.com.gateway.example/v1",
        "https://api.openai.com:8443/v1",
        "http://api.openai.com/v1",
      ];
      for (const u of nonOpenAi) {
        const { model, tool } = await checkSchema(u, mode);
        expect(model.compat).not.toHaveProperty("supportsStrictMode");
        expect(tool).not.toHaveProperty("strict");
      }
    }
    const callArgs = { command_id: "once", title: "t", goal: "g", scope: "s", role: "antigravity", task_kind: "coding", env_id: "local" };
    await dTool.execute(callArgs as never, { callId: "c1", conversationId: 1, taskId: 1 } as unknown as ToolExecutionApi, ctx);
    expect(dispatchTicket).toHaveBeenCalledTimes(1);
    expect(dispatchTicket.mock.calls[0]![0]).toMatchObject({
      executeAt: undefined, repeatEverySeconds: undefined, thinkingLevel: undefined,
    });
  });
});
