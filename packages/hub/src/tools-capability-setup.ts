import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineTool, section, type Harness, type ModelRef, type PromptInput, type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { arr, num, oneOf, opt, str, type Properties } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import type { KuloCapabilities } from "./capabilities.js";
import { assertAllowedKeys, kset, parseSafeJsonObject, validateImageRoutingRules, validateImageRoutingShape, vals } from "./capability-helpers.js";
import { DEFAULT_CONTEXT_WINDOW } from "./config.js";
import {
  defineJsonTool, jsonToolResult, optBool, optNum, optStr, optStrArr,
  rawToolResult, reqStr, strEnum, toolErrorResult, toolObj,
} from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { runCustomizationRequest, type CustomizationToolsHost } from "./customization-request.js";
import { specialistSource } from "./specialist-source.js";
import { writeExecutionFile } from "./execution-files.js";
import { validateImageDraft, type KuloImageConfiguration } from "./image-configuration.js";
import type { KuloMediaJobs } from "./media-jobs.js";
import { ProjectError, type ProjectHistoryMatch, type ProjectPatch, type RemoveProjectResult } from "./projects.js";
import { APPEARANCE_CUSTOMIZATION_GUIDE } from "./prompts/surfaces.js";
import { SettingsAssistantDoc, type SettingsAssistant, type WorkspaceUndoSupport } from "./settings-assistant.js";
import { applySkillReview, bindSkillReview } from "./settings-assistant-skills.js";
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
export interface AppearanceCustomizationHost {
  read: () => Promise<P.AppearanceCustomization | null>;
  propose: (customization: P.AppearanceCustomization, commandId: string) => Promise<unknown>;
}

const CFG_KEYS = kset("id name adapter baseUrl modelId credentialProviderId enabled isDefault allowTaskGeneration maxOutputs imageProfile defaults routing customAdapter");
const CUSTOM_IMG = {
  adapter: "custom-image",
  imageProfile: {
    formats: ["png"], supportsEdit: false, maxReferences: 0,
    parameters: [{ key: "steps", label: "Steps", type: "number", minimum: 1, maximum: 100, default: 20 }],
  },
  defaults: { format: "png", count: 1, custom: { steps: 20 } },
  customAdapter: {
    auth: { type: "bearer" },
    generate: { path: "images/generations", body: { model: "{{model}}", prompt: "{{prompt}}", steps: "{{parameters.custom.steps}}" } },
    response: { imagesPath: "data", base64Path: "b64_json" },
  },
  placeholders: ["{{model}}", "{{prompt}}", "{{references}}", "{{parameters.field}}", "{{parameters.custom.field}}"],
  asyncPoll: {
    path: "jobs/{{jobId}}", idPath: "id", statusPath: "status",
    completeValues: ["completed"], failedValues: ["failed"], intervalMs: 5000,
  },
  outputOrigins: "Optional HTTPS CDN origins (never forwards credentials).",
};
const ADAPTERS = [
  { id: "openai-image", baseUrl: "https://api.openai.com/v1", input: "text, reference images", output: "image" },
  { id: "gemini-image", baseUrl: "https://generativelanguage.googleapis.com/v1beta", input: "text, reference images", output: "image" },
  { id: "vertex-image", baseUrl: "https://aiplatform.googleapis.com/v1", input: "text, reference images", output: "image" },
];
const LABELS = { remove: "移除能力", check: "检查能力连接", enable: "启用能力", disable: "停用能力" } as const;
const prefs = ({ name, enabled, allowTaskGeneration, maxOutputs }: P.CapabilityRecord) =>
  ({ name, enabled, allowTaskGeneration, maxOutputs });
const defMap = (caps: P.CapabilityRecord[]) =>
  Object.fromEntries([...caps].sort((a, b) => a.id.localeCompare(b.id)).map((c) => [c.id, c.isDefault]));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function withCtrl<T>(
  api: Parameters<typeof resolveDeferredAddTools<Context>>[0], c: Context, names: readonly string[] | undefined, val: T,
) {
  const addTools = names?.length ? await resolveDeferredAddTools(api, c, names) : [];
  return addTools.length ? rawToolResult(jsonToolResult(val, { control: { addTools } })) : val;
}

