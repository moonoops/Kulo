import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, section, type Harness, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { arr, num, oneOf, opt, str, type Properties } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import type { KuloCapabilities } from "./capabilities.js";
import { kset, safeInt, vals } from "./capability-helpers.js";
import {
  defineJsonTool, jsonToolResult, optBool, optNum, optStr, optStrArr,
  rawToolResult, reqStr, safeJsonParse, strEnum, toolErrorResult, toolObj,
} from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { CustomizationError } from "./customization-source.js";
import type { CustomizationCaller, KuloCustomizationService } from "./customization.js";
import { writeExecutionFile } from "./execution-files.js";
import type { KuloExtensions } from "./extensions.js";
import type { KuloImageConfiguration } from "./image-configuration.js";
import type { KuloMediaJobs } from "./media-jobs.js";
import { ProjectError, type ProjectHistoryMatch, type ProjectPatch, type RemoveProjectResult } from "./projects.js";
import { APPEARANCE_CUSTOMIZATION_GUIDE, EXTENSIONS_SETUP_GUIDE } from "./prompts/surfaces.js";
import { SettingsAssistantDoc, type SettingsAssistant, type WorkspaceUndoSupport } from "./settings-assistant.js";
import { isMainOrchestratorApi, settingsTopicId } from "./settings-doc.js";
import { SkillError, type KuloSkills, type SkillRuntimeContext } from "./skills.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

interface SetupHost {
  harness: Harness; capabilities: KuloCapabilities; imageConfiguration: KuloImageConfiguration;
  skills: KuloSkills; mediaJobs: KuloMediaJobs; settingsAssistant: SettingsAssistant;
  projects: { list(): Promise<P.ProjectView[]> }; envManager: { listEnvs(): P.EnvNodeDescriptor[] };
  getCapabilitiesSnapshot(clientId?: string): Promise<P.CapabilitiesWorkspaceSnapshot>;
  listProviders(): Promise<P.ProviderCatalogItem[]>;
}
export interface CustomizationToolsHost {
  service: () => KuloCustomizationService | Promise<KuloCustomizationService>;
  caller: (api: { conversationId: unknown; callId: string }) => CustomizationCaller | Promise<CustomizationCaller>;
  confirmValidate?: (sessionId: string, api: { conversationId: unknown; callId: string }, caller: CustomizationCaller, service: KuloCustomizationService) => Promise<Record<string, unknown> | undefined>;
}
export interface AppearanceCustomizationHost {
  read: () => Promise<P.AppearanceCustomization | null>;
  propose: (customization: P.AppearanceCustomization, commandId: string) => Promise<unknown>;
}

const CFG_KEYS = kset("id name adapter baseUrl modelId browserEnvId profileRef credentialProviderId enabled isDefault allowTaskGeneration maxOutputs imageProfile defaults routing customAdapter");
const CUSTOM_IMG = {
  adapter: "custom-image",
  imageProfile: { formats: ["png"], supportsEdit: false, maxReferences: 0, parameters: [{ key: "steps", label: "Steps", type: "number", minimum: 1, maximum: 100, default: 20 }] },
  defaults: { format: "png", count: 1, custom: { steps: 20 } },
  customAdapter: {
    auth: { type: "bearer" },
    generate: { path: "images/generations", body: { model: "{{model}}", prompt: "{{prompt}}", steps: "{{parameters.custom.steps}}" } },
    response: { imagesPath: "data", base64Path: "b64_json" },
  },
  placeholders: ["{{model}}", "{{prompt}}", "{{references}}", "{{parameters.field}}", "{{parameters.custom.field}}"],
  asyncPoll: { path: "jobs/{{jobId}}", idPath: "id", statusPath: "status", completeValues: ["completed"], failedValues: ["failed"], intervalMs: 5000 },
  outputOrigins: "Optional HTTPS CDN origins (never forwards credentials).",
};
const IMG_IO = { input: "text, reference images", output: "image" };
const ADAPTERS = [
  { id: "openai-image", baseUrl: "https://api.openai.com/v1", ...IMG_IO },
  { id: "gemini-image", baseUrl: "https://generativelanguage.googleapis.com/v1beta", ...IMG_IO },
  { id: "vertex-image", baseUrl: "https://aiplatform.googleapis.com/v1", ...IMG_IO },
  { id: "flow-browser", modelId: "auto", input: "text", output: "subscription web video", billing: "Flow membership credits only" },
];
const LABELS = { remove: "移除能力", check: "检查能力连接", enable: "启用能力", disable: "停用能力" } as const;
const prefs = ({ name, enabled, allowTaskGeneration, maxOutputs }: P.CapabilityRecord) => ({ name, enabled, allowTaskGeneration, maxOutputs });
const defMap = (caps: P.CapabilityRecord[]) => Object.fromEntries([...caps].sort((a, b) => a.id.localeCompare(b.id)).map((c) => [c.id, c.isDefault]));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function withCtrl<T>(
  api: Parameters<typeof resolveDeferredAddTools<Context>>[0], c: Context, names: readonly string[] | undefined, val: T, raw = false,
) {
  const addTools = names?.length ? await resolveDeferredAddTools(api, c, names) : [];
  const res = jsonToolResult(val, addTools.length ? { control: { addTools } } : undefined);
  return raw ? rawToolResult(res) : res;
}

