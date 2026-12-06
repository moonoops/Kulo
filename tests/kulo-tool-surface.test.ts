import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, createProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  AgentDoc, ROOT_CONVERSATION_ID, defineExtension, defineTool,
  type ConversationId, type ConversationView, type EntryRecord, type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { compile, obj } from "@earendil-works/pi-schema";
import {
  ANDROID_TOOL_CATALOG, inspectSensitiveText, redactSensitiveText,
  type AndroidEnvStatus, type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { extractDisplayMessages, extractLiveState } from "../packages/hub/src/hub.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/task-boards.js";
import { buildLiveToolActionMeta as liveMeta, classifyToolAction, extractSafeHostname, finalizeToolActionMeta as finMeta } from "../packages/hub/src/tool-surface.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { ASSET_INSPECTION_MAX_SERIALIZED_BYTES as MAX_ASSET_BYTES, inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { buildPhilosophyPrompt, buildSettingsPhilosophyPrompt, createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { buildComputerWorkerCraftSection } from "../packages/hub/src/prompts/worker.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { normalizeToolActionName } from "../packages/hub/src/tool-surface.js";
import {
  ANDROID_HIGH_RISK_PERMISSIONS, TOOL_SURFACE_BY_NAME, TOOL_SURFACE_ENTRIES, assertUniqueExtensionTools,
  resolveSettingsPreloadedTools, resolveSurfaceTools, type ToolSurfaceRuntimeState,
} from "../packages/hub/src/tool-surface.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../packages/hub/src/tools-router.js";
import { createWebFetchTool } from "../packages/hub/src/tools-worker.js";
import { makeEnvDescriptor, makeHindsightConfig, makeRolePreset, makeTopicSummary } from "./helpers/domain-fixtures.js";
import {
  collectContextTools, createHubFixture, createProjectAndDispatch, reportTurn, sendAndWait,
  textTurn, toolResults, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { TINY_PNG, useTempDir, waitFor } from "./helpers/temp-env.js";

afterEach(() => vi.restoreAllMocks());

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const hasAll = (a: unknown, xs: unknown[]) => expect(a).toEqual(expect.arrayContaining(xs));
const hasNone = (a: unknown, xs: unknown[]) => expect(a).toEqual(expect.not.arrayContaining(xs));
const cls = (name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  classifyToolAction({ name, args, ...extra } as Parameters<typeof classifyToolAction>[0]);
const surf = (audience: ToolSurfaceRuntimeState["audience"], extra: Partial<ToolSurfaceRuntimeState> = {}): ToolSurfaceRuntimeState => ({
  audience, memoryEnabled: false, sharedMemoryEnabled: false, ttsEnabled: false,
  webSearchAvailable: true, customizationEnabled: false, deviceInviteAvailable: false, ...extra,
});
const makeAndroid = (id: string, grants: string[], paused = false, name = "Phone") => {
  const android: AndroidEnvStatus = {
    version: 1, catalogVersion: 3, enabled: true, paused, revision: 1, grants,
    capabilities: ANDROID_TOOL_CATALOG.map((i) => ({ action: i.action, available: true })),
  };
  return makeEnvDescriptor({
    id, name, kind: "reverse-ws", platform: "android", rootDir: "",
    executionKind: "native-device", capabilities: ["android-device", "android-native-v1"], android,
  });
};
const parseBench = (pfx: string, raw: string) =>
  raw.trim().split("\n").map((l) => {
    const [q, v] = l.split("=");
    return [q!, v!.split("|").map((n) => (n.startsWith("hindsight_") ? n : pfx + n))] as const;
  });

const ORCH_BENCH = parseBench("kulo_", `
把深色模式打开，切换夜间主题=settings_appearance
切换成浅色模式外观=settings_appearance
查看当前的并发和角色设置配置=settings_read
读取一下现在的模型和设备设置=settings_read
修改并发上限和子智能体数量设置=settings_update
把自动归档天数改一下=settings_update
帮我打开设置页面去添加 API 密钥=settings_navigate
跳转到长期记忆设置页配置=settings_navigate
检查本机是否安装了 Hindsight 长期记忆服务=memory_service_read
卸载删除本机 Hindsight 记忆服务=memory_service_prepare
查看后台处理模型和本机小模型硬件建议=assistant_read
切换后台处理模型到已接入的 kulo-provider 或部署本机小模型=assistant_configure
注册局域网自建推理服务的免密 OpenAI 兼容模型（Ollama / vLLM）=local_model_register
搜索以前聊过的历史聊天记录=history_search
查找之前对话里提到过的原文=history_search
读取历史消息 entry_id 的完整原文=history_read
查看所有项目列表和绑定的工作目录=projects
列出这个项目下面的所有对话话题=project_conversations
新建一个项目并绑定本地工程目录=project_create
修改项目名称和项目备注=project_update
删除归档这个旧项目=project_delete
恢复刚才误删的项目=project_restore
给当前对话改个名字，修改话题标题=conversation_rename
把这个对话话题移入指定项目=conversation_move
找回还原已删除的历史对话话题=conversation_restore
搜索同一个项目里其他话题的聊天历史=project_history
看看当前有哪些可用的生图和视频生成模型能力=media_capabilities
帮我画一张赛博朋克猫咪插画图片=generate_image
生成一张产品海报生图=generate_image
生成一段五秒钟的海浪动画视频=generate_video
查询刚才提交的生图视频媒体任务进度=media_job
把这段文字转成语音朗读配音发给我=synthesize_speech
查看已保存的 SSH 服务器和应用连接列表=connections
使用已保存的 SSH 连接执行远程命令=connection_use
给运行中的工单分配授权连接权限=connection_grant
读取身份协议和协作关系身份文档=identity_read
提交一份新的人设身份协议修改提案=identity_propose
记住我的沟通偏好，更新协作关系=relationship_update
把侧边栏猫咪头像表情切成开心状态=expression
生成设备配对码邀请另一台电脑接入互联=device_invite
查看后台工单的实时运行进度和子任务详情=inspect
关闭清理已经废弃的旧工单=close
刷新更新刚才那张交互卡片的内容=ui_update
画一个系统架构流程图或者柱状图 SVG 图表=ui_diagram
把工作区里的报告文件作为附件发送发布到聊天=publish_asset
打开浏览器访问动态渲染网页获取快照=browser
对长期记忆做深度反思归纳历史原因=hindsight_reflect
查看长期记忆里的心智模型列表和主题综述=hindsight_list_mental_models|hindsight_get_mental_model
新建创建一个长期心智模型综述=hindsight_create_mental_model
浏览长期记忆知识页目录树结构=hindsight_get_page_tree|hindsight_list_knowledge_pages
把那条过时错误的旧记忆标记失效作废掉=hindsight_invalidate_memory
`);

const AND_BENCH = parseBench("android_", `
翻页滚动自动采集收集手机长列表里的多页内容=collect
在后台虚拟屏幕创建管理虚拟屏运行手机应用不打扰主屏=virtual_screen
查询手机里某个安装软件应用的包名版本和详细信息=app_info
查看手机通知栏里的最新消息提醒=notifications_query
查询手机日历里的今天会议日程安排=calendar_query
在手机通讯录里查找联系人的电话号码=contacts_query
查看手机短信和通话记录以及剪贴板=device_data
获取手机当前的 GPS 定位经纬度位置=location
扫描附近的 WiFi 无线网络热点=wifi
蓝牙扫描并连接蓝牙耳机设备=bluetooth
在手机屏幕上执行双指缩放或多点手势滑动操作=gesture
按精确像素坐标点击手机屏幕上的指定坐标位置=tap_xy
遇到验证码或密码登录页面请求人工接管操作手机=handoff
向手机推送发送一条本地通知消息提醒=notify
调节手机媒体音量和屏幕亮度勿扰模式=settings_set|settings_get
浏览列出手机授权文件夹里的文件列表=file_list|file_grants
把手机里的照片文档导出提取出来=file_export
用手机浏览器打开指定网址网页=browser_open
开启手机麦克风开始录音=audio_start
把录音音频语音转文字听写出来=audio_transcribe
统计今天手机屏幕使用时间和应用前台时长=usage_query
查看手机电池耗电排行情况=battery_usage
测试手机网络 ping 和 DNS 延迟连通性=network_probe
打开手机手电筒快捷开关=device_shortcut
用手机红外遥控器控制空调电视=infrared
`);

describe("Declarative Tool Surface, WebFetch SSRF Guard & Live Sync", () => {
  it("enforces surface entries, audience/Android gates, and web_fetch SSRF guard", async () => {
    const names = TOOL_SURFACE_ENTRIES.map((e) => e.name);
    is(new Set(names).size, names.length);
    for (const a of ANDROID_TOOL_CATALOG) is(TOOL_SURFACE_BY_NAME.has(a.name), true);

    const mkTool = (name: string, desc = name) =>
      defineTool({ name, description: desc, parameters: obj({}), execute: async () => ({ output: [] }) });
    expect(() => assertUniqueExtensionTools([
      defineExtension({ name: "a", tools: [mkTool("dup", "a")] }),
      defineExtension({ name: "b", tools: [mkTool("dup", "b")] }),
    ])).toThrow(/Duplicate tool registration 'dup'/);

    const mockTools = TOOL_SURFACE_ENTRIES.map((e) => mkTool(e.name));
    const sNames = (aud: ToolSurfaceRuntimeState["audience"], extra?: Partial<ToolSurfaceRuntimeState>) =>
      resolveSurfaceTools(mockTools, surf(aud, extra)).map((t) => t.name);
    const winTools = TOOL_SURFACE_ENTRIES.filter((e) => e.scope === "window").map((e) => e.name);
    expect(winTools.length).toBeGreaterThan(15);

    const allOn = {
      memoryEnabled: true, sharedMemoryEnabled: true, ttsEnabled: true,
      customizationEnabled: true, deviceInviteAvailable: true, allowSubagents: true,
    };
    for (const aud of ["chat", "computer-worker", "computer-subagent", "android-worker", "android-subagent"] as const) {
      hasNone(sNames(aud, allOn), winTools);
    }
    const setTools = sNames("settings", { deviceInviteAvailable: true, settingsModule: "machines" });
    expect(setTools).not.toContain("kulo_device_invite");
    expect(setTools).toContain("kulo_devices_manage");
    for (const mod of ["models", "connections"] as const) {
      hasAll(resolveSettingsPreloadedTools(surf("settings", { settingsModule: mod })), [
        "kulo_assistant_read", "kulo_assistant_configure",
      ]);
    }
    expect(resolveSettingsPreloadedTools(surf("settings", { settingsModule: "workers" }))).not.toContain("kulo_assistant_read");

    hasNone(sNames("computer-worker", { readOnly: true, ttsEnabled: true }), [
      "kulo_media_export", "kulo_synthesize_speech", "kulo_ui_show", "kulo_inspect_asset",
    ]);
    const subT = sNames("computer-subagent", { readOnly: false, allowSubagents: true });
    hasNone(subT, ["kulo_report", "kulo_wait", "kulo_subagent"]);
    expect(subT).toContain("kulo_media_export");

    const baseGrants = ["device", "observe", "control", "apps"];
    const hr = Object.keys(ANDROID_HIGH_RISK_PERMISSIONS);
    hasNone(sNames("android-worker", { androidTargets: [makeAndroid("phone-1", baseGrants)] }), hr);
    hasAll(sNames("android-worker", {
      androidTargets: [makeAndroid("phone-1", [...baseGrants, "memoryRead", "memoryWrite", "nfcEmulation"])],
    }), hr);
    const tier = (n: string, ro: boolean) => TOOL_SURFACE_BY_NAME.get(n)!.tierFor(surf("android-worker", { readOnly: ro }));
    eq([tier("android_open", false), tier("android_open", true), tier("android_apps", true)], ["resident", "deferred", "resident"]);

    const fetchPage = vi.fn(async (url: string) => ({
      url, title: "Spec", content: "Public spec body", truncated: false, sources: [{ id: "s1", title: "Spec", url }],
    }));
    const wf = createWebFetchTool(() => ({ fetch: fetchPage }) as never);
    const mkApi = (status: string) => ({
      conversationId: 42,
      snapshot: async (doc: { kind: string }) => doc.kind === KuloStateDoc.kind
        ? { tickets: { "T-1": { id: "T-1", status, workerConversationId: 42, runEpoch: 1 } }, conversationToTicket: { "42": "T-1" }, conversationToTopic: {}, topics: {} }
        : doc.kind === SettingsAssistantDoc.kind ? { conversationId: null } : undefined,
    }) as unknown as ToolExecutionApi;
    is((await wf.execute({ url: "https://93.184.216.34/spec" }, mkApi("stopped"), ctx)).isError, true);
    expect(fetchPage).not.toHaveBeenCalled();
    const ok = await wf.execute({ url: "https://93.184.216.34/spec" }, mkApi("running"), ctx);
    is(ok.isError, undefined);
    expect(JSON.stringify(ok.output)).toContain("Public spec body");
    is((await wf.execute({ url: "http://127.0.0.1:8080/internal" }, mkApi("running"), ctx)).isError, true);
    expect(fetchPage).toHaveBeenCalledOnce();
  });

  it("synchronizes live settings across Chat, Settings Assistant, Workers, and Lark/notif guard", async () => {
    const [seenMain, seenSet, seenWork]: string[][][] = [[], [], []];
    let [phase, wRuns] = [0, 0];
    const fx = await createHubFixture({
      provider: "surf-t", modelId: "m1", withTitleRouter: true, enableLocalEnv: true,
      config: { memory: makeHindsightConfig("http://127.0.0.1:19999", { enabled: false, accessMode: "kulo" }) },
      respond: (req) => {
        const offered = [...collectContextTools(req)];
        if (offered.includes("kulo_report")) {
          seenWork.push(offered);
          return ++wRuns === 1 ? toolTurn("kulo_wait", { reason: "user", detail: "wait" }) : reportTurn("ok");
        }
        if (offered.includes("kulo_connection_prepare")) {
          seenSet.push(offered);
          return toolResults(req, "kulo_skill_read").length
            ? textTurn("read-genui")
            : toolTurn("kulo_skill_read", { id: "genui-cards" });
        }
        seenMain.push(offered);
        const seq = [
          toolTurn("tool_search", { query: "读取设置 修改设置", limit: 3 }),
          toolTurn("kulo_settings_read", { section: "workers" }),
          toolTurn("kulo_settings_update", { block: "executor", changes: '{"maxSubagentsPerTicket":5}', title: "cap" }),
          textTurn("updated"),
          toolTurn("kulo_skill_read", { id: "diagram-design" }),
        ];
        return seq[phase++] ?? textTurn("mounted");
      },
    });
    const { hub } = fx;

    await sendAndWait(hub, "cap 5");
    is(hub.getSettingsView().blocks.executor.value.maxSubagentsPerTicket, 5);
    hasNone(seenMain[0], ["hindsight_recall", "kulo_settings_read"]);

    await sendAndWait(hub, "diagram");
    expect(seenMain[4]).not.toContain("kulo_ui_diagram");
    expect(seenMain[5]).toContain("kulo_ui_diagram");
    const rDoc = await hub.harness.snapshot(AgentDoc, hub.rootConversation.id, ctx);
    expect(rDoc?.modelTools && !Array.isArray(rDoc.modelTools) ? rDoc.modelTools.add : []).toContain("kulo_ui_diagram");

    const sCtx: SettingsAssistantContext = {
      module: "connections", active: true, hasUnsavedChanges: false, appearance: "light", clientId: "win-1",
    };
    hub.settingsAssistant.updateContext(sCtx);
    await hub.settingsAssistant.send("genui", sCtx, "s-skill");
    await waitFor(async () => {
      const s = await hub.settingsAssistant.getSnapshot();
      return !s.live.busy && s.messages.some((m) => m.role === "assistant" && m.text.includes("read-genui"));
    });
    expect(seenSet[0]).not.toContain("kulo_device_invite");

    const { card: disp } = await createProjectAndDispatch(hub, path.join(fx.dir, "proj"), { tag: "sync" });
    const ug = await hub.dispatchTicket({
      commandId: "w-ug", title: "U", goal: "w", scope: "r", role: "coder", executeAt: "2099-01-01T00:00:00Z",
    });
    await Promise.all([waitForTicketStatus(hub, disp.id, "waiting"), waitForTicketStatus(hub, ug.id, "waiting")]);
    expect(seenWork[0]).not.toContain("hindsight_recall");

    const mv = hub.getSettingsView().blocks.memory;
    await hub.updateSettingsBlock("memory", mv.revision, { ...mv.value, enabled: true });
    const st = (await hub.harness.snapshot(KuloStateDoc, ctx))!;
    const allNames = async (cid: ConversationId) => {
      const a = await (await hub.harness.conversation(cid, ctx))!.agent(ctx);
      return [...a.tools, ...a.deferred].map((t) => t.name);
    };
    expect(await allNames(st.tickets[disp.id]!.workerConversationId as ConversationId)).toContain("hindsight_recall");
    expect(await allNames(st.tickets[ug.id]!.workerConversationId as ConversationId)).not.toContain("hindsight_recall");
    const sDoc = await hub.harness.snapshot(SettingsAssistantDoc, ctx);
    expect(await allNames(sDoc!.conversationId as ConversationId)).toContain("hindsight_recall");

    await hub.steerTicket({ commandId: "w-res", ticketId: disp.id, text: "go" });
    await waitForTicketStatus(hub, disp.id, "ready");
    await hub.configureAssistantLark({ enabled: true }, ctx);
    await hub.configureAssistantNotifications({ enabled: true }, ctx);
    await hub.configureAssistantNotifications({ enabled: false }, ctx);
    const ra = await hub.rootConversation.agent(ctx);
    expect([...ra.callable, ...ra.deferred].map((t) => t.name)).toContain("kulo_assistant_watch");
  });
});

describe("Tool Search Bilingual Recall, Event Injection & Compaction Pruning", () => {
  it("achieves >=90% Top-3 bilingual recall across Orchestrator and Android pools", async () => {
    const disc = buildPhilosophyPrompt("Kulo").split("\n").find((l) => l.includes("Tool Discovery"));
    expect(disc).toBeTruthy();
    expect(disc!.length).toBeLessThanOrEqual(400);
    expect(disc).toMatch(/tool_search[\s\S]*<= 3|<= 3[\s\S]*tool_search/);

    let phase = 0;
    const seen: string[][] = [];
    const { hub } = await createHubFixture({
      provider: "rec-t", modelId: "m1", withTitleRouter: true, enableLocalEnv: true,
      config: {
        customization: { repoRoot: useTempDir("kulo-rc-") } as never,
        memory: makeHindsightConfig("http://127.0.0.1:19999", { accessMode: "kulo" }),
        model: { compaction: { enabled: true, reserveTokens: 256, keepRecentTokens: 120, backgroundTokens: 50_000 } },
      },
      respond: (req: TranscriptContext) => {
        const offered = [...collectContextTools(req)];
        if (offered.includes("kulo_wait")) return toolTurn("kulo_wait", { reason: "user", detail: "inspect" });
        seen.push(offered);
        return ++phase === 1
          ? toolTurn("tool_search", { query: "深色模式 外观", limit: 2 })
          : textTurn(`P${phase} ${"padding content. ".repeat(80)}`);
      },
    });
    vi.spyOn(hub.voice, "snapshot").mockResolvedValue({
      asr: { enabled: false, status: "not_installed" },
      tts: { enabled: true, provider: "openai", model: "tts-1", voice: "alloy", hasCredential: true },
    } as never);
    hub.bindDeviceController({
      view: () => ({ role: "hub", enabled: true, canSwitchRole: false, devices: [], sshScans: [] }) as never,
      canSwitchRole: () => false, setEnabled: async () => ({}) as never, removeDevice: async () => {},
      inspectSshCredential: () => ({ eligible: false, reason: "u" }), addSsh: async () => ({}) as never,
    });
    const pv = hub.getSettingsView().blocks.presentation;
    await hub.updateSettingsBlock("presentation", pv.revision, pv.value);
    const rootA = await hub.rootConversation.agent(ctx);
    const synthT = rootA.extensions.flatMap((e) => e.tools ?? []).find((t) => t.name === "kulo_synthesize_speech")!;
    const orchPool = [...rootA.deferred, ...(rootA.deferred.some((t) => t.name === "kulo_synthesize_speech") ? [] : [synthT])];

    const searchTool = createToolSearchTool();
    const score = async (label: string, pool: typeof orchPool, bench: ReadonlyArray<readonly [string, readonly string[]]>) => {
      let hits = 0;
      const misses: string[] = [];
      const api = { agent: async () => ({ deferred: pool }) as never } as unknown as ToolExecutionApi;
      for (const [query, exp] of bench) {
        const top3 = ((await searchTool.execute({ query, limit: 3 }, api, ctx)).details as { loaded: string[] }).loaded;
        if (exp.some((n) => top3.includes(n))) hits += 1;
        else misses.push(`[${label}] "${query}" -> [${top3.join(",")}] vs [${exp.join("|")}]`);
      }
      expect(hits / bench.length, misses.join("\n")).toBeGreaterThanOrEqual(0.9);
    };
    await score("orch", orchPool, ORCH_BENCH);

    hub.setAndroidHubIdentity("recall-and");
    const grants = ("device observe control apps screenshot notifications calendar contacts usage files fileExport "
      + "browser browserControl compute audioMicrophone audioTranscription sensors location infrared "
      + "bluetoothRead bluetoothControl wifiRead wifiWrite cellularRead networkProbe deviceDataRead").split(" ");
    const phone = makeAndroid("phone-recall", grants, false, "Pixel");
    const oList = hub.envManager.listEnvs.bind(hub.envManager);
    const oGet = hub.envManager.getEnvDescriptor.bind(hub.envManager);
    vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [...oList(), phone]);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "phone-recall" ? phone : oGet(id)));

    const tk = await hub.dispatchTicket({
      commandId: "and-pool", title: "A", goal: "g", scope: "s", role: "coder", envId: "phone-recall", executionDomain: "android",
    });
    const aCid = (await waitForTicketStatus(hub, tk.id, "waiting")).workerConversationId as ConversationId;
    await score("and", (await (await hub.harness.conversation(aCid, ctx))!.agent(ctx)).deferred, AND_BENCH);

    await sendAndWait(hub, "dark mode");
    hasAll(seen[0], ["tool_search", "kulo_inspect_asset"]);
    expect(seen[0]).not.toContain("kulo_settings_appearance");

    const up = hub.uploads.saveUpload({ name: "s.png", bytes: TINY_PNG, ownerId: "local" });
    await sendAndWait(hub, "img", { attachments: [up] });
    const addedOf = async () => {
      const d = await hub.harness.snapshot(AgentDoc, hub.rootConversation.id, ctx);
      return d?.modelTools && !Array.isArray(d.modelTools) ? (d.modelTools.add ?? []) : [];
    };
    const adds = await addedOf();
    expect(adds.indexOf("kulo_inspect_asset")).toBeGreaterThan(adds.indexOf("kulo_settings_appearance"));
    expect(adds).toContain("kulo_publish_asset");
    is(new Set(adds).size, adds.length);

    for (let i = 0; i < 4; i++) await sendAndWait(hub, `msg ${i}: ${"compaction filler text. ".repeat(60)}`);
    const done = await hub.harness.waitForTask(await hub.rootConversation.compact(undefined, ctx), ctx);
    const out = done.state.outcome;
    if (out.status === "completed" && "submissionId" in out.result && out.result.submissionId !== undefined) {
      await (await hub.harness.submission(out.result.submissionId, ctx))?.wait(ctx);
    }
    await waitFor(async () => !(await addedOf()).includes("kulo_settings_appearance"));
  });
});