export function createCapabilitySetupExtension(get: () => SetupHost) {
  const ctx = () => get().settingsAssistant.capabilityContext();
  const snapDoc = () => get().harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT);
  const memUndo = async (id: string) => (await snapDoc())?.actions.find((a) => a.view.id === id)?.workspaceUndoBefore;
  const obs = async () => (await snapDoc())?.observedWorkspace ?? (() => {
    throw new Error("请先读取能力与技能目录再修改。");
  })();
  const act = (...args: Parameters<SettingsAssistant["workspaceAction"]>) => get().settingsAssistant.workspaceAction(...args);
  const propose = (commandId: string, operation: object, title: string, changes: string[], revision: number,
    run: (checkAuthority: () => void) => Promise<unknown>, undo?: WorkspaceUndoSupport) =>
    get().settingsAssistant.proposeWorkspace({ commandId, operation, title, changes, revision, run, undo });
  const configLines = (config: object) => Object.entries(config)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key} · ${JSON.stringify(value)}`);

  const makeUndo = async (
    kind: "capability" | "skill", id: string, expRev: number, cmdId: string,
  ): Promise<WorkspaceUndoSupport | undefined> => {
    const mem = await memUndo(cmdId);
    if (kind === "capability") {
      const snap = await get().capabilities.snapshot(), cap = snap.capabilities.find((c) => c.id === id);
      const keep = mem?.kind === "capability" && mem.capability.id === id;
      if (!keep && (!cap || cap.revision !== expRev)) throw new Error("能力已更新，请重新读取后修改。");
      return {
        before: keep ? mem : { kind: "capability", defaults: defMap(snap.capabilities), capability: { id, revision: cap!.revision, connectionId: cap!.connectionId, modelId: cap!.modelId, kind: cap!.kind, isDefault: cap!.isDefault, ...prefs(cap!) } },
        complete: async (before, value) => {
          if (before.kind !== "capability" || !isRecord(value)) return undefined;
          const ret = ("capability" in value ? value.capability : value) as P.CapabilityRecord;
          const cur = await get().capabilities.snapshot(), saved = cur.capabilities.find((c) => c.id === before.capability.id), orig = prefs(before.capability as P.CapabilityRecord);
          return !saved || ret.id !== saved.id || saved.revision !== ret.revision || saved.revision !== before.capability.revision + 1 || saved.connectionId !== before.capability.connectionId || saved.modelId !== before.capability.modelId || !same(defMap(cur.capabilities), before.defaults) || same(prefs(saved), orig)
            ? undefined : { kind: "capability-restore", id: saved.id, commandId: "", expectedRevision: saved.revision, expectedWorkspaceRevision: cur.revision, connectionId: saved.connectionId, modelId: saved.modelId, values: orig };
        },
      };
    }
    const snap = await get().skills.snapshot(), sk = snap.skills.find((s) => s.id === id), keep = mem?.kind === "skill" && mem.id === id;
    if (!keep && snap.revision !== expRev) throw new Error("Skill 目录已更新，请重新读取后修改。");
    if (!keep && !sk) return undefined;
    return {
      before: keep ? mem : { kind: "skill", id, enabled: sk!.enabled, version: sk!.version, audiences: [...sk!.audiences], catalogRevision: snap.revision },
      complete: async (before, value) => {
        if (before.kind !== "skill" || !isRecord(value) || value.revision !== before.catalogRevision + 1) return undefined;
        const cur = await get().skills.snapshot(), saved = cur.skills.find((s) => s.id === before.id);
        return !saved || cur.revision !== value.revision || saved.version !== before.version || !same(saved.audiences, before.audiences) || saved.enabled === before.enabled
          ? undefined : { kind: "skill-enabled", id: saved.id, commandId: "", expectedRevision: cur.revision, enabled: before.enabled };
      },
    };
  };

  const failErr = (msg: string): never => {
    throw new Error(msg);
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
      tool("kulo_capabilities_read", "Read capabilities, connections, Skills, inputs, devices, directory grants, and `credentialProviders`.", {},
        async (_a, api, c) => withCtrl(
          api, c,
          ["kulo_capability_manage", "kulo_capability_input", "kulo_skill_manage", "kulo_image_models_discover", "kulo_image_models_import", "kulo_image_routing"],
          await readCatalog(),
        )),
      tool("kulo_capability_configure",
        "Propose media capability settings for user review (`config` JSON; never raw keys; use same-origin `credentialProviderId` or `null`).", { config: reqStr() },
        async ({ config }, api) => {
          await ctx();
          const val = parseSafeJsonObject(config, 48_000, () => failErr("配置无效或过长。"), false);
          assertAllowedKeys(val, CFG_KEYS, () => failErr("配置字段无效；凭证必须使用专用输入。"));
          validateImageDraft(val);
          const prev = await obs(), id = typeof val.id === "string" ? val.id : undefined;
          if (id && prev.capabilities[id] === undefined) throw new Error("请先读取目标能力。");
          const undo = id ? await makeUndo("capability", id, prev.capabilities[id]!, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "capability" ? undo.before.capability.revision : id ? prev.capabilities[id] : undefined;
          return propose(api.callId, { configure: val }, id ? "更新能力" : "添加能力", configLines(val), prev.capabilityRevision, async checkAuthority => {
            const client = await ctx(), h = get();
            if ((await h.capabilities.snapshot()).revision !== prev.capabilityRevision) throw new Error("能力目录已更新，请重新读取。");
            checkAuthority();
            const draft = await h.imageConfiguration.updateDraft({
              clientId: client.clientId, expectedRevision: prev.imageDraftRevision ?? 0,
              config: { ...val, ...(id ? { expectedRevision } : {}) } as unknown as P.ImageCapabilityConfiguration,
            });
            checkAuthority();
            return h.imageConfiguration.saveDraft({ clientId: client.clientId, expectedRevision: draft.revision, commandId: api.callId });
          }, undo);
        }),
      tool("kulo_image_models_discover", "Discover candidate image models from reusable API connections. 关键词：探测图像模型 发现画图模型列表",
        { provider_ids: optStrArr() },
        async ({ provider_ids }, api, c) => withCtrl(api, c, ["kulo_image_models_import"], await get().imageConfiguration.discover((await ctx()).clientId, provider_ids)), true),
      tool("kulo_image_models_import", "Propose importing selected image models. 关键词：导入生图模型 添加选中图片模型",
        { discovery_id: reqStr(), candidate_ids: arr(str()), allow_task_generation: optBool() },
        async ({ discovery_id, candidate_ids, allow_task_generation }, api) => {
          const client = await ctx(), h = get(), ids = [...candidate_ids] as string[];
          const { discovery } = await h.imageConfiguration.workspace(client.clientId);
          if (!discovery || discovery.id !== discovery_id) throw new Error("候选模型已变化，请重新选择。");
          const changes = ids.map(id => {
            const c = discovery.candidates.find(item => item.id === id);
            if (!c) throw new Error("候选模型不可用。");
            return `${c.providerId} · ${c.baseUrl} · ${c.modelId} · ${c.adapter}`;
          });
          changes.push(allow_task_generation === false ? "仅手动使用" : "允许任务调用");
          const revision = (await h.capabilities.snapshot()).revision;
          return propose(api.callId, { discovery_id, ids, allow_task_generation }, "添加图像模型", changes, revision, async checkAuthority => {
            if ((await h.capabilities.snapshot()).revision !== revision) throw new Error("能力目录已更新，请重新读取。");
            checkAuthority();
            return h.imageConfiguration.importModels({
              clientId: client.clientId, discoveryId: discovery_id, candidateIds: ids,
              commandId: api.callId, allowTaskGeneration: allow_task_generation,
            });
          });
        }, true),
      tool("kulo_image_draft", "Update, save, or discard shared UI image configuration draft.",
        { action: strEnum(["update", "save", "discard"]), config: optStr(), expected_revision: optNum() },
        async ({ action, config, expected_revision }, api) => {
          const client = await ctx(), h = get(), expectedRevision = expected_revision ?? (await obs()).imageDraftRevision ?? 0;
          if (action === "update") {
            const parsed = parseSafeJsonObject(config, 48_000, () => failErr("请提供有效的图像配置草稿。"), false) as unknown as P.ImageCapabilityConfiguration;
            const draft = await h.imageConfiguration.updateDraft({ clientId: client.clientId, config: parsed, expectedRevision });
            await h.harness.commit(async (tx) => {
              const st = await tx.doc(SettingsAssistantDoc);
              if (st.observedWorkspace) st.observedWorkspace.imageDraftRevision = draft.revision;
            }, BACKGROUND_CONTEXT);
            return draft;
          }
          if (action === "discard") return (await h.imageConfiguration.discardDraft(client.clientId, expectedRevision), { discarded: true });
          const { draft } = await h.imageConfiguration.workspace(client.clientId);
          if (!draft || draft.revision !== expectedRevision) throw new Error("图像配置草稿已更新，请重新读取。");
          return propose(api.callId, { save: draft.config }, "保存图像配置", configLines(draft.config), expectedRevision,
            () => h.imageConfiguration.saveDraft({ clientId: client.clientId, expectedRevision, commandId: api.callId }));
        }),
      tool("kulo_image_routing", "Configure automatic multi-model image routing rules. 关键词：图像路由规则 多模型选型偏好", { settings: reqStr() },
        async ({ settings }, api) => {
          await ctx();
          if (settings.length > 16_000) throw new Error("图像调用规则过长。");
          const view = await obs(), routing = parseSafeJsonObject(settings, 16_000, () => failErr("图像调用规则无效。"), false) as unknown as P.ImageRoutingSettings;
          validateImageRoutingShape(routing, failErr);
          validateImageRoutingRules(routing.rules, id => Object.hasOwn(view.capabilities, id), failErr, failErr);
          return propose(api.callId, { routing }, "修改图像调用规则", configLines(routing), view.capabilityRevision, () => get().capabilities.configureRouting({
            settings: routing,
            expectedRevision: view.capabilityRevision, commandId: api.callId,
          }));
        }, true),
      tool("kulo_capability_manage", "Check, enable, disable, or propose removing a capability. 关键词：启用停用删除生图能力 测试连接",
        { id: reqStr(), action: strEnum(["check", "enable", "disable", "remove"]) },
        async ({ id, action }, api) => {
          const client = await ctx(), rev = (await obs()).capabilities[id];
          if (rev === undefined) throw new Error("请先读取目标能力。");
          const undo = action === "enable" || action === "disable" ? await makeUndo("capability", id, rev, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "capability" ? undo.before.capability.revision : rev;
          if (action === "check") return act(api.callId, LABELS.check, [id], () => get().capabilities.check(id, client.clientId));
          const target = (await get().capabilities.snapshot()).capabilities.find(c => c.id === id);
          if (!target || target.revision !== expectedRevision) throw new Error("能力已更新，请重新读取。");
          return propose(api.callId, { capability: id, action }, LABELS[action as keyof typeof LABELS], [`${target.name} · ${target.modelId} · ${id}`], expectedRevision,
            () => action === "remove" ? get().capabilities.remove(id, expectedRevision, api.callId)
              : get().capabilities.setEnabled(id, action === "enable", expectedRevision, api.callId), undo);
        }, true),
      tool("kulo_capability_input", "Request in-chat `secret` capability input. 关键词：输入能力密钥",
        { id: reqStr(), kind: strEnum(["secret"]) },
        async ({ id, kind }) => get().capabilities.requestInput(id, kind, (await ctx()).clientId), true),
      tool("kulo_skill_manage", "Propose a Skill change for user approval. Import and update require manual review in Settings. 关键词：导入管理技能 启用停用删除Skill",
        { action: strEnum(["import", "enable", "disable", "update", "rollback", "remove"]), id: optStr(), source: optStr(), audiences: opt(arr(oneOf(["settings", "chat", "worker"]))) },
        async (args, api) => {
          await ctx();
          if (args.action === "import" || args.action === "update")
            return { status: "manual_review_required", message: "此来源的内容尚未固定。请在能力与技能设置中手动核对版本并导入或更新。" };
          const view = await obs();
          const undo = (args.action === "enable" || args.action === "disable") && args.id && args.audiences === undefined
            ? await makeUndo("skill", args.id, view.skillRevision, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "skill" ? undo.before.catalogRevision : view.skillRevision;
          const { change, title, changes } = await bindSkillReview(get().harness, get().skills, {
            id: args.id, action: args.action, audiences: args.audiences, expectedRevision, commandId: api.callId,
          });
          return propose(api.callId, { skill: { ...change, commandId: undefined } }, title, changes, expectedRevision,
            () => applySkillReview(get().harness, get().skills, change), undo);
        }, true),
    ],
  });
}

export const createCustomizationToolsExtension = (host: CustomizationToolsHost) => defineExtension({
  name: "kulo-customization",
  tools: [
    defineTool({
      name: "kulo_customization", deferred: true,
      description:
        P.CUSTOMIZATION_TOOL_DESCRIPTION + " 关键词：客户端自改 源码提案 桌面端界面定制 构建预览验证",
      parameters: toolObj({ action: strEnum(P.WEB_CUSTOMIZATION_ACTIONS), request: optStr() }),
      execute: async (args, api, ctx) => {
        const result = await runCustomizationRequest(host, api, args,
          () => api.commit(tx => specialistSource(tx, api.conversationId, api.taskId), ctx));
        const status = "status" in result ? result.status : undefined;
        return jsonToolResult(result, { isError: status === "expired" || status === "confirmation_unavailable" });
      },
    }),
    defineJsonTool({
      name: "kulo_official_update", deferred: true, replay: "safe",
      description: "Read the current and pending Kulo version and update availability. Installation is manual. 关键词：检查官方更新 升级软件版本 安装新版本",
      parameters: toolObj({}),
      execute: async (_a, api) => {
        const { currentVersion, currentReleaseId, pendingReleaseId, officialUpdatesAvailable } =
          await (await host.service()).status(await host.caller(api));
        return { currentVersion, currentReleaseId, pendingReleaseId, officialUpdatesAvailable, status: "manual_update_required",
          message: "未下载或安装更新。请在主机上核对官方发布的版本和安装包，再由本人安装。" };
      },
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
  contextWindow?: (model: ModelRef) => number | undefined;
  audience: (api: Pick<ToolExecutionApi, "conversationId">) => P.SkillAudience | Promise<P.SkillAudience>;
  runtimeContext?: (
    api: Pick<ToolExecutionApi, "conversationId" | "env"> & Partial<Pick<ToolExecutionApi, "taskId">>, context: Context,
    requirements: { targetDevice: boolean; reactWorkspace: boolean; media: boolean; android: boolean; customization: boolean; catalogOnly?: boolean },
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

type SkillUse = { weight: number; at: number; taskId: number };
const skillUseDoc = defineDoc<{ uses: Record<string, SkillUse> }>({
  kind: "kulo.skill-usage", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ uses: {} }), checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
const HALF_LIFE = 30 * 24 * 60 * 60 * 1000;
const skillWeight = (use: SkillUse | undefined, now: number) =>
  use ? use.weight * 2 ** (-Math.max(0, now - use.at) / HALF_LIFE) : 0;

async function recordSkillRead(id: string, api: ToolExecutionApi, ctx: Context) {
  await api.commit(async tx => {
    const { uses } = await tx.doc(skillUseDoc, api.conversationId);
    const previous = uses[id], taskId = Number(api.taskId);
    if (previous?.taskId === taskId) return;
    const at = Date.now();
    uses[id] = { at, taskId, weight: 1 + skillWeight(previous, at) };
  }, ctx);
}

export function createSkillToolsExtension(opts: SkillToolsOptions) {
  const renderSkills = async (api: PromptInput, ctx: Context) => {
    if (api.agent.tools && !api.agent.tools.some(t => t.name === "kulo_skill_read")) return "";
    const audience = await opts.audience(api), rt = await skillRuntime(opts, audience, undefined, api, ctx);
    let skills = await opts.get().catalog(audience, rt);
    if (audience === "settings") {
      const chatSkills = await opts.get().catalog("chat", await skillRuntime(opts, "chat", undefined, api, ctx));
      const seen = new Set(skills.map((s) => s.id));
      skills = [...skills, ...chatSkills.filter((s) => s.id !== "diagram-design" && !seen.has(s.id))];
    }
    const window = api.agent.model && opts.contextWindow?.(api.agent.model);
    let remaining = Math.min(5_000, Math.floor((window ?? DEFAULT_CONTEXT_WINDOW) * 0.02));
    const usage = await api.read.snapshot(skillUseDoc, api.conversationId, ctx);
    const now = Date.now();
    const weight = (id: string) => skillWeight(usage?.uses[id], now);
    const rows = skills.sort((a, b) => weight(b.id) - weight(a.id)).map(({ id, name, description, version }) => {
      // A conservative byte bound includes JSON escaping and never cuts an instruction mid-sentence.
      const cost = Buffer.byteLength(',"description":' + JSON.stringify(description));
      if (cost > remaining) return JSON.stringify({ id, name, version });
      remaining -= cost;
      return JSON.stringify({ id, name, description, version });
    });
    return [
      "Available on-demand Skills (call `kulo_skill_read` when relevant; Skills grant no extra permissions, and Workers needing bundled assets/scripts must stage them via `kulo_skill_materialize` using the returned node path):",
      ...(rt?.diagnostics ?? []), ...rows,
    ].join("\n");
  };
  return Object.assign(defineExtension({
    name: "kulo-skills",
    sections: [section("kulo_skills", (api, ctx) => renderSkills(api, ctx))],
    tools: [
      defineJsonTool({
        name: "kulo_skill_read", replay: "safe",
        description: "Read a Skill's `SKILL.md` (default) or bundled reference resource within the current Agent's audience and eligibility.",
        parameters: toolObj({ id: reqStr("Exact Skill id from the catalog."), resource: optStr("Relative path in the Skill."), version: optStr() }),
      execute: async (args, api, ctx) => {
        const audience = await opts.audience(api), rt = await skillRuntime(opts, audience, args.id, api, ctx), res = args.resource ?? "SKILL.md";
        const mount = audience === "worker" ? ["kulo_skill_materialize"] : audience === "chat" && args.id === "diagram-design" ? ["kulo_ui_diagram"] : [];
        const addTools = mount.length ? await resolveDeferredAddTools(api, ctx, mount) : [];
        const ctrl = addTools.length ? { control: { addTools } } : undefined;
        const textOut = async (aud: P.SkillAudience, runtime: SkillRuntimeContext | undefined, withCtrl = false) => {
          const text = await opts.get().read(args.id, res, aud, args.version, runtime);
          await recordSkillRead(args.id, api, ctx);
          return rawToolResult({ output: [{ type: "text" as const, text }], ...(withCtrl ? ctrl : undefined) });
        };
        try {
          return await textOut(audience, rt, true);
        } catch (err) {
          if (audience === "settings" && args.id !== "diagram-design" && err instanceof SkillError && err.status === 403) {
            return await textOut("chat", await skillRuntime(opts, "chat", args.id, api, ctx));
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
  searchProjectHistory(projectId: string, query: string, context: Context, topicId: string): Promise<ProjectHistoryMatch[]>;
}

async function activeTopic(api: ToolExecutionApi, ctx: Context) {
  const main = await isMainOrchestratorApi(api, ctx);
  if (!main.allowed) return { ok: false as const, topicId: undefined };
  const topicId = main.isSettings ? settingsTopicId(Number(api.conversationId)) : main.state?.conversationToTopic?.[String(api.conversationId)];
  const deleted = !main.isSettings && Boolean(topicId && main.state?.topics?.[topicId]?.deletedAt !== undefined);
  return { ok: !deleted, topicId: deleted ? undefined : topicId };
}

export function createProjectToolsExtension(c: ProjectController) {
  type Spec = readonly [
    string, "safe" | "unsafe", string, Properties,
    (args: any, ctx: Context, topicId?: string) => Promise<unknown>,
    { addTools?: readonly string[]; requireTopic?: boolean }?,
  ];
  const specs: Spec[] = [
    ["kulo_projects", "safe", "List directory grants with their IDs (project_id), devices, paths and availability. Use `include_deleted=true` to find removed grants. 关键词：目录列表 查看目录 工作目录 授权设备",
      { include_deleted: optBool() }, (a, ctx) => c.listProjects(ctx, a.include_deleted),
      { addTools: ["kulo_project_conversations", "kulo_project_history", "kulo_project_update", "kulo_project_create"] }],
    ["kulo_project_conversations", "safe", "List conversations. Filter by legacy directory binding (`project_id` or `ordinary_only=true` for unbound), or omit both for all. Include removed records with `include_deleted=true`. 关键词：列出所有对话 话题列表 关联目录下的会话 查看已删会话",
      { project_id: optStr(), ordinary_only: optBool(), include_deleted: optBool() },
      (a, ctx) => {
        if (a.project_id && a.ordinary_only) throw new ProjectError(400, "invalid_project", "project_id 与 ordinary_only 不能同时设置。");
        return c.listProjectTopics(a.project_id ?? (a.ordinary_only ? null : undefined), ctx, a.include_deleted);
      }],
    ["kulo_project_create", "safe", "Authorize or create a work directory on user request (explicit `device_id`/`workspace_dir`, reuse `command_id`). Link folders to a topic in Topic settings. 关键词：新建目录 创建目录 授权目录 工作目录 本地工程",
      { command_id: reqStr(), name: reqStr(), device_id: reqStr(), workspace_dir: reqStr(), create_directory: optBool(), data_policy: optStr() },
      (a, ctx) => c.createProject({ commandId: a.command_id, name: a.name, deviceId: a.device_id, workspaceDir: a.workspace_dir, createDirectory: a.create_directory, dataPolicy: a.data_policy }, ctx)],
    ["kulo_project_update", "unsafe", "Update a directory grant's name, notes, device or path after settling active tasks. This affects every use of the grant. 关键词：修改名称 更新目录 备注 切换目录",
      { project_id: reqStr(), expected_revision: num(), name: optStr(), notes: optStr(), device_id: optStr(), workspace_dir: optStr(), data_policy: optStr() },
      (a, ctx) => c.patchProject(a.project_id, { expectedRevision: a.expected_revision, name: a.name, notes: a.notes, deviceId: a.device_id, workspaceDir: a.workspace_dir, dataPolicy: a.data_policy }, ctx)],
    ["kulo_project_delete", "unsafe", "Soft-delete a directory grant and its legacy conversations only on explicit request. Keep files on disk. Set `stop_tasks=true` only after consent. Never use this to unlink a folder from a topic. Use Topic settings to unlink. 关键词：删除旧目录授权及关联会话",
      { project_id: reqStr(), stop_tasks: optBool() }, (a, ctx) => c.deleteProject(a.project_id, { stopTasks: a.stop_tasks }, ctx)],
    ["kulo_project_restore", "unsafe", "Restore a removed directory grant and its hidden conversations. 关键词：恢复误删目录授权 还原已删除会话",
      { project_id: reqStr() }, (a, ctx) => c.restoreProject(a.project_id, ctx)],
    ["kulo_conversation_rename", "unsafe", "Rename the active conversation title on user request. 关键词：重命名对话 修改标题 话题改名 会话名称",
      { title: str({ minLength: 1, maxLength: 120 }) },
      async (a, ctx, topicId) => {
        const t = a.title.trim();
        if (!t) throw new ProjectError(400, "invalid_topic", "会话名称无效。");
        return c.renameProjectTopic(topicId!, t, ctx);
      }, { requireTopic: true }],
    ["kulo_conversation_move", "unsafe", "Change the legacy directory binding of a standalone conversation (`topic_id`). Omit `project_id` to clear it. Settle active tasks first. Manage topic folders in Topic settings. 关键词：移动对话 旧会话绑定目录 整理话题",
      { topic_id: reqStr(), project_id: optStr() }, (a, ctx) => c.moveProjectTopic(a.topic_id, a.project_id || null, ctx)],
    ["kulo_conversation_restore", "unsafe", "Restore a soft-deleted conversation (`topic_id`) without restarting old tasks. 关键词：恢复对话 还原话题 找回已删会话",
      { topic_id: reqStr() }, (a, ctx) => c.restoreProjectTopic(a.topic_id, ctx)],
    ["kulo_project_history", "safe", "Search other authorized legacy conversations bound to the same directory (`project_id`). 关键词：历史检索 搜索聊天记录 跨话题查找",
      { project_id: reqStr(), query: reqStr() }, (a, ctx, tid) => c.searchProjectHistory(a.project_id, a.query, ctx, tid!), { requireTopic: true }],
  ];
  return defineExtension({
    name: "kulo-projects",
    tools: specs.map(([name, replay, description, props, exec, opts]) => defineJsonTool({
      name, replay, deferred: true, description, parameters: toolObj(props),
      guard: async (api, ctx) => {
        const auth = await activeTopic(api, ctx);
        return !auth.ok || (opts?.requireTopic && !auth.topicId) ? "只有主脑可以管理目录授权和检索关联会话。" : undefined;
      },
      catchError: (e) => e instanceof ProjectError ? toolErrorResult({ error: e.message, code: e.code, details: e.details }) : undefined,
      execute: async (args, api, ctx) => withCtrl(api, ctx, opts?.addTools, await exec(args, ctx, (await activeTopic(api, ctx)).topicId)),
    })),
  });
}
