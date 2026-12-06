import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, opt, str } from "@earendil-works/pi-schema";
import { SETTINGS_ASSISTANT_INTENTS, SETTINGS_ASSISTANT_MODULES } from "@kulo/protocol";
import { jsonToolResult, optEnum, optStr, reqStr, strEnum, toolObj } from "./core/tool-helpers.js";
import type { SettingsAssistant } from "./settings-assistant.js";
import { resolveDeferredAddTools } from "./tool-surface.js";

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
        name: "kulo_settings_read",
        description: "Read current or specified settings section (`current`, `models`, `workers`, `identity`, `machines`, `appearance`, `capabilities`, `extensions`, `connections`, `permissions`, `schedules`, `archives`) without secrets. 关键词：读取设置 查看配置 模型并发设备外观权限定时归档扩展",
        parameters: toolObj({ section: optEnum(["current", ...SETTINGS_ASSISTANT_MODULES, "extensions"] as const) }),
        deferred: true, replay: "safe",
        execute: async (a, api, context) => {
          const value = await get().read(a.section, Number(api.conversationId));
          const followUps = SECTION_FOLLOWUPS[a.section ?? "current"];
          const addTools = followUps?.length ? await resolveDeferredAddTools(api, context, [...followUps]) : [];
          return jsonToolResult(value, addTools.length ? { control: { addTools } } : undefined);
        },
      }),
      defineTool({
        name: "kulo_settings_update",
        description: "Apply allowlisted settings changes immediately (`block` in `model`/`executor`/`presentation`/`roles`; `changes` JSON object using `roleId.field` for `roles`; read settings first; excludes credentials, URLs, and Identity files—use `kulo_memory_service_read` / `kulo_memory_service_prepare` for Hindsight setup and memory enable/disable toggles). 关键词：修改设置 调整并发子智能体上限 切换默认模型 改名 角色配置 自动归档",
        parameters: toolObj({ block: strEnum(["model", "executor", "presentation", "roles"]), changes: str(), title: str() }),
        deferred: true,
        execute: async (a, api) => jsonToolResult(await get().update(a.block, a.changes, a.title, api.callId, Number(api.conversationId))),
      }),
      defineTool({
        name: "kulo_local_model_register",
        description: "Register or update a keyless self-hosted local/LAN OpenAI-compatible chat model provider (`openai-completions` or `openai-responses` on loopback or private LAN/Tailscale hosts only, e.g. `http://192.168.1.50:8000/v1`, Ollama, vLLM, llama-server, oMLX). Live-discovers chat models from `/models` (or verifies explicit `model_ids` via probe) and saves directly without API keys. Never use for public cloud APIs or endpoints requiring secrets (use `kulo_settings_navigate(module='models', intent='add-api')` instead). 关键词：注册本地模型 接入局域网模型 免密OpenAI兼容接口 Ollama vLLM llama-server oMLX 自建推理服务",
        parameters: toolObj({
          name: reqStr("Display name for the local/LAN provider (e.g. 'Local GPU Server')."),
          base_url: reqStr("Private local/LAN HTTP(S) OpenAI-compatible base URL (e.g. 'http://192.168.1.50:8000/v1')."),
          api: optEnum(["openai-completions", "openai-responses"]),
          provider_id: optStr("Optional existing custom provider ID (`api-...`) to update."),
          model_ids: opt(arr(reqStr("Optional explicit chat model IDs when `/models` does not list them or to select specific IDs."))),
          set_default_model_id: optStr("Optional chat model ID to also set as the default conversation model."),
          verify_model_id: optStr("Optional chat model ID to live-probe with a short text call."),
        }),
        deferred: true,
        execute: async (a, api, context) => jsonToolResult(await get().registerLocalModel({
          name: a.name, baseUrl: a.base_url, api: a.api, providerId: a.provider_id, modelIds: a.model_ids,
          setDefaultModelId: a.set_default_model_id, verifyModelId: a.verify_model_id, commandId: api.callId,
        }, Number(api.conversationId), context.abortSignal)),
      }),
      defineTool({
        name: "kulo_settings_appearance",
        description: "Switch display mode (`system`/`light`/`dark`) on the connected browser immediately. 关键词：切换外观 深色模式 浅色模式 夜间主题 暗黑明暗跟随系统",
        parameters: toolObj({ mode: strEnum(["system", "light", "dark"]) }),
        deferred: true,
        execute: async (a, api) => jsonToolResult(await get().clientAction("appearance", { appearance: a.mode }, api.callId, Number(api.conversationId))),
      }),
      defineTool({
        name: "kulo_settings_navigate",
        description: "Navigate to a target settings page or open its add-connection, subscription sign-in, Identity editor, device join, or memory setup flow (secrets are entered only in dedicated UI forms). 关键词：打开设置页面 跳转配置 添加API密钥 登录订阅 配置记忆 接入设备",
        parameters: toolObj({ module: strEnum(SETTINGS_ASSISTANT_MODULES), intent: optEnum(SETTINGS_ASSISTANT_INTENTS) }),
        deferred: true,
        execute: async (a, api) => jsonToolResult(await get().clientAction("navigate", { module: a.module, intent: a.intent }, api.callId, Number(api.conversationId))),
      }),
    ],
  });
}
