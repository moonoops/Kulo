import { createHash } from "node:crypto";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, bool, num, oneOf, opt, str } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import type { AgentConfigurationPatch, KuloAgentConfiguration } from "./agent-configuration.js";
import {
  jsonToolResult, optBool, optEnum, optStr, optStrArr,
  reqStr, safeJsonParse, strEnum, toolObj, type ToolArgsOf,
} from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { KuloModelConfiguration } from "./model-configuration.js";
import { MODEL_CONFIGURATION_GUIDE } from "./prompts/surfaces.js";
import { isSafeConfigId } from "./provider-connections.js";
import type { SettingsAssistant } from "./settings-assistant.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

export interface AgentConfigurationToolsOptions {
  service: Pick<
    KuloAgentConfiguration,
    "workspace" | "scan" | "quickConnect" | "prepare" | "updateDraft" | "detect"
    | "probe" | "authenticate" | "verify" | "save" | "remove" | "discard" | "readGuide"
  >;
  context: (expectedConversationId?: number) => Promise<P.SettingsAssistantContext>;
}

const cmdId = (callId: string) =>
  isSafeConfigId(callId) ? callId : `agent-call-${createHash("sha256").update(callId).digest("hex")}`;

const AGENT_FIELDS = {
  label: optStr(), when_to_use: optStr(), prompt: optStr(), model_id: optStr(),
  thinking_level: optStr(), allow_subagents: optBool(), executable: optStr(),
  agent_ref: optStr(), cdp_url: optStr(), experimental: optBool(),
  default_for: opt(arr(oneOf(P.AGENT_TASK_KINDS), { maxItems: P.AGENT_TASK_KINDS.length })),
  project_ids: opt(arr(str(), { maxItems: 200 })),
};

const mapPatch = (a: Record<string, unknown>, fillDefault: boolean): AgentConfigurationPatch => compact({
  label: a.label, whenToUse: a.when_to_use, prompt: a.prompt, modelId: a.model_id,
  thinkingLevel: a.thinking_level, allowSubagents: a.allow_subagents, executable: a.executable,
  agentRef: a.agent_ref, cdpUrl: a.cdp_url, experimental: a.experimental, kind: a.client_kind, envId: a.env_id,
  dispatchPolicy: a.default_for !== undefined || a.project_ids !== undefined
    ? compact({
      defaultFor: (a.default_for ?? (fillDefault ? [] : undefined)) as P.AgentDispatchPolicy["defaultFor"],
      projectIds: a.project_ids as string[] | undefined,
    })
    : undefined,
}) as AgentConfigurationPatch;