describe("Tool Step Summary, Prompt Budgets, Prefix Stability & OpenAI Responses Schema", () => {
  it("classifies tool actions, normalizes ACP titles, redacts errors, and projects 1:1 items", () => {
    for (const a of ["list_chats", "read_chat", "search_messages"]) {
      eq(cls("kulo_lark_bridge", { action: a, profile: "ent" }), {
        category: "read", labelKey: `lark_${a}`, targetLabel: "ent", status: "running",
      });
    }
    eq(cls("kulo_lark_bridge", { action: "propose_reply", chat_id: "oc_1", text: "sec" }), {
      category: "confirm", labelKey: "lark_propose_reply", status: "running",
    });
    for (const a of ["configure", "sync_now", "status", "send_message", "unknown_op"]) {
      is(cls("kulo_lark_bridge", { action: a }).category, "write");
    }
    for (const a of ["snapshot", "screenshot", "get-url", "get_text", "read", "status"]) {
      mo(cls("kulo_browser", { action: a }), { category: "read", labelKey: "browser_observe" });
    }
    for (const a of ["click", "fill", "type", "navigate", "open", "close"]) {
      mo(cls("kulo_browser", { action: a, url: "https://docs.example.com/login?token=s" }), {
        category: "write", labelKey: "browser_interact", targetLabel: "docs.example.com",
      });
    }

    const clsCases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["kulo_browser", { action: "batch", steps: [{ action: "get-url" }, { action: "snapshot" }] }, { category: "read" }],
      ["kulo_browser", { action: "batch", steps: [{ action: "fill" }, { action: "click" }] }, { category: "write" }],
      ["bash", { command: "ls" }, { category: "write" }],
      ["write", { path: "/r/a.ts" }, { category: "write", targetLabel: "a.ts" }],
      ["edit", { file_path: "/r/b.ts" }, { category: "write", targetLabel: "b.ts" }],
      ["kulo_host_action", { action: "inspect" }, { category: "other" }],
      ["mcp_custom_unknown", {}, { category: "other" }],
      ["read", { path: "/a/README.md" }, { category: "read" }],
      ["web_search", { query: "q" }, { category: "read" }],
      ["web_fetch", { url: "https://u:p@docs.github.com/a?k=1" }, { category: "read" }],
      ["kulo_history_search", { query: "d" }, { category: "read" }],
      ["kulo_history_read", { entry_id: 1 }, { category: "read" }],
      ["kulo_memory_recall", { query: "priv" }, { category: "read" }],
      ["hindsight_recall", { query: "priv" }, { category: "read" }],
      ["mcp_kulo-brain_kulo_memory", { action: "recall" }, { labelKey: "memory_recall" }],
      ["mcp_kulo-brain_kulo_memory", { action: "retain" }, { labelKey: "memory_retain" }],
      ["mcp_kulo-brain_kulo_tasks", { action: "status" }, { labelKey: "kulo_status" }],
      ["mcp_kulo-brain_kulo_tasks", { action: "stop" }, { labelKey: "kulo_stop" }],
    ];
    for (const [n, a, exp] of clsCases) expect(cls(n, a), n).toMatchObject(exp);
    is(cls("kulo_memory_recall", { query: "sec" }).targetLabel, undefined);
    is(extractSafeHostname("javascript:alert(1)"), undefined);
    is(extractSafeHostname("https://alice:hunter2@api.example.org:8443/v1?token=sk-123"), "api.example.org");

    for (const [n, exp] of [
      ["kulo_lark_bridge", { category: "other", labelKey: "kulo_lark_bridge", status: "running" }],
      ["Run mcp_kulo-brain_kulo_memory", { category: "other", labelKey: "memory_access", status: "running" }],
      ["bash", { category: "write" }], ["web_fetch", { category: "read" }],
      ["mcp_kulo-brain_kulo_memory_extra", { labelKey: "generic_action" }],
      ["search_web_extra", { labelKey: "generic_action" }],
    ] as const) mo(liveMeta(n), exp);

    const live = extractLiveState({
      conversation: { id: 1 }, entries: [],
      docs: {
        "pi.live": {
          run: { id: 1 },
          tools: [
            { callId: "l1", name: "kulo_lark_bridge", status: "running" },
            { callId: "l2", name: "kulo_browser", status: "pending" },
          ],
        },
        "pi.inbox": { items: [] },
      },
    } as unknown as ConversationView);
    eq(live.activeTools?.map((t) => t.actionMeta.category), ["other", "other"]);

    const sen = "synthetic-p23-vault-secret-9876543210";
    const redact = (t: string) => redactSensitiveText(t, [sen]);
    const sm = cls("web_search", { query: `${"q".repeat(50)} ${sen} tail` }, { redactText: redact });
    expect(sm.targetLabel!.length).toBeLessThanOrEqual(60);
    expect(sm.targetLabel).not.toContain("synthetic-p23");
    const connEx = { redactText: redact, resolveConnectionLabel: () => "GitHub" };
    mo(cls("kulo_connection_use", { connection_id: "gh", operation: "http", method: "GET", path: "/r" }, connEx), {
      category: "read", targetLabel: "GitHub",
    });
    is(cls("kulo_connection_use", { connection_id: "gh", operation: "http", method: "POST", path: "/i", body: sen }, connEx).category, "write");
    const failed = finMeta(cls("bash", { command: "deploy" }, { redactText: redact }), {
      name: "bash", isError: true, content: [{ type: "text", text: `Error: ${"a".repeat(80)}${sen}\nline2` }], redactText: redact,
    });
    is(failed.status, "error");
    expect(failed.errorBrief!.length).toBeLessThanOrEqual(96);
    expect(failed.errorBrief).not.toMatch(/synthetic-p23|line2/);
    for (const [meta, name, text] of [
      [cls("kulo_memory_recall", { query: "s" }), "kulo_memory_recall", "SECRET"],
      [liveMeta("Run mcp_kulo-brain_kulo_memory"), "Run mcp_kulo-brain_kulo_memory", "PRIV"],
    ] as const) is(finMeta(meta, { name, isError: true, content: [{ type: "text", text }] }).errorBrief, undefined);

    const mkE = (id: number, kind: string, model: unknown) => ({ id, kind, conversationId: 1, model: [model] }) as unknown as EntryRecord;
    const mkAsst = (id: number, content: unknown[]) => mkE(id, "pi.assistant", { role: "assistant", timestamp: id, content });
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
      mkTr(14, "c3", "kulo_lark_bridge", '{"proposed":true}'),
      mkTr(15, "c1", "web_search", "RAW SEARCH"),
    ]);
    eq(ord.map((i) => i.id), [10, 11, 12]);
    eq(ord.map((i) => i.toolCalls?.map((t) => t.actionMeta?.status)), [["ok", "ok"], ["awaiting_confirm"], ["running"]]);
    expect(JSON.stringify(ord)).not.toMatch(/RAW LARK|RAW SEARCH/);

    for (const [raw, exp] of [
      ["Run mcp_kulo-brain_kulo_memory", "kulo_memory"],
      ["run mcp_kulo-brain_kulo_dispatch", "kulo_dispatch"],
      ["search_web: Tokyo", "web_search"],
    ] as const) is(normalizeToolActionName(raw), exp);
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
    for (const t of [trusted, sandboxed, settingsP, craftRo, craftRw]) is(inspectSensitiveText(t).secrets.length, 0);

    let [online, paused] = [true, false];
    const sections = createOrchestratorSections({
      getIdentityDir: () => "/nonexistent",
      getRoles: () => ({
        codex_peer: makeRolePreset({
          id: "codex_peer", label: "Codex", whenToUse: "Code", prompt: "Code", external: { kind: "codex", envId: "local" },
        }),
      }),
      getExternalClients: () => ({ "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, models: [], updatedAt: 1 } }),
      getEnvs: () => [
        makeEnvDescriptor({ id: "local", name: "MacBook", online, capabilities: ["worker-isolation"] }),
        { ...makeAndroid("android-1", [], paused, "Pixel"), online, capabilities: [] },
      ],
      getMemoryConfig: () => resolveHubConfig({}).memory,
    });
    const envS = sections.find((s) => s.key === "kulo_envs")!;
    const roleS = sections.find((s) => s.key === "kulo_roles")!;
    const rIn = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as any;
    const [e1, r1] = [await envS.render(rIn, ctx), await roleS.render(rIn, ctx)];
    online = false;
    paused = true;
    is(await envS.render(rIn, ctx), e1);
    is(await roleS.render(rIn, ctx), r1);
    expect(e1).not.toMatch(/\| Status \||android \(paused\)/);

    const rwSt = {
      tickets: {
        t1: {
          id: "t1", commandId: "c1", title: "R", goal: "R", scope: "p", status: "queued",
          role: "coder", envId: "local", workspaceDir: "/r", workerConversationId: 100, runEpoch: 1, createdAt: 10, updatedAt: 10,
        } as TicketRecord,
      },
      topics: { root: makeTopicSummary("root", { conversationId: 1, title: "Kulo", master: true, createdAt: 1, updatedAt: 1 }) },
      conversationToTopic: { "1": "root" }, conversationToTicket: { "100": "t1" },
      conversationToSubagent: {}, slots: { max: 2, holders: [] }, processedCommands: {},
    };
    const rw = () => buildRecentWorkSnapshot({ state: rwSt, projects: undefined, conversationId: 1, enabled: true });
    const qS = rw();
    rwSt.tickets.t1.status = "running";
    const rS = rw();
    is(rS.revision, qS.revision);
    rwSt.tickets.t1.status = "waiting";
    rwSt.tickets.t1.waiting = { reason: "user", since: 20, detail: "w" };
    const wS = rw();
    expect(wS.revision).not.toBe(rS.revision);
    expect(wS.content).toContain("waiting");

    const uploads = new KuloUploadStore(path.join(useTempDir("kulo-v6-"), "uploads"));
    const emoji = '测试"换行\n\x1b[31m🚀'.repeat(2_200);
    const saved = uploads.saveUpload({ name: "cjk.txt", mimeType: "text/plain", bytes: Buffer.from(emoji, "utf8"), ownerId: "agent:1" });
    let off: number | null = 0;
    let recon = "";
    let pages = 0;
    while (off !== null && pages < 30) {
      const raw = (inspectAssetContent({ assetId: saved.id, offset: off, limit: 24_000 }, uploads).output![0] as any).text as string;
      expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(MAX_ASSET_BYTES);
      expect(raw.indexOf('"nextOffset":')).toBeLessThan(raw.indexOf('"text":'));
      const p = JSON.parse(raw) as { nextOffset: number | null; text: string };
      is(Buffer.from(p.text, "utf8").toString("utf8"), p.text);
      recon += p.text;
      pages += 1;
      off = p.nextOffset;
    }
    expect(pages).toBeGreaterThan(1);
    is(recon, emoji);

    const dispatchTicket = vi.fn(async () => ({ id: "T-0001" }));
    const dTool = createOrchestratorToolsExtension(
      { dispatchTicket } as unknown as OrchestratorController, [], () => ({ enabled: false }) as never,
    ).tools!.find((t) => t.name === "kulo_dispatch")!;
    const sse = [
      { type: "response.created", response: { id: "r1" } },
      { type: "response.completed", response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const checkSchema = async (baseUrl: string, regMode: "standalone" | "configured-provider") => {
      let model = createOpenAIModelEntry("gpt-6.1-sol", baseUrl, "openai-responses", "api-openai");
      let ms = createModels();
      if (regMode === "configured-provider") {
        const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-oai-") });
        const cfg: KuloModelConfig = {
          ...resolveHubConfig({}).model, baseUrl, apiMode: "openai-responses",
          defaultProvider: "api-openai", defaultModel: "gpt-6.1-sol", thinkingLevel: "off", gatewayDisabled: true,
          customProviders: [{
            id: "api-openai", name: "OAI", api: "openai-responses", baseUrl,
            models: [{ id: "gpt-6.1-sol", contextWindow: 64_000, maxTokens: 2048, reasoning: false, vision: false }],
          }],
        };
        mgr.syncProviders(cfg, {});
        await mgr.setApiKey("api-openai", "syn-key");
        ms = mgr.models;
        model = ms.getModel("api-openai", "gpt-6.1-sol")! as typeof model;
      } else {
        ms.setProvider(createProvider({
          id: model.provider, models: [model], api: openAIResponsesApi(),
          auth: { apiKey: { resolve: async () => ({ auth: { apiKey: "syn-key" } }) } },
        }));
      }
      const reqs: any[] = [];
      const mockFetch = vi.fn<typeof globalThis.fetch>(async (_u, init) => {
        reqs.push(JSON.parse(String(init?.body)));
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      });
      await ms.completeSimple(model, { tools: [dTool], messages: [{ role: "user", content: "go", timestamp: 1 }] }, { fetch: mockFetch });
      return { model, tool: reqs[0].tools.find((t: any) => t.name === "kulo_dispatch") };
    };

    for (const mode of ["standalone", "configured-provider"] as const) {
      for (const u of ["https://api.openai.com/v1", "https://api.openai.com:443/v1/"]) {
        const { model, tool } = await checkSchema(u, mode);
        mo(model.compat, { supportsStrictMode: true });
        is(tool.strict, false);
        eq(tool.parameters.required, ["command_id", "title", "goal", "scope"]);
        is(compile(tool.parameters).check({ command_id: "once", title: "t", goal: "g", scope: "s" }), true);
      }
      for (const u of [
        "https://gateway.example/v1", "https://api.openai.com.gateway.example/v1",
        "https://api.openai.com:8443/v1", "http://api.openai.com/v1",
      ]) {
        const { model, tool } = await checkSchema(u, mode);
        expect(model.compat).not.toHaveProperty("supportsStrictMode");
        expect(tool).not.toHaveProperty("strict");
      }
    }
    const callArgs = { command_id: "once", title: "t", goal: "g", scope: "s", role: "antigravity", task_kind: "coding", env_id: "local" };
    await dTool.execute(callArgs as never, { callId: "c1", conversationId: 1, taskId: 1 } as unknown as ToolExecutionApi, ctx);
    expect(dispatchTicket).toHaveBeenCalledTimes(1);
    mo(dispatchTicket.mock.calls[0]![0], { executeAt: undefined, repeatEverySeconds: undefined, thinkingLevel: undefined });
  });
});
