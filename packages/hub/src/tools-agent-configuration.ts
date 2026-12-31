import { createHash } from "node:crypto";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { arr, bool, num, opt, str } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import type { KuloAgentConfiguration } from "./agent-configuration.js";
import {
  defineJsonTool, jsonToolResult, optBool, optEnum, optStr, optStrArr,
  rawToolResult, reqStr, safeJsonParse, strEnum, toolObj, type JsonToolSpec, type ToolArgsOf,
} from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { KuloModelConfiguration } from "./model-configuration.js";
import { MODEL_CONFIGURATION_GUIDE } from "./prompts/surfaces.js";
import { isSafeConfigId } from "./provider-connections.js";
import type { SettingsAssistant } from "./settings-assistant.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

export interface AgentConfigurationToolsOptions {
  service: Pick<KuloAgentConfiguration, "scan" | "quickConnect" | "readGuide">;
  context: (expectedConversationId?: number) => Promise<P.SettingsAssistantContext>;
  propose?: SettingsAssistant["proposeAgentConnection"];
}

const cmdId = (callId: string) =>
  isSafeConfigId(callId) ? callId : `agent-call-${createHash("sha256").update(callId).digest("hex")}`;
const rethrowErr = (e: unknown): never => {
  throw e;
};
const rawJsonTool = <T extends object>(spec: Omit<JsonToolSpec<T>, "catchError">) =>
  defineJsonTool<T>({ ...spec, catchError: rethrowErr });

export function createAgentConfigurationToolsExtension(options: AgentConfigurationToolsOptions) {
  const scope = async (expectedConvId?: number) => {
    const cap = await options.context(expectedConvId);
    if (
      cap.module !== "workers" || cap.active !== true
      || !Number.isSafeInteger(cap.pageGeneration) || cap.pageGeneration! < 1
    ) throw new Error("请在智能体设置页面发起外部 Agent 配置。");
    return {
      clientId: cap.clientId, expectedConvId,
      guard: async () => {
        const cur = await options.context(expectedConvId);
        if (
          cur.clientId !== cap.clientId || cur.module !== "workers" || cur.active !== true
          || cur.pageGeneration !== cap.pageGeneration
          || cur.target?.kind !== cap.target?.kind || cur.target?.id !== cap.target?.id
        ) throw new Error("智能体设置页面或配置目标已切换，请重新发起操作。");
      },
    };
  };
  type Scope = Awaited<ReturnType<typeof scope>>;
  const tool = <T extends object>(
    name: string, description: string, parameters: T,
    run: (a: ToolArgsOf<T>, s: Scope, callId: string) => Promise<unknown>, replay?: "safe",
  ) => rawJsonTool<T>({
    name, description, parameters, ...(replay ? { replay } : {}),
    execute: async (a, api) => run(a, await scope(Number(api.conversationId)), api.callId),
  });
  const svc = options.service;
  return defineExtension({
    name: "kulo-agent-configuration",
    sections: [section("kulo_agent_configuration", async () => {
      await scope();
      return svc.readGuide();
    }, { tag: false })],
    tools: [
      tool(
        "kulo_agent_configuration_scan",
        "Scan online computer devices (or one `env_id`) for installed local external Agent clients "
        + "(codex, claude-code, antigravity, grok, cursor, opencode, gemini-cli, kiro, copilot, dsh) "
        + "and report which are already connected vs. ready to connect. Always call FIRST before asking questions.",
        toolObj({ env_id: optStr() }),
        ({ env_id }, s) => svc.scan(compact({ clientId: s.clientId, envId: env_id || undefined }), s.guard),
        "safe",
      ),
      tool(
        "kulo_agent_configuration_connect",
        "Propose a protocol probe, optional roundtrip (`run_test: true`; `false` saves disabled), and save after "
        + "the user confirms the target on a card. Use a detected external Agent client with native defaults "
        + "as a model connection. This does not create, assign or modify workspace members.",
        toolObj({
          client_kind: strEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS),
          env_id: str(), run_test: bool(), label: optStr(), agent_ref: optStr(),
        }),
        async (a, s, id) => {
          if (!options.propose || !s.expectedConvId) throw new Error("无用户确认入口，请在智能体设置中连接。");
          const input = compact({
            clientId: s.clientId, kind: a.client_kind, envId: a.env_id, commandId: cmdId(id),
            runTest: a.run_test, label: a.label, agentRef: a.agent_ref,
          });
          return options.propose(input.commandId, [
            `执行设备 ${input.envId} · ${input.kind}`, ...(input.agentRef ? [`实例 ${input.agentRef}`] : []),
            ...(input.label ? [`名称 ${input.label}`] : []),
            input.runTest ? "检查协议，实际调用客户端一次并保存连接，可能产生费用" : "仅检查协议，保存为停用连接",
          ], async (expectedRevision, checkAuthority) => {
            const { settings, ...result } = await svc.quickConnect(input, async () => {
              await s.guard();
              checkAuthority();
            }, { expectedRevision });
            return result;
          }, s.expectedConvId, { ...input, commandId: undefined });
        },
      ),
    ],
  });
}

