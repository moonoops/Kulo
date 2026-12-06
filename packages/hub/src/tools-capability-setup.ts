import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineExtension, section, type Harness } from "@earendil-works/pi-durable";
import { arr, oneOf, opt, str, type Properties } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import {
  defineJsonTool, jsonToolResult, optBool, optNum, optStr, optStrArr,
  rawToolResult, reqStr, strEnum, toolObj,
} from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { kset } from "./capability-helpers.js";
import type { KuloCapabilities } from "./capabilities.js";
import type { KuloImageConfiguration } from "./image-configuration.js";
import type { KuloMediaJobs } from "./media-jobs.js";
import {
  SettingsAssistantDoc, type SettingsAssistant, type WorkspaceUndoSupport,
} from "./settings-assistant.js";
import type { KuloSkills } from "./skills.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

interface SetupHost {
  harness: Harness; capabilities: KuloCapabilities; imageConfiguration: KuloImageConfiguration;
  skills: KuloSkills; mediaJobs: KuloMediaJobs; settingsAssistant: SettingsAssistant;
  projects: { list(): Promise<P.ProjectView[]> }; envManager: { listEnvs(): P.EnvNodeDescriptor[] };
  getCapabilitiesSnapshot(clientId?: string): Promise<P.CapabilitiesWorkspaceSnapshot>;
  listProviders(): Promise<P.ProviderCatalogItem[]>;
}