export function createCapabilitySetupExtension(get: () => SetupHost) {
  const ctx = () => get().settingsAssistant.capabilityContext();
  const snapDoc = () => get().harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT);
  const memUndo = async (id: string) => (await snapDoc())?.actions.find((a) => a.view.id === id)?.workspaceUndoBefore;
  const obs = async () => {
    const o = (await snapDoc())?.observedWorkspace;
    if (!o) throw new Error("请先读取能力与技能目录再修改。");
    return o;
  };
  const act = (...args: Parameters<SettingsAssistant["workspaceAction"]>) => get().settingsAssistant.workspaceAction(...args);

  const capUndo = async (id: string, expRev: number, cmdId: string): Promise<WorkspaceUndoSupport> => {
    const [mem, snap] = await Promise.all([memUndo(cmdId), get().capabilities.snapshot()]);
    const cap = snap.capabilities.find((c) => c.id === id), keep = mem?.kind === "capability" && mem.capability.id === id;
    if (!keep && (!cap || cap.revision !== expRev)) throw new Error("能力已更新，请重新读取后修改。");
    return {
      before: keep ? mem : {
        kind: "capability", defaults: defMap(snap.capabilities),
        capability: { id, revision: cap!.revision, connectionId: cap!.connectionId, modelId: cap!.modelId, kind: cap!.kind, isDefault: cap!.isDefault, ...prefs(cap!) },
      },
      complete: async (before, value) => {
        if (before.kind !== "capability" || !isRecord(value)) return undefined;
        const ret = ("capability" in value ? value.capability : value) as P.CapabilityRecord;
        const cur = await get().capabilities.snapshot(), saved = cur.capabilities.find((c) => c.id === before.capability.id);
        const orig = prefs(before.capability as P.CapabilityRecord);
        if (
          !saved || ret.id !== saved.id || saved.revision !== ret.revision || saved.revision !== before.capability.revision + 1
          || saved.connectionId !== before.capability.connectionId || saved.modelId !== before.capability.modelId
          || !same(defMap(cur.capabilities), before.defaults) || same(prefs(saved), orig)
        ) return undefined;
        return { kind: "capability-restore", id: saved.id, commandId: "", expectedRevision: saved.revision, expectedWorkspaceRevision: cur.revision, connectionId: saved.connectionId, modelId: saved.modelId, values: orig };
      },
    };
  };

  const skillUndo = async (id: string, expRev: number, cmdId: string): Promise<WorkspaceUndoSupport | undefined> => {
    const [mem, snap] = await Promise.all([memUndo(cmdId), get().skills.snapshot()]);
    const sk = snap.skills.find((s) => s.id === id), keep = mem?.kind === "skill" && mem.id === id;
    if (!keep) {
      if (snap.revision !== expRev) throw new Error("Skill 目录已更新，请重新读取后修改。");
      if (!sk) return undefined;
    }
    return {
      before: keep ? mem : { kind: "skill", id, enabled: sk!.enabled, version: sk!.version, audiences: [...sk!.audiences], catalogRevision: snap.revision },
      complete: async (before, value) => {
        if (before.kind !== "skill" || !isRecord(value) || value.revision !== before.catalogRevision + 1) return undefined;
        const cur = await get().skills.snapshot(), saved = cur.skills.find((s) => s.id === before.id);
        if (!saved || cur.revision !== value.revision || saved.version !== before.version || !same(saved.audiences, before.audiences) || saved.enabled === before.enabled) return undefined;
        return { kind: "skill-enabled", id: saved.id, commandId: "", expectedRevision: cur.revision, enabled: before.enabled };
      },
    };
  };

  const readCatalog = async () => {
    const h = get(), snap = await h.getCapabilitiesSnapshot((await ctx()).clientId);
    await h.harness.commit(async (tx) => {
      (await tx.doc(SettingsAssistantDoc)).observedWorkspace = {
        capabilityRevision: snap.revision, skillRevision: snap.skillRevision,
        capabilities: Object.fromEntries(snap.capabilities.map((c) => [c.id, c.revision])),
        imageDraftRevision: snap.imageSetup?.draft?.revision ?? 0,
      };
    }, BACKGROUND_CONTEXT);
    const recoveryConnections = await Promise.all(
      snap.jobs.filter((j) => j.status === "needs_user" || j.status === "needs_reconciliation")
        .map(async (j) => ({ jobId: j.id, connection: await h.mediaJobs.recoveryConnection(j.id) })),
    );
    const credentialProviders = (await h.listProviders())
      .filter((p) => p.authenticated && p.authType === "api_key" && (!p.builtin || p.isGateway) && p.baseUrl)
      .map((p) => {
        let baseUrl = p.baseUrl;
        if (p.api === "google-vertex" && baseUrl) {
          try {
            baseUrl = P.resolveVertexImageBaseUrl(baseUrl, p);
          } catch { /* keep */ }
        }
        return { id: p.id, name: p.name, baseUrl, api: p.api };
      });
    return {
      ...snap, imagePresets: P.IMAGE_MODEL_PRESETS, customImageInterface: CUSTOM_IMG, recoveryConnections, credentialProviders, adapters: ADAPTERS,
      devices: h.envManager.listEnvs().map(({ id, name, online, capabilities }) => ({ id, name, online, capabilities })),
      projects: (await h.projects.list()).map(({ id, name, deviceId, workspaceDir, availability }) => ({ id, name, deviceId, workspaceDir, availability })),
    };
  };

  const tool = <Props extends Properties>(
    name: string, description: string, props: Props,
    execute: (args: any, api: any, c: Context) => Promise<unknown>, deferred = false,
  ) => defineJsonTool({ name, description, replay: "safe", ...(deferred ? { deferred: true } : {}), parameters: toolObj(props), execute });

  return defineExtension({
    name: "kulo-capability-setup",
    sections: [section("kulo_capability_setup", async () => {
      await ctx();
      return get().skills.readSystemGuide("capability-setup");
    }, { tag: false })],
    tools: [
      tool(
        "kulo_capabilities_read",
        "Read capabilities, connections, Skills, inputs, devices, projects, and `credentialProviders`.",
        {},
        async (_a, api, c) => withCtrl(api, c, [
          "kulo_capability_manage", "kulo_capability_input", "kulo_skill_manage",
          "kulo_image_models_discover", "kulo_image_models_import", "kulo_image_routing",
        ], await readCatalog(), true),
      ),
      tool("kulo_capability_configure", "Add/update a media capability (`config` JSON, never raw keys; pass same-origin `credentialProviderId` or `null`).", { config: reqStr() },
        async ({ config }, api) => {
          await ctx();
          if (config.length > 48_000) throw new Error("配置过长。");
          const val = JSON.parse(config) as Record<string, unknown>;
          if (!isRecord(val) || Object.keys(val).some((k) => !CFG_KEYS.has(k))) throw new Error("配置字段无效；凭证必须使用专用输入。");
          const prev = await obs(), id = typeof val.id === "string" ? val.id : undefined;
          if (id && prev.capabilities[id] === undefined) throw new Error("请先读取目标能力。");
          const undo = id ? await capUndo(id, prev.capabilities[id]!, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "capability" ? undo.before.capability.revision : id ? prev.capabilities[id] : undefined;
          return act(api.callId, id ? "更新能力" : "添加能力", [String(val.name ?? "能力")], async () => {
            const client = await ctx(), h = get();
            if (val.adapter !== "flow-browser") {
              const draft = await h.imageConfiguration.updateDraft({
                clientId: client.clientId, expectedRevision: prev.imageDraftRevision ?? 0,
                config: { ...val, ...(id ? { expectedRevision } : {}) } as unknown as P.ImageCapabilityConfiguration,
              });
              return h.imageConfiguration.saveDraft({ clientId: client.clientId, expectedRevision: draft.revision, commandId: api.callId });
            }
            const saved = await h.capabilities.configure({ ...val, commandId: api.callId, ...(id ? { expectedRevision } : {}) } as P.CapabilityConfigurationInput);
            const conn = await h.capabilities.connection(saved.connectionId);
            const needs = conn.adapter === "flow-browser" ? saved.status !== "ready" : !conn.hasCredential;
            const input = needs ? await h.capabilities.requestInput(saved.id, conn.adapter === "flow-browser" ? "browser" : "secret", client.clientId) : undefined;
            return { capability: saved, ...(input ? { input } : {}) };
          }, undefined, undo);
        }),
      tool("kulo_image_models_discover", "Discover candidate image models from reusable API connections. 关键词：探测图像模型 发现画图模型列表", { provider_ids: optStrArr() },
        async ({ provider_ids }, api, c) => withCtrl(api, c, ["kulo_image_models_import"], await get().imageConfiguration.discover((await ctx()).clientId, provider_ids), true), true),
      tool("kulo_image_models_import", "Import selected candidate image models. 关键词：导入生图模型 添加选中图片模型", { discovery_id: reqStr(), candidate_ids: arr(str()), allow_task_generation: optBool() },
        async ({ discovery_id, candidate_ids, allow_task_generation }, api) => {
          const client = await ctx();
          return act(api.callId, "添加图像模型", candidate_ids, () =>
            get().imageConfiguration.importModels({ clientId: client.clientId, discoveryId: discovery_id, candidateIds: candidate_ids, commandId: api.callId, allowTaskGeneration: allow_task_generation }));
        }, true),
      tool("kulo_image_draft", "Update, save, or discard the shared UI image configuration draft.", { action: strEnum(["update", "save", "discard"]), config: optStr(), expected_revision: optNum() },
        async ({ action, config, expected_revision }, api) => {
          const client = await ctx(), h = get(), expectedRevision = expected_revision ?? (await obs()).imageDraftRevision ?? 0;
          if (action === "update") {
            if (!config || config.length > 48_000) throw new Error("请提供有效的图像配置草稿。");
            const draft = await h.imageConfiguration.updateDraft({ clientId: client.clientId, config: JSON.parse(config) as P.ImageCapabilityConfiguration, expectedRevision });
            await h.harness.commit(async (tx) => {
              const st = await tx.doc(SettingsAssistantDoc);
              if (st.observedWorkspace) st.observedWorkspace.imageDraftRevision = draft.revision;
            }, BACKGROUND_CONTEXT);
            return draft;
          }
          if (action === "discard") {
            await h.imageConfiguration.discardDraft(client.clientId, expectedRevision);
            return { discarded: true };
          }
          return act(api.callId, "保存图像配置", [], () => h.imageConfiguration.saveDraft({ clientId: client.clientId, expectedRevision, commandId: api.callId }));
        }),
      tool("kulo_image_routing", "Configure automatic multi-model image routing rules. 关键词：图像路由规则 多模型选型偏好", { settings: reqStr() },
        async ({ settings }, api) => {
          await ctx();
          if (settings.length > 16_000) throw new Error("图像调用规则过长。");
          const view = await obs();
          return act(api.callId, "修改图像调用规则", [], () =>
            get().capabilities.configureRouting({ settings: JSON.parse(settings) as P.ImageRoutingSettings, expectedRevision: view.capabilityRevision, commandId: api.callId }));
        }, true),
      tool("kulo_capability_manage", "Check, enable, disable, or propose removing a capability. 关键词：启用停用删除生图能力 测试连接", { id: reqStr(), action: strEnum(["check", "enable", "disable", "remove"]) },
        async ({ id, action }, api) => {
          const client = await ctx(), rev = (await obs()).capabilities[id];
          if (rev === undefined) throw new Error("请先读取目标能力。");
          const undo = action === "enable" || action === "disable" ? await capUndo(id, rev, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "capability" ? undo.before.capability.revision : rev;
          return act(
            api.callId, LABELS[action as keyof typeof LABELS], [id],
            () => action === "check" ? get().capabilities.check(id, client.clientId) : get().capabilities.setEnabled(id, action === "enable", expectedRevision, api.callId),
            action === "remove" ? { kind: "capability-remove", id, expectedRevision: rev, commandId: api.callId } : undefined, undo,
          );
        }, true),
      tool("kulo_capability_input", "Request in-chat `secret` or `browser` Flow input. 关键词：输入能力密钥 登录Flow浏览器", { id: reqStr(), kind: strEnum(["secret", "browser"]) },
        async ({ id, kind }) => get().capabilities.requestInput(id, kind, (await ctx()).clientId), true),
      tool("kulo_skill_manage", "Manage Skills (`import`, `enable`, `disable`, `update`, `rollback`, `remove`). 关键词：导入管理技能 启用停用删除Skill",
        { action: strEnum(["import", "enable", "disable", "update", "rollback", "remove"]), id: optStr(), source: optStr(), audiences: opt(arr(oneOf(["settings", "chat", "worker"]))) },
        async (args, api) => {
          await ctx();
          const view = await obs();
          const undo = (args.action === "enable" || args.action === "disable") && args.id && args.audiences === undefined ? await skillUndo(args.id, view.skillRevision, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "skill" ? undo.before.catalogRevision : view.skillRevision;
          return act(
            api.callId, "管理 Skill", [args.action, args.id ?? "导入 Skill"],
            () => get().skills.manage({ ...args, audiences: args.audiences as P.SkillAudience[] | undefined, expectedRevision, commandId: api.callId }),
            args.action === "remove" && args.id ? { kind: "skill-remove", id: args.id, expectedRevision: view.skillRevision, commandId: api.callId } : undefined, undo,
          );
        }, true),
    ],
  });
}

export const createExtensionSetupExtension = (
  get: () => { extensions: KuloExtensions; settingsAssistant: Pick<SettingsAssistant, "capabilityContext" | "workspaceAction"> },
) => defineExtension({
  name: "kulo-extension-setup",
  sections: [section("kulo_extensions_setup", () => EXTENSIONS_SETUP_GUIDE, { tag: false })],
  tools: [defineJsonTool({
    name: "kulo_extension_manage", deferred: true, replay: "safe",
    description:
      "Install, enable, stop, or propose removing a verified managed extension after reading "
      + "`expected_revision` via `kulo_settings_read(section='extensions')`. "
      + "关键词：安装启用停用卸载扩展插件 Billion Context",
    parameters: toolObj({ id: reqStr(), action: strEnum(["install", "enable", "stop", "remove"]), expected_revision: num() }),
    execute: async ({ id, action, expected_revision }, api) => {
      const h = get(), client = await h.settingsAssistant.capabilityContext(), commandId = `extension:${api.callId}`;
      return action === "remove"
        ? h.settingsAssistant.workspaceAction(commandId, "删除扩展", [id, "保留主对话和历史"], () => Promise.resolve(), { kind: "extension-remove", id, expectedRevision: expected_revision, commandId })
        : h.extensions.request({ id, operation: action, expectedRevision: expected_revision, commandId, clientId: client.clientId });
    },
  })],
});

const CUST_ACTIONS = ["status", "prepare", "read", "write", "validate", "cancel"] as const;
const CUST_FIELDS: Record<(typeof CUST_ACTIONS)[number], { req: string[]; opt?: string[] }> = {
  status: { req: [] }, prepare: { req: ["summary"] }, read: { req: ["session_id", "path"] },
  write: { req: ["session_id", "path", "content", "expected_revision"] }, validate: { req: ["session_id"], opt: ["ask_user"] }, cancel: { req: ["session_id"] },
};
function badCust(msg: string): never {
  throw new CustomizationError("invalid_customization_request", msg, 400);
}
function parseCustReq(action: (typeof CUST_ACTIONS)[number], raw?: string): Record<string, unknown> {
  if (!Object.hasOwn(CUST_FIELDS, action) || (raw !== undefined && (typeof raw !== "string" || Buffer.byteLength(raw) > 2 * 1024 * 1024))) badCust("定制请求无效或过大。");
  const val = safeJsonParse<unknown>(raw ?? "{}", () => badCust("定制参数必须是 JSON 对象。"));
  const spec = CUST_FIELDS[action], allowed = new Set([...spec.req, ...(spec.opt ?? [])]);
  if (!isRecord(val) || Object.keys(val).some((k) => !allowed.has(k))) badCust("定制参数包含无效字段。");
  for (const f of spec.req) {
    if (f === "content" && action === "write") {
      if (val[f] !== null && typeof val[f] !== "string") badCust("源码内容必须是文本，删除时使用 null。");
    } else if (f === "expected_revision") {
      if (!safeInt(val[f], 1)) badCust("候选 revision 无效。");
    } else if (typeof val[f] !== "string" || !(val[f] as string).length) badCust("定制请求缺少必要字段。");
  }
  if (val.ask_user !== undefined && typeof val.ask_user !== "boolean") badCust("ask_user 必须是布尔值。");
  return val;
}

export const createCustomizationToolsExtension = (host: CustomizationToolsHost) => defineExtension({
  name: "kulo-customization",
  tools: [
    defineTool({
      name: "kulo_customization", deferred: true,
      description:
        "Managed Web UI self-customization (`packages/web/{src,public,test}`). Read before writing, "
        + "then `validate` to stage for next launch (`ask_user: true` only when confirmation is needed). "
        + "`request` JSON: `prepare{summary}`, `read{session_id,path}`, `write{session_id,path,content,expected_revision}`, "
        + "`validate{session_id,ask_user?}`/`cancel{session_id}`. 关键词：客户端自改 桌面端界面源码定制 构建预览验证",
      parameters: toolObj({ action: strEnum(CUST_ACTIONS), request: optStr() }),
      execute: async ({ action, request }, api) => {
        const v = parseCustReq(action, request), caller = await host.caller(api), svc = await host.service(), sid = v.session_id as string;
        return jsonToolResult(
          action === "status" ? await svc.status(caller)
            : action === "prepare" ? await svc.prepare({ summary: v.summary as string, commandId: `customization:${api.callId}` }, caller)
              : action === "read" ? await svc.read(sid, v.path as string, caller)
                : action === "write" ? await svc.write(sid, v.path as string, v.content as string | null, v.expected_revision as number, caller)
                  : action === "cancel" ? await svc.cancel(sid, caller)
                    : (v.ask_user === true ? await host.confirmValidate?.(sid, api, caller, svc) : undefined) ?? await svc.validateAndStage(sid, caller),
        );
      },
    }),
    defineTool({
      name: "kulo_official_update", deferred: true, replay: "safe",
      description: "Stage an official Kulo release update from the host's configured trusted source while preserving validated customizations. 关键词：检查官方更新 升级软件版本 安装新版本",
      parameters: toolObj({}),
      execute: async (_a, api) => jsonToolResult(await (await host.service()).installOfficial(undefined, await host.caller(api))),
    }),
  ],
});

export const createAppearanceCustomizationToolsExtension = (host: AppearanceCustomizationHost) => defineExtension({
  name: "kulo-appearance-customization",
  sections: [section("kulo_appearance_customization", () => APPEARANCE_CUSTOMIZATION_GUIDE, { tag: false })],
  tools: [defineJsonTool({
    name: "kulo_appearance_propose", replay: "safe",
    description:
      "Validate light/dark contrast and create a user preview/apply card (`config` JSON with `name`, "
      + "`palettes`, `useDefaultColors`, `fonts`; read current values first via `kulo_settings_read(section='appearance')`).",
    parameters: toolObj({ config: reqStr() }),
    execute: async ({ config }, api) => {
      if (config.length > 24_000) throw new Error("外观方案内容过长。");
      return host.propose(P.validateAppearanceCustomization(JSON.parse(config), (await host.read()) ?? P.DEFAULT_APPEARANCE_CUSTOMIZATION), `appearance-${api.callId}`);
    },
  })],
});

export interface SkillToolsOptions {
  get: () => KuloSkills;
  audience: (api: Pick<ToolExecutionApi, "conversationId">) => P.SkillAudience | Promise<P.SkillAudience>;
  runtimeContext?: (
    api: Pick<ToolExecutionApi, "conversationId" | "env"> & Partial<Pick<ToolExecutionApi, "taskId">>, context: Context,
    requirements: { targetDevice: boolean; reactWorkspace: boolean; media: boolean; android: boolean; customization: boolean; memoryKnowledge: boolean; catalogOnly?: boolean },
  ) => Promise<SkillRuntimeContext | undefined>;
  executionScope?: (api: ToolExecutionApi) => Promise<{ scratchDir: string; assertActive: () => Promise<void> }>;
}

const CHECK_DEP = String.raw`const fs=require('node:fs'),path=require('node:path'),name=process.argv[1];
const exts=process.platform==='win32'?['',...(process.env.PATHEXT||'.EXE;.CMD;.BAT;.COM').split(';')]:[''];
for(const d of (process.env.PATH||process.env.Path||'').split(path.delimiter))for(const e of exts){
try{const t=path.join(d,name+e);if(fs.statSync(t).isFile()){fs.accessSync(t,process.platform==='win32'?fs.constants.F_OK:fs.constants.X_OK);process.exit(0);}}
catch(err){if(!['ENOENT','ENOTDIR','EACCES'].includes(err.code))process.exit(21);}}process.exit(20);`;
const CHMOD_JS = "require('node:fs').chmodSync(process.argv[1],parseInt(process.argv[2],8))";

async function skillRuntime(
  opts: SkillToolsOptions, audience: P.SkillAudience, id: string | undefined,
  api: Pick<ToolExecutionApi, "conversationId" | "env"> & Partial<Pick<ToolExecutionApi, "taskId">>, ctx: Context,
) {
  if (!opts.runtimeContext) return undefined;
  const req = await opts.get().runtimeRequirements(audience, id);
  if (!vals(req).some(Boolean)) return { capabilities: [] };
  const rt = await opts.runtimeContext(api, ctx, { ...req, catalogOnly: id === undefined });
  if (id && req.reactWorkspace && rt?.diagnostics?.length) throw new SkillError(409, "skill_context_unavailable", rt.diagnostics.join(" "));
  return rt;
}

export async function materializeSkill(opts: SkillToolsOptions, args: { id: string; version?: string }, api: ToolExecutionApi, ctx: Context) {
  if (await opts.audience(api) !== "worker" || !api.env || !opts.executionScope) {
    throw new SkillError(403, "skill_materialize_scope_denied", "只有运行中的 Worker 可以在受控执行目录准备 Skill 资源。");
  }
  const env = api.env, scope = await opts.executionScope(api), sk = opts.get();
  const execNode = async (code: string, ...nodeArgs: string[]) => getOrThrow(await env.exec(["node", "-e", code, ...nodeArgs], { timeout: 10_000 }, ctx)).exitCode;
  await scope.assertActive();
  let release: (() => void) | undefined;
  try {
    if (args.version) release = sk.retainVersion(args.id, args.version);
    const rt = await skillRuntime(opts, "worker", args.id, api, ctx);
    const skill = await sk.describe(args.id, "worker", args.version, rt);
    release ??= sk.retainVersion(skill.id, skill.version);
    for (const dep of skill.dependencies) {
      await scope.assertActive();
      const code = await execNode(CHECK_DEP, dep);
      if (code === 20) throw new SkillError(409, "skill_dependency_missing", `目标节点缺少 ${dep}，未安装依赖或执行 Skill。`);
      if (code !== 0) throw new SkillError(500, "skill_dependency_check_failed", "目标节点依赖检查失败。");
    }
    const files = await sk.resources(skill.id, "worker", skill.version, rt);
    await scope.assertActive();
    getOrThrow(await env.createDir(scope.scratchDir, { recursive: true }, ctx));
    const directory = getOrThrow(await env.joinPath([scope.scratchDir, "kulo-skills", skill.id, skill.version], ctx));
    const copied: Array<{ resource: string; path: string; hash: string; executable: boolean }> = [];
    for (const file of files) {
      const target = getOrThrow(await env.joinPath([directory, file.path], ctx));
      const bytes = await sk.readBytes(skill.id, file.path, "worker", skill.version, rt);
      const chunks = (async function* () {
        yield bytes;
      })();
      const written = await writeExecutionFile({ env, root: scope.scratchDir, target, size: file.size, hash: file.hash, chunks, assertActive: scope.assertActive, context: ctx });
      await scope.assertActive();
      if (await execNode(CHMOD_JS, written.path, file.executable ? "500" : "400") !== 0) throw new SkillError(500, "skill_permissions_failed", "无法设置目标节点的 Skill 文件权限。");
      copied.push({ resource: file.path, path: written.path, hash: file.hash, executable: file.executable });
    }
    return { id: skill.id, version: skill.version, envId: env.id, directory, files: copied };
  } finally {
    release?.();
  }
}

export function createSkillToolsExtension(opts: SkillToolsOptions) {
  const renderSkills = async (api: Pick<ToolExecutionApi, "conversationId" | "env">, ctx: Context) => {
    const audience = await opts.audience(api), rt = await skillRuntime(opts, audience, undefined, api, ctx);
    let skills = await opts.get().catalog(audience, rt);
    if (audience === "settings") {
      const chatSkills = await opts.get().catalog("chat", await skillRuntime(opts, "chat", undefined, api, ctx));
      const seen = new Set(skills.map((s) => s.id));
      skills = [...skills, ...chatSkills.filter((s) => s.id !== "diagram-design" && !seen.has(s.id))];
    }
    return [
      "Available on-demand Skills (call `kulo_skill_read` when relevant; Skills grant no extra permissions, and Workers needing bundled assets/scripts must stage them via `kulo_skill_materialize` using the returned node path):",
      ...(rt?.diagnostics ?? []), ...skills.map(({ id, name, description, version }) => JSON.stringify({ id, name, description, version })),
    ].join("\n");
  };
  return Object.assign(defineExtension({
    name: "kulo-skills",
    sections: [section("kulo_skills", (api, ctx) => renderSkills(api, ctx))],
    tools: [
      defineTool({
        name: "kulo_skill_read", replay: "safe",
        description: "Read a Skill's `SKILL.md` (default) or bundled reference resource within the current Agent's audience and eligibility.",
        parameters: toolObj({ id: reqStr(), resource: optStr(), version: optStr() }),
        execute: async (args, api, ctx) => {
          const audience = await opts.audience(api), rt = await skillRuntime(opts, audience, args.id, api, ctx), res = args.resource ?? "SKILL.md";
          const mount = audience === "worker" ? ["kulo_skill_materialize"] : audience === "chat" && args.id === "diagram-design" ? ["kulo_ui_diagram"] : [];
          const addTools = mount.length ? await resolveDeferredAddTools(api, ctx, mount) : [];
          try {
            return { output: [{ type: "text" as const, text: await opts.get().read(args.id, res, audience, args.version, rt) }], ...(addTools.length ? { control: { addTools } } : {}) };
          } catch (err) {
            if (audience === "settings" && args.id !== "diagram-design" && err instanceof SkillError && err.status === 403) {
              return { output: [{ type: "text" as const, text: await opts.get().read(args.id, res, "chat", args.version, await skillRuntime(opts, "chat", args.id, api, ctx)) }] };
            }
            throw err;
          }
        },
      }),
      defineJsonTool({
        name: "kulo_skill_materialize", deferred: true, replay: "safe",
        description: "Worker only: verify target-node dependencies and stage a pinned Skill's resources into the ticket scratch directory. 关键词：展开技能包 准备技能脚本 释放模板资源",
        parameters: toolObj({ id: reqStr(), version: optStr() }),
        execute: (args, api, ctx) => materializeSkill(opts, args, api, ctx),
      }),
    ],
  }), { renderSkills });
}

export interface ProjectController {
  listProjects(context: Context, includeDeleted?: boolean): Promise<P.ProjectView[]>;
  listProjectTopics(projectId: string | null | undefined, context: Context, includeDeleted?: boolean): Promise<P.TopicSummary[]>;
  createProject(input: P.CreateProjectInput, context: Context): Promise<P.ProjectView>;
  patchProject(id: string, patch: ProjectPatch, context: Context): Promise<P.ProjectView>;
  deleteProject(id: string, options: { stopTasks?: boolean }, context: Context): Promise<RemoveProjectResult>;
  restoreProject(id: string, context: Context): Promise<P.ProjectView>;
  moveProjectTopic(topicId: string, projectId: string | null, context: Context): Promise<P.TopicSummary>;
  renameProjectTopic(topicId: string, title: string, context: Context): Promise<P.TopicSummary>;
  restoreProjectTopic(topicId: string, context: Context): Promise<P.TopicSummary>;
  searchProjectHistory(projectId: string, query: string, context: Context): Promise<ProjectHistoryMatch[]>;
}

async function activeTopic(api: ToolExecutionApi, ctx: Context) {
  const main = await isMainOrchestratorApi(api, ctx);
  if (!main.allowed) return { ok: false as const, topicId: undefined };
  const topicId = main.isSettings ? settingsTopicId(Number(api.conversationId)) : main.state?.conversationToTopic?.[String(api.conversationId)];
  const deleted = !main.isSettings && Boolean(topicId && main.state?.topics?.[topicId]?.deletedAt !== undefined);
  return { ok: !deleted, topicId: deleted ? undefined : topicId };
}

export function createProjectToolsExtension(c: ProjectController) {
  const tool = <Props extends Properties>(
    name: string, replay: "safe" | "unsafe", description: string, props: Props,
    exec: (args: any, ctx: Context, topicId?: string) => Promise<unknown>, opts?: { addTools?: readonly string[]; requireTopic?: boolean },
  ) => defineTool({
    name, replay, deferred: true, description, parameters: toolObj(props),
    execute: async (args, api, ctx) => {
      const auth = await activeTopic(api, ctx);
      if (!auth.ok || (opts?.requireTopic && !auth.topicId)) return toolErrorResult("只有主脑可以管理项目和检索项目会话。");
      try {
        return await withCtrl(api, ctx, opts?.addTools, await exec(args, ctx, auth.topicId)) as ReturnType<typeof jsonToolResult>;
      } catch (e) {
        if (!(e instanceof ProjectError)) throw e;
        return toolErrorResult({ error: e.message, code: e.code, details: e.details });
      }
    },
  });

  return defineExtension({
    name: "kulo-projects",
    tools: [
      tool(
        "kulo_projects", "safe",
        "List projects, bound devices, workspaces, and availability (`include_deleted=true` to find/restore deleted projects). "
        + "关键词：项目列表 查看项目 已归档项目 工作目录",
        { include_deleted: optBool() }, (a, ctx) => c.listProjects(ctx, a.include_deleted),
        { addTools: ["kulo_project_conversations", "kulo_project_history", "kulo_project_update", "kulo_project_create"] },
      ),
      tool(
        "kulo_project_conversations", "safe",
        "List conversations (`project_id`, `ordinary_only=true`, or omit both for all; pass `include_deleted=true` before restoring). "
        + "关键词：对话列表 话题列表 项目会话 查看已删会话",
        { project_id: optStr(), ordinary_only: optBool(), include_deleted: optBool() },
        (a, ctx) => {
          if (a.project_id && a.ordinary_only) throw new ProjectError(400, "invalid_project", "project_id 与 ordinary_only 不能同时设置。");
          return c.listProjectTopics(a.project_id ?? (a.ordinary_only ? null : undefined), ctx, a.include_deleted);
        },
      ),
      tool(
        "kulo_project_create", "safe",
        "Link or create a project directory on explicit user request (`device_id` and `workspace_dir` must be explicit; reuse `command_id` on retry). "
        + "关键词：新建项目 创建项目 关联目录 绑定工程",
        { command_id: reqStr(), name: reqStr(), device_id: reqStr(), workspace_dir: reqStr(), create_directory: optBool() },
        (a, ctx) => c.createProject({
          commandId: a.command_id, name: a.name, deviceId: a.device_id,
          workspaceDir: a.workspace_dir, createDirectory: a.create_directory,
        }, ctx),
      ),
      tool(
        "kulo_project_update", "unsafe",
        "Update project name, notes, or explicitly requested device/workspace binding (settle unfinished tasks first). "
        + "关键词：修改项目 更新项目 备注 切换项目目录",
        { project_id: reqStr(), expected_revision: num(), name: optStr(), notes: optStr(), device_id: optStr(), workspace_dir: optStr() },
        (a, ctx) => c.patchProject(a.project_id, {
          expectedRevision: a.expected_revision, name: a.name, notes: a.notes,
          deviceId: a.device_id, workspaceDir: a.workspace_dir,
        }, ctx),
      ),
      tool(
        "kulo_project_delete", "unsafe",
        "Soft-delete a project and its conversations while preserving disk files (`stop_tasks=true` after user agrees). "
        + "关键词：删除项目 移除项目 归档项目",
        { project_id: reqStr(), stop_tasks: optBool() }, (a, ctx) => c.deleteProject(a.project_id, { stopTasks: a.stop_tasks }, ctx),
      ),
      tool(
        "kulo_project_restore", "unsafe",
        "Restore a soft-deleted project and conversations hidden with that deletion on explicit user request. "
        + "关键词：恢复项目 还原已删除项目",
        { project_id: reqStr() }, (a, ctx) => c.restoreProject(a.project_id, ctx),
      ),
      tool(
        "kulo_conversation_rename", "unsafe",
        "Rename the active conversation title on user request. 关键词：重命名对话 修改标题 话题改名 会话名称",
        { title: str({ minLength: 1, maxLength: 120 }) },
        async (a, ctx, topicId) => {
          const t = a.title.trim();
          if (!t) throw new ProjectError(400, "invalid_topic", "会话名称无效。");
          return c.renameProjectTopic(topicId!, t, ctx);
        }, { requireTopic: true },
      ),
      tool(
        "kulo_conversation_move", "unsafe",
        "Move a conversation (`topic_id`) to `project_id` or back to ungrouped topics when omitted (settle unfinished tasks first). "
        + "关键词：移动对话 归入项目 移出项目 整理话题",
        { topic_id: reqStr(), project_id: optStr() }, (a, ctx) => c.moveProjectTopic(a.topic_id, a.project_id || null, ctx),
      ),
      tool(
        "kulo_conversation_restore", "unsafe",
        "Restore a soft-deleted conversation (`topic_id`) without restarting old tasks. "
        + "关键词：恢复对话 还原话题 找回已删会话",
        { topic_id: reqStr() }, (a, ctx) => c.restoreProjectTopic(a.topic_id, ctx),
      ),
      tool(
        "kulo_project_history", "safe",
        "Search user/assistant messages across other active conversations in `project_id` on demand. "
        + "关键词：项目历史检索 搜索项目聊天记录 跨话题查找",
        { project_id: reqStr(), query: reqStr() }, (a, ctx) => c.searchProjectHistory(a.project_id, a.query, ctx),
      ),
    ],
  });
}