export interface ModelConfigurationToolsOptions {
  service: Pick<KuloModelConfiguration, "workspace" | "prepare" | "discover" | "updateDraft">;
  lookupMetadata?: (input: {
    providerId?: string; preset?: string; api?: P.CustomProviderApi; modelIds?: string[]; forceRefresh?: boolean;
  }) => Promise<unknown>;
  calibrate?: (rawUpdates: string, title: string | undefined, commandId: string) => Promise<unknown>;
  context: () => Promise<{ clientId: string }>;
}

export function createModelConfigurationToolsExtension(options: ModelConfigurationToolsOptions) {
  const clientId = async () => (await options.context()).clientId;
  const mTool = <T extends object>(
    name: string, description: string, parameters: T,
    run: (a: ToolArgsOf<T>, callId: string) => Promise<unknown>, replay?: "safe",
  ) => rawJsonTool<T>({ name, description, parameters, ...(replay ? { replay } : {}), execute: async (a, api) => run(a, api.callId) });
  return defineExtension({
    name: "kulo-model-configuration",
    sections: [section("kulo_model_configuration", () => MODEL_CONFIGURATION_GUIDE, { tag: false })],
    tools: [
      mTool(
        "kulo_model_metadata_lookup",
        "Look up authoritative model metadata (context window, max output, modalities, legal thinking levels, "
        + "native search eligibility) from the public registry (`models.dev` + LiteLLM + `pi-ai`). "
        + "Omit `provider_id` and `model_ids` to inspect all configured connections; `force_refresh: true` refreshes online.",
        toolObj({ provider_id: optStr(), preset: optStr(), api: optEnum(P.CUSTOM_PROVIDER_APIS), model_ids: optStrArr(), force_refresh: optBool() }),
        async (a) => {
          if (!options.lookupMetadata) throw new Error("模型元数据目录当前不可用。");
          return options.lookupMetadata({
            providerId: a.provider_id, preset: a.preset, api: a.api, modelIds: a.model_ids, forceRefresh: a.force_refresh,
          });
        },
        "safe",
      ),
      mTool(
        "kulo_model_calibrate",
        "Atomically calibrate public parameters (contextWindow, maxTokens, modalities, vision, reasoning, "
        + "thinkingEnabled, thinkingLevels, thinkingLevelMap, nativeTools, name, purpose) across existing connections "
        + "after user confirmation on a single review card. Never modifies baseUrl/api/credentials. `updates_json`: JSON-encoded array string of `{ providerId, models: [{ id, patch }] }`.",
        toolObj({ updates_json: str(), title: optStr() }),
        async (a, id) => {
          if (!options.calibrate) throw new Error("批量模型校准当前不可用。");
          return options.calibrate(a.updates_json, a.title, id);
        },
      ),
      mTool(
        "kulo_model_configuration_read",
        "Read the current window's public model drafts and editable API connections (never returns secrets).",
        toolObj({}),
        async () => options.service.workspace(await clientId()),
        "safe",
      ),
      mTool(
        "kulo_model_configuration_prepare",
        "Prepare a provider configuration card for the current window using public name/base_url/api/preset "
        + "(or provider_id to edit an existing custom connection); secrets are entered on the card.",
        toolObj({ provider_id: optStr(), name: optStr(), api: optEnum(P.CUSTOM_PROVIDER_APIS), base_url: optStr(), preset: optStr() }),
        async (a) => options.service.prepare({
          clientId: await clientId(), providerId: a.provider_id, name: a.name, api: a.api, baseUrl: a.base_url, preset: a.preset,
        }),
      ),
      mTool(
        "kulo_model_configuration_discover",
        "Discover live model catalog entries for a draft (read latest expected_revision first; "
        + "pass `draft_id` when multiple drafts exist; performs no generation or paid probes).",
        toolObj({ expected_revision: num(), draft_id: optStr() }),
        async (a) => options.service.discover(await clientId(), a.expected_revision, a.draft_id),
        "safe",
      ),
      mTool(
        "kulo_model_configuration_update",
        "Update a public model draft for user review (provider_json is a JSON object string with id/name/api/baseUrl/models with no secrets; "
        + "selected_model_ids selects models to add; optional draft_id and default_model_id; does not auto-save).",
        toolObj({
          expected_revision: num(), draft_id: optStr(), provider_json: str(),
          selected_model_ids: arr(str()), default_model_id: optStr(),
        }),
        async (a) => {
          const provider = safeJsonParse<P.CustomProviderConfig>(a.provider_json, () => {
            throw new Error("供应商草稿必须为有效 JSON 对象。");
          });
          return options.service.updateDraft({
            clientId: await clientId(), draftId: a.draft_id, expectedRevision: a.expected_revision,
            provider, selectedModelIds: a.selected_model_ids, defaultModelId: a.default_model_id,
          });
        },
      ),
    ],
  });
}

const SECTION_FOLLOWUPS: Record<string, readonly string[]> = {
  current: ["kulo_settings_update", "kulo_local_model_register"],
  models: ["kulo_settings_update", "kulo_local_model_register"],
  workers: ["kulo_settings_update"],
  identity: ["kulo_settings_update"],
  connections: ["kulo_connections", "kulo_connection_use"],
  appearance: ["kulo_settings_appearance"],
  capabilities: ["kulo_capability_manage", "kulo_skill_manage"],
};