export function createAgentConfigurationToolsExtension(options: AgentConfigurationToolsOptions) {
  const scope = async (expectedConvId?: number) => {
    const cap = await options.context(expectedConvId);
    if (
      cap.module !== "workers" || cap.active !== true
      || !Number.isSafeInteger(cap.pageGeneration) || cap.pageGeneration! < 1
    ) {
      throw new Error("请在智能体设置页面发起外部 Agent 配置。");
    }
    return {
      clientId: cap.clientId,
      guard: async () => {
        const cur = await options.context(expectedConvId);
        if (
          cur.clientId !== cap.clientId || cur.module !== "workers" || cur.active !== true
          || cur.pageGeneration !== cap.pageGeneration
          || cur.target?.kind !== cap.target?.kind || cur.target?.id !== cap.target?.id
        ) {
          throw new Error("智能体设置页面或配置目标已切换，请重新发起操作。");
        }
      },
    };
  };
  type Scope = Awaited<ReturnType<typeof scope>>;
  const tool = <T extends object>(
    name: string, description: string, parameters: T,
    run: (a: ToolArgsOf<T>, s: Scope, callId: string) => Promise<unknown>, replay?: "safe",
  ) => defineTool<T>({
    name, description, parameters, ...(replay ? { replay } : {}),
    execute: async (a, api) => jsonToolResult(await run(a, await scope(Number(api.conversationId)), api.callId)),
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
        "One-step protocol probe, optional minimal roundtrip verification (`run_test: true` only with user consent; "
        + "`false` saves disabled), and save for a detected external Agent client using native defaults "
        + "(explicit-naming-only dispatch unless specified). Call directly after user confirms scanned client(s).",
        toolObj({
          client_kind: strEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS),
          env_id: str(), run_test: bool(), ...AGENT_FIELDS,
        }),
        (a, s, id) => svc.quickConnect({
          ...mapPatch(a, true), clientId: s.clientId, kind: a.client_kind,
          envId: a.env_id, commandId: cmdId(id), runTest: a.run_test,
        } as P.ExternalAgentQuickConnectRequest & { clientId: string }, s.guard),
      ),
      tool(
        "kulo_agent_configuration_read",
        "Read the current window's external Agent draft, connected devices, projects, and saved dispatch scopes; "
        + "pass optional `client_kind` to read that client's local integration guide (Agents page only; no credentials).",
        toolObj({ client_kind: optEnum(P.EXTERNAL_AGENT_KINDS) }),
        async ({ client_kind }, s) => {
          const ws = await svc.workspace(s.clientId, s.guard);
          return client_kind ? { ...ws, guide: await svc.readGuide(client_kind) } : ws;
        },
        "safe",
      ),
      tool(
        "kulo_agent_configuration_prepare",
        "Create or resume the current window's external Agent draft on a connected computer (`env_id`); "
        + "pass `agent_id` when editing a saved external Agent.",
        toolObj({
          client_kind: strEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS),
          env_id: str(), agent_id: optStr(),
        }),
        (a, s, id) => svc.prepare({
          clientId: s.clientId, kind: a.client_kind, envId: a.env_id,
          agentId: a.agent_id || undefined, commandId: cmdId(id),
        }, s.guard),
      ),
      tool(
        "kulo_agent_configuration_update",
        "Update an external Agent draft's label, instructions, default dispatch scope (`default_for: []` = explicit "
        + "naming only; `project_ids: []` = all projects & ungrouped tasks on bound device), optional `model_id`/"
        + "`thinking_level` (empty/`auto` = native default), and `allow_subagents` (no secrets or arbitrary commands).",
        toolObj({
          expected_revision: num(),
          client_kind: optEnum(P.ASSISTANT_CONFIGURABLE_EXTERNAL_AGENT_KINDS),
          env_id: optStr(), ...AGENT_FIELDS,
        }),
        (a, s) => svc.updateDraft({
          clientId: s.clientId, expectedRevision: a.expected_revision, patch: mapPatch(a, false),
        }, s.guard),
      ),
      tool(
        "kulo_agent_configuration_detect",
        "Detect external client installation, version, and public auth status on the bound device "
        + "after reading the latest draft revision (runs no generation).",
        toolObj({ expected_revision: num() }),
        ({ expected_revision }, s) => svc.detect(s.clientId, expected_revision, s.guard),
        "safe",
      ),
      tool(
        "kulo_agent_configuration_probe",
        "Probe native protocol handshake and declared capabilities without sending a model generation request "
        + "(protocol success does not prove roundtrip execution).",
        toolObj({ expected_revision: num() }),
        ({ expected_revision }, s) => svc.probe(s.clientId, expected_revision, s.guard),
      ),
      tool(
        "kulo_agent_configuration_authenticate",
        "Return device-side native sign-in instructions for the selected client without reading or modifying credentials.",
        toolObj({}),
        (_a, s) => svc.authenticate(s.clientId, s.guard),
      ),
      tool(
        "kulo_agent_configuration_verify",
        "With explicit user consent (`run_test: true`), run one minimal live roundtrip nonce check "
        + "(may consume client quota; verifies message I/O only, not individual native tools).",
        toolObj({ expected_revision: num(), run_test: bool() }),
        ({ expected_revision, run_test }, s, id) => {
          if (!run_test) throw new Error("真实收发测试需要用户明确同意；只检查协议请使用 probe。");
          return svc.verify({
            clientId: s.clientId, expectedRevision: expected_revision, commandId: cmdId(id), runTest: true,
          }, s.guard);
        },
      ),
      tool(
        "kulo_agent_configuration_save",
        "Save a detected and protocol-probed external Agent (enabled by default only for roundtrip-verified "
        + "supported drivers; protocol-only or experimental configs save disabled).",
        toolObj({ expected_revision: num() }),
        ({ expected_revision }, s, id) => svc.save({
          clientId: s.clientId, expectedRevision: expected_revision, commandId: cmdId(id),
        }, s.guard),
      ),
      tool(
        "kulo_agent_configuration_remove",
        "Remove a saved external Agent entry on explicit user request (`expected_revision` from `roles` block; "
        + "leaves native client, sessions, and accounts untouched).",
        toolObj({ agent_id: str(), expected_revision: num() }),
        ({ agent_id, expected_revision }, s, id) => svc.remove({
          clientId: s.clientId, agentId: agent_id, expectedRevision: expected_revision, commandId: cmdId(id),
        }, s.guard),
      ),
      tool(
        "kulo_agent_configuration_cancel",
        "Discard the current window's external Agent configuration draft.",
        toolObj({ expected_revision: num() }),
        async ({ expected_revision }, s) => {
          await svc.discard(s.clientId, expected_revision, s.guard);
          return { discarded: true };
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
  ) => defineTool<T>({
    name, description, parameters, ...(replay ? { replay } : {}),
    execute: async (a, api) => jsonToolResult(await run(a, api.callId)),
  });
  return defineExtension({
    name: "kulo-model-configuration",
    sections: [section("kulo_model_configuration", () => MODEL_CONFIGURATION_GUIDE, { tag: false })],
    tools: [
      mTool(
        "kulo_model_metadata_lookup",
        "Look up authoritative model metadata (context window, max output, modalities, legal thinking levels, "
        + "native search eligibility) from the public registry (`models.dev` + LiteLLM + `pi-ai`). "
        + "Omit `provider_id` and `model_ids` to inspect all configured connections; `force_refresh: true` refreshes online.",
        toolObj({
          provider_id: optStr(), preset: optStr(), api: optEnum(P.CUSTOM_PROVIDER_APIS),
          model_ids: optStrArr(), force_refresh: optBool(),
        }),
        async (a) => {
          if (!options.lookupMetadata) throw new Error("模型元数据目录当前不可用。");
          return options.lookupMetadata({
            providerId: a.provider_id, preset: a.preset, api: a.api,
            modelIds: a.model_ids, forceRefresh: a.force_refresh,
          });
        },
        "safe",
      ),
      mTool(
        "kulo_model_calibrate",
        "Atomically calibrate public parameters (contextWindow, maxTokens, modalities, vision, reasoning, "
        + "thinkingEnabled, thinkingLevels, thinkingLevelMap, nativeTools, name, purpose) across existing connections "
        + "with an undoable receipt card. Never modifies baseUrl/api/credentials. `updates_json`: JSON array of `{ providerId, models: [{ id, patch }] }`.",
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
        toolObj({
          provider_id: optStr(), name: optStr(), api: optEnum(P.CUSTOM_PROVIDER_APIS),
          base_url: optStr(), preset: optStr(),
        }),
        async (a) => options.service.prepare({
          clientId: await clientId(), providerId: a.provider_id, name: a.name,
          api: a.api, baseUrl: a.base_url, preset: a.preset,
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
        "Update a public model draft for user review (provider_json holds id/name/api/baseUrl/models with no secrets; "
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
  current: ["kulo_settings_update", "kulo_local_model_register", "kulo_memory_service_read"],
  models: ["kulo_settings_update", "kulo_local_model_register"],
  workers: ["kulo_settings_update"],
  identity: ["kulo_settings_update", "kulo_memory_service_read"],
  connections: ["kulo_connections", "kulo_connection_use"],
  appearance: ["kulo_settings_appearance"],
  extensions: ["kulo_extension_manage"],
  capabilities: ["kulo_capability_manage", "kulo_skill_manage"],
};

export function createGlobalSettingsToolsExtension(get: () => SettingsAssistant) {
  return defineExtension({
    name: "kulo-global-settings",
    tools: [
      defineTool({
        name: "kulo_settings_read", deferred: true, replay: "safe",
        description:
          "Read current or specified settings section (`current`, `models`, `workers`, `identity`, `machines`, "
          + "`appearance`, `capabilities`, `extensions`, `connections`, `permissions`, `schedules`, `archives`) "
          + "without secrets. 关键词：读取设置 查看配置 模型并发设备外观权限定时归档扩展",
        parameters: toolObj({ section: optEnum(["current", ...P.SETTINGS_ASSISTANT_MODULES, "extensions"] as const) }),
        execute: async (a, api, context) => {
          const value = await get().read(a.section, Number(api.conversationId));
          const followUps = SECTION_FOLLOWUPS[a.section ?? "current"];
          const addTools = followUps?.length ? await resolveDeferredAddTools(api, context, [...followUps]) : [];
          return jsonToolResult(value, addTools.length ? { control: { addTools } } : undefined);
        },
      }),
      defineTool({
        name: "kulo_settings_update", deferred: true,
        description:
          "Apply allowlisted settings changes immediately (`block` in `model`/`executor`/`presentation`/`roles`; "
          + "`changes` JSON object using `roleId.field` for `roles`; read settings first; excludes credentials, "
          + "URLs, and Identity files—use `kulo_memory_service_*` for Hindsight setup and memory toggles). "
          + "关键词：修改设置 调整并发子智能体上限 切换默认模型 改名 角色配置 自动归档",
        parameters: toolObj({ block: strEnum(["model", "executor", "presentation", "roles"]), changes: str(), title: str() }),
        execute: async (a, api) =>
          jsonToolResult(await get().update(a.block, a.changes, a.title, api.callId, Number(api.conversationId))),
      }),
      defineTool({
        name: "kulo_local_model_register", deferred: true,
        description:
          "Register or update a keyless self-hosted local/LAN OpenAI-compatible chat model provider "
          + "(`openai-completions` or `openai-responses` on loopback/private LAN/Tailscale hosts only, e.g. "
          + "`http://192.168.1.50:8000/v1`, Ollama, vLLM, llama-server, oMLX). Live-discovers from `/models` "
          + "(or verifies `model_ids`) without API keys; never use for cloud APIs requiring secrets. "
          + "关键词：注册本地模型 接入局域网模型 免密OpenAI兼容接口 Ollama vLLM llama-server oMLX 自建推理服务",
        parameters: toolObj({
          name: reqStr("Display name for the local/LAN provider."),
          base_url: reqStr("Private local/LAN HTTP(S) OpenAI-compatible base URL."),
          api: optEnum(["openai-completions", "openai-responses"]),
          provider_id: optStr("Optional existing custom provider ID (`api-...`) to update."),
          model_ids: opt(arr(reqStr("Optional explicit chat model IDs."))),
          set_default_model_id: optStr("Optional chat model ID to set as default."),
          verify_model_id: optStr("Optional chat model ID to live-probe."),
        }),
        execute: async (a, api, context) => jsonToolResult(await get().registerLocalModel({
          name: a.name, baseUrl: a.base_url, api: a.api, providerId: a.provider_id, modelIds: a.model_ids,
          setDefaultModelId: a.set_default_model_id, verifyModelId: a.verify_model_id, commandId: api.callId,
        }, Number(api.conversationId), context.abortSignal)),
      }),
      defineTool({
        name: "kulo_settings_appearance", deferred: true,
        description:
          "Switch display mode (`system`/`light`/`dark`) on the connected browser immediately. "
          + "关键词：切换外观 深色模式 浅色模式 夜间主题 暗黑明暗跟随系统",
        parameters: toolObj({ mode: strEnum(["system", "light", "dark"]) }),
        execute: async (a, api) =>
          jsonToolResult(await get().clientAction("appearance", { appearance: a.mode }, api.callId, Number(api.conversationId))),
      }),
      defineTool({
        name: "kulo_settings_navigate", deferred: true,
        description:
          "Navigate to a target settings page or open its add-connection, subscription sign-in, Identity editor, "
          + "device join, or memory setup flow (secrets are entered only in dedicated UI forms). "
          + "关键词：打开设置页面 跳转配置 添加API密钥 登录订阅 配置记忆 接入设备",
        parameters: toolObj({
          module: strEnum(P.SETTINGS_ASSISTANT_MODULES),
          intent: optEnum(P.SETTINGS_ASSISTANT_INTENTS),
        }),
        execute: async (a, api) =>
          jsonToolResult(await get().clientAction("navigate", { module: a.module, intent: a.intent }, api.callId, Number(api.conversationId))),
      }),
    ],
  });
}