const CFG_KEYS = kset("id name adapter baseUrl modelId browserEnvId profileRef credentialProviderId enabled isDefault allowTaskGeneration maxOutputs imageProfile defaults routing customAdapter");
const CUSTOM_IMG = {
  adapter: "custom-image",
  imageProfile: {
    formats: ["png"], supportsEdit: false, maxReferences: 0,
    parameters: [{ key: "steps", label: "Steps", type: "number", minimum: 1, maximum: 100, default: 20 }],
  },
  defaults: { format: "png", count: 1, custom: { steps: 20 } },
  customAdapter: {
    auth: { type: "bearer" },
    generate: {
      path: "images/generations",
      body: { model: "{{model}}", prompt: "{{prompt}}", steps: "{{parameters.custom.steps}}" },
    },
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
  { id: "flow-browser", modelId: "auto", input: "text", output: "subscription web video", billing: "Flow membership credits only" },
];
const LABELS = { remove: "移除能力", check: "检查能力连接", enable: "启用能力", disable: "停用能力" } as const;
const prefs = ({ name, enabled, allowTaskGeneration, maxOutputs }: P.CapabilityRecord) =>
  ({ name, enabled, allowTaskGeneration, maxOutputs });
const defMap = (caps: P.CapabilityRecord[]) =>
  Object.fromEntries([...caps].sort((a, b) => a.id.localeCompare(b.id)).map((c) => [c.id, c.isDefault]));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function withDef(
  api: Parameters<typeof resolveDeferredAddTools<Context>>[0], c: Context, names: readonly string[], val: unknown,
) {
  const addTools = await resolveDeferredAddTools(api, c, names);
  return rawToolResult(jsonToolResult(val, addTools.length ? { control: { addTools } } : undefined));
}

export function createCapabilitySetupExtension(get: () => SetupHost) {
  const ctx = () => get().settingsAssistant.capabilityContext();
  const snapDoc = () => get().harness.snapshot(SettingsAssistantDoc, BACKGROUND_CONTEXT);
  const memUndo = async (id: string) => (await snapDoc())?.actions.find((a) => a.view.id === id)?.workspaceUndoBefore;
  const obs = async () => (await snapDoc())?.observedWorkspace
    ?? (() => { throw new Error("请先读取能力与技能目录再修改。"); })();
  const act = (...args: Parameters<SettingsAssistant["workspaceAction"]>) =>
    get().settingsAssistant.workspaceAction(...args);

  const capUndo = async (id: string, expRev: number, cmdId: string): Promise<WorkspaceUndoSupport> => {
    const [mem, snap] = await Promise.all([memUndo(cmdId), get().capabilities.snapshot()]);
    const cap = snap.capabilities.find((c) => c.id === id), keep = mem?.kind === "capability" && mem.capability.id === id;
    if (!keep && (!cap || cap.revision !== expRev)) throw new Error("能力已更新，请重新读取后修改。");
    return {
      before: keep ? mem : {
        kind: "capability", defaults: defMap(snap.capabilities),
        capability: {
          id, revision: cap!.revision, connectionId: cap!.connectionId, modelId: cap!.modelId,
          kind: cap!.kind, isDefault: cap!.isDefault, ...prefs(cap!),
        },
      },
      complete: async (before, value) => {
        if (before.kind !== "capability" || !isRecord(value)) return undefined;
        const ret = ("capability" in value ? value.capability : value) as P.CapabilityRecord;
        const cur = await get().capabilities.snapshot(), saved = cur.capabilities.find((c) => c.id === before.capability.id);
        const orig = prefs(before.capability as P.CapabilityRecord);
        if (!saved || ret.id !== saved.id || saved.revision !== ret.revision || saved.revision !== before.capability.revision + 1
          || saved.connectionId !== before.capability.connectionId || saved.modelId !== before.capability.modelId
          || !same(defMap(cur.capabilities), before.defaults) || same(prefs(saved), orig)) return undefined;
        return {
          kind: "capability-restore", id: saved.id, commandId: "", expectedRevision: saved.revision,
          expectedWorkspaceRevision: cur.revision, connectionId: saved.connectionId, modelId: saved.modelId, values: orig,
        };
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
      before: keep ? mem : {
        kind: "skill", id, enabled: sk!.enabled, version: sk!.version,
        audiences: [...sk!.audiences], catalogRevision: snap.revision,
      },
      complete: async (before, value) => {
        if (before.kind !== "skill" || !isRecord(value) || value.revision !== before.catalogRevision + 1) return undefined;
        const cur = await get().skills.snapshot(), saved = cur.skills.find((s) => s.id === before.id);
        if (!saved || cur.revision !== value.revision || saved.version !== before.version
          || !same(saved.audiences, before.audiences) || saved.enabled === before.enabled) return undefined;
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
          try { baseUrl = P.resolveVertexImageBaseUrl(baseUrl, p); } catch { /* keep */ }
        }
        return { id: p.id, name: p.name, baseUrl, api: p.api };
      });
    return {
      ...snap, imagePresets: P.IMAGE_MODEL_PRESETS, customImageInterface: CUSTOM_IMG,
      recoveryConnections, credentialProviders, adapters: ADAPTERS,
      devices: h.envManager.listEnvs().map(({ id, name, online, capabilities }) => ({ id, name, online, capabilities })),
      projects: (await h.projects.list())
        .map(({ id, name, deviceId, workspaceDir, availability }) => ({ id, name, deviceId, workspaceDir, availability })),
    };
  };

  const tool = <Props extends Properties>(
    name: string, description: string, props: Props,
    execute: (args: any, api: any, c: Context) => Promise<unknown>, deferred = false,
  ) => defineJsonTool({ name, description, replay: "safe", ...(deferred ? { deferred: true } : {}), parameters: toolObj(props), execute });

  return defineExtension({
    name: "kulo-capability-setup",
    sections: [section("kulo_capability_setup", async () => { await ctx(); return get().skills.readSystemGuide("capability-setup"); }, { tag: false })],
    tools: [
      tool("kulo_capabilities_read",
        "Read capabilities, connections, Skills, inputs, devices, projects, and `credentialProviders`.", {},
        async (_a, api, c) => withDef(api, c, [
          "kulo_capability_manage", "kulo_capability_input", "kulo_skill_manage",
          "kulo_image_models_discover", "kulo_image_models_import", "kulo_image_routing",
        ], await readCatalog())),
      tool("kulo_capability_configure",
        "Add/update a media capability (`config` JSON, never raw keys; pass same-origin `credentialProviderId` or `null`).",
        { config: reqStr() },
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
      tool("kulo_image_models_discover",
        "Discover candidate image models from reusable API connections. 关键词：探测图像模型 发现画图模型列表",
        { provider_ids: optStrArr() },
        async ({ provider_ids }, api, c) => withDef(api, c, ["kulo_image_models_import"], await get().imageConfiguration.discover((await ctx()).clientId, provider_ids)), true),
      tool("kulo_image_models_import",
        "Import selected candidate image models. 关键词：导入生图模型 添加选中图片模型",
        { discovery_id: reqStr(), candidate_ids: arr(str()), allow_task_generation: optBool() },
        async ({ discovery_id, candidate_ids, allow_task_generation }, api) => {
          const client = await ctx();
          return act(api.callId, "添加图像模型", candidate_ids, () => get().imageConfiguration.importModels({
            clientId: client.clientId, discoveryId: discovery_id, candidateIds: candidate_ids,
            commandId: api.callId, allowTaskGeneration: allow_task_generation,
          }));
        }, true),
      tool("kulo_image_draft",
        "Update, save, or discard the shared UI image configuration draft.",
        { action: strEnum(["update", "save", "discard"]), config: optStr(), expected_revision: optNum() },
        async ({ action, config, expected_revision }, api) => {
          const client = await ctx(), h = get();
          const expectedRevision = expected_revision ?? (await obs()).imageDraftRevision ?? 0;
          if (action === "update") {
            if (!config || config.length > 48_000) throw new Error("请提供有效的图像配置草稿。");
            const draft = await h.imageConfiguration.updateDraft({
              clientId: client.clientId, config: JSON.parse(config) as P.ImageCapabilityConfiguration, expectedRevision,
            });
            await h.harness.commit(async (tx) => {
              const st = await tx.doc(SettingsAssistantDoc);
              if (st.observedWorkspace) st.observedWorkspace.imageDraftRevision = draft.revision;
            }, BACKGROUND_CONTEXT);
            return draft;
          }
          if (action === "discard") { await h.imageConfiguration.discardDraft(client.clientId, expectedRevision); return { discarded: true }; }
          return act(api.callId, "保存图像配置", [], () => h.imageConfiguration.saveDraft({ clientId: client.clientId, expectedRevision, commandId: api.callId }));
        }),
      tool("kulo_image_routing",
        "Configure automatic multi-model image routing rules. 关键词：图像路由规则 多模型选型偏好",
        { settings: reqStr() },
        async ({ settings }, api) => {
          await ctx();
          if (settings.length > 16_000) throw new Error("图像调用规则过长。");
          const view = await obs();
          return act(api.callId, "修改图像调用规则", [], () => get().capabilities.configureRouting({
            settings: JSON.parse(settings) as P.ImageRoutingSettings,
            expectedRevision: view.capabilityRevision, commandId: api.callId,
          }));
        }, true),
      tool("kulo_capability_manage",
        "Check, enable, disable, or propose removing a capability. 关键词：启用停用删除生图能力 测试连接",
        { id: reqStr(), action: strEnum(["check", "enable", "disable", "remove"]) },
        async ({ id, action }, api) => {
          const client = await ctx(), rev = (await obs()).capabilities[id];
          if (rev === undefined) throw new Error("请先读取目标能力。");
          const undo = action === "enable" || action === "disable" ? await capUndo(id, rev, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "capability" ? undo.before.capability.revision : rev;
          return act(api.callId, LABELS[action as keyof typeof LABELS], [id],
            () => action === "check" ? get().capabilities.check(id, client.clientId)
              : get().capabilities.setEnabled(id, action === "enable", expectedRevision, api.callId),
            action === "remove" ? { kind: "capability-remove", id, expectedRevision: rev, commandId: api.callId } : undefined, undo);
        }, true),
      tool("kulo_capability_input",
        "Request in-chat `secret` or `browser` Flow input. 关键词：输入能力密钥 登录Flow浏览器",
        { id: reqStr(), kind: strEnum(["secret", "browser"]) },
        async ({ id, kind }) => get().capabilities.requestInput(id, kind, (await ctx()).clientId), true),
      tool("kulo_skill_manage",
        "Manage Skills (`import`, `enable`, `disable`, `update`, `rollback`, `remove`). 关键词：导入管理技能 启用停用删除Skill",
        { action: strEnum(["import", "enable", "disable", "update", "rollback", "remove"]), id: optStr(), source: optStr(), audiences: opt(arr(oneOf(["settings", "chat", "worker"]))) },
        async (args, api) => {
          await ctx();
          const view = await obs();
          const undo = (args.action === "enable" || args.action === "disable") && args.id && args.audiences === undefined
            ? await skillUndo(args.id, view.skillRevision, api.callId) : undefined;
          const expectedRevision = undo?.before.kind === "skill" ? undo.before.catalogRevision : view.skillRevision;
          return act(api.callId, "管理 Skill", [args.action, args.id ?? "导入 Skill"],
            () => get().skills.manage({ ...args, audiences: args.audiences as P.SkillAudience[] | undefined, expectedRevision, commandId: api.callId }),
            args.action === "remove" && args.id ? { kind: "skill-remove", id: args.id, expectedRevision: view.skillRevision, commandId: api.callId } : undefined, undo);
        }, true),
    ],
  });
}