export function createGlobalSettingsToolsExtension(get: () => SettingsAssistant) {
  const gTool = <T extends object>(
    name: string, description: string, parameters: T,
    execute: JsonToolSpec<T>["execute"], replay?: "safe",
  ) => rawJsonTool<T>({ name, description, deferred: true, ...(replay ? { replay } : {}), parameters, execute });
  return defineExtension({
    name: "kulo-global-settings",
    tools: [
      gTool(
        "kulo_settings_read",
        "Read current or specified settings section (`current`, `models`, `workers`, `identity`, `machines`, "
        + "`appearance`, `capabilities`, `connections`, `permissions`, `schedules`, `archives`) "
        + "without secrets. Or use action_id (the id from a settings proposal) alone to check its outcome in this conversation. "
        + "A pending proposal is not a change. 关键词：读取设置 修改结果 查看配置 模型并发设备外观权限定时归档",
        toolObj({ section: optEnum(["current", ...P.SETTINGS_ASSISTANT_MODULES] as const), action_id: optStr() }),
        async (a, api, context) => {
          if (a.action_id !== undefined) return get().readAction(a.action_id, Number(api.conversationId));
          const value = await get().read(a.section, Number(api.conversationId));
          const followUps = SECTION_FOLLOWUPS[a.section ?? "current"];
          const addTools = followUps?.length ? await resolveDeferredAddTools(api, context, [...followUps]) : [];
          return addTools.length ? rawToolResult(jsonToolResult(value, { control: { addTools } })) : value;
        },
        "safe",
      ),
      gTool(
        "kulo_settings_update",
        "Propose allowlisted settings changes after reading settings. A card requests approval. The desktop may require local confirmation. Check the result with kulo_settings_read(action_id). Allowed sections are model, executor and presentation. "
        + "Encode changes as a JSON object string. This excludes credentials, "
        + "URLs, and Identity files. "
        + "关键词：修改设置 调整并发上限 切换默认模型 改名 自动归档",
        toolObj({ block: strEnum(["model", "executor", "presentation"]), changes: str({ minLength: 1, maxLength: 8000, description: "JSON-encoded nonempty object of allowed fields and scalar values." }), title: str() }),
        async (a, api) => get().update(a.block, a.changes, a.title, api.callId, Number(api.conversationId)),
      ),
      gTool(
        "kulo_local_model_register",
        "Request user approval to discover and register a keyless self-hosted local/LAN OpenAI-compatible chat model provider "
        + "(`openai-completions` or `openai-responses` on loopback/private LAN/Tailscale hosts only, e.g. "
        + "`http://192.168.1.50:8000/v1`, Ollama, vLLM, llama-server, oMLX). Live-discovers from `/models` "
        + "(or verifies `model_ids`) without API keys; never use for cloud APIs requiring secrets. "
        + "关键词：注册本地模型 接入局域网模型 免密OpenAI兼容接口 Ollama vLLM llama-server oMLX 自建推理服务",
        toolObj({
          name: reqStr("Display name for the local/LAN provider."),
          base_url: reqStr("Private local/LAN HTTP(S) OpenAI-compatible base URL."),
          api: optEnum(["openai-completions", "openai-responses"]),
          provider_id: optStr("Optional existing custom provider ID (`api-...`) to update."),
          model_ids: opt(arr(reqStr("Optional explicit chat model IDs."))),
          set_default_model_id: optStr("Optional chat model ID to set as default."),
          verify_model_id: optStr("Optional chat model ID to live-probe."),
        }),
        async (a, api, context) => get().registerLocalModel({
          name: a.name, baseUrl: a.base_url, api: a.api, providerId: a.provider_id, modelIds: a.model_ids,
          setDefaultModelId: a.set_default_model_id, verifyModelId: a.verify_model_id, commandId: api.callId,
        }, Number(api.conversationId), context.abortSignal),
      ),
      gTool(
        "kulo_settings_appearance",
        "Switch display mode (`system`/`light`/`dark`) on the connected browser immediately. "
        + "关键词：切换外观 深色模式 浅色模式 夜间主题 暗黑明暗跟随系统",
        toolObj({ mode: strEnum(["system", "light", "dark"]) }),
        async (a, api) => get().clientAction("appearance", { appearance: a.mode }, api.callId, Number(api.conversationId)),
      ),
      gTool(
        "kulo_settings_navigate",
        "Navigate to a target settings page or open its add-connection, subscription sign-in, Identity editor, "
        + "device join, or memory setup flow (secrets are entered only in dedicated UI forms). "
        + "关键词：打开设置页面 跳转配置 添加API密钥 登录订阅 配置记忆 接入设备",
        toolObj({ module: strEnum(P.SETTINGS_ASSISTANT_MODULES), intent: optEnum(P.SETTINGS_ASSISTANT_INTENTS) }),
        async (a, api) => get().clientAction("navigate", { module: a.module, intent: a.intent }, api.callId, Number(api.conversationId)),
      ),
    ],
  });
}
