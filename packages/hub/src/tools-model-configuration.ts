import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { arr, num, str } from "@earendil-works/pi-schema";
import { CUSTOM_PROVIDER_APIS, type CustomProviderApi, type CustomProviderConfig } from "@kulo/protocol";
import { jsonToolResult, optBool, optEnum, optStr, optStrArr, toolObj } from "./core/tool-helpers.js";
import type { KuloModelConfiguration } from "./model-configuration.js";
import { MODEL_CONFIGURATION_GUIDE } from "./prompts.js";

export interface ModelConfigurationToolsOptions {
  service: Pick<KuloModelConfiguration, "workspace" | "prepare" | "discover" | "updateDraft">;
  lookupMetadata?: (input: { providerId?: string; preset?: string; api?: CustomProviderApi; modelIds?: string[]; forceRefresh?: boolean }) => Promise<unknown>;
  calibrate?: (rawUpdates: string, title: string | undefined, commandId: string) => Promise<unknown>;
  context: () => Promise<{ clientId: string }>;
}

export function createModelConfigurationToolsExtension(options: ModelConfigurationToolsOptions) {
  const clientId = async () => (await options.context()).clientId;
  return defineExtension({
    name: "kulo-model-configuration",
    sections: [section("kulo_model_configuration", () => MODEL_CONFIGURATION_GUIDE, { tag: false })],
    tools: [
      defineTool({
        name: "kulo_model_metadata_lookup",
        description: "Look up authoritative model metadata (context window, max output, modalities, legal thinking levels, native search eligibility) from the online-refreshable public registry (`models.dev` + LiteLLM + `pi-ai`). Omit `provider_id` and `model_ids` to inspect all configured connections at once; set `force_refresh: true` to force an online refresh.",
        parameters: toolObj({ provider_id: optStr(), preset: optStr(), api: optEnum(CUSTOM_PROVIDER_APIS), model_ids: optStrArr(), force_refresh: optBool() }),
        replay: "safe",
        execute: async (a) => {
          if (!options.lookupMetadata) throw new Error("模型元数据目录当前不可用。");
          return jsonToolResult(await options.lookupMetadata({ providerId: a.provider_id, preset: a.preset, api: a.api, modelIds: a.model_ids, forceRefresh: a.force_refresh }));
        },
      }),
      defineTool({
        name: "kulo_model_calibrate",
        description: "Atomically calibrate public parameters (contextWindow, maxTokens, modalities, vision, reasoning, thinkingEnabled, thinkingLevels, thinkingLevelMap, nativeTools, name, purpose) across one or multiple existing connections in a single call, creating an undoable receipt card. Never modifies baseUrl, api, credentials, or adds/removes connections or models. `updates_json` is a JSON array of `{ providerId, models: [{ id, patch }] }`.",
        parameters: toolObj({ updates_json: str(), title: optStr() }),
        execute: async (a, api) => {
          if (!options.calibrate) throw new Error("批量模型校准当前不可用。");
          return jsonToolResult(await options.calibrate(a.updates_json, a.title, api.callId));
        },
      }),
      defineTool({
        name: "kulo_model_configuration_read",
        description: "Read the current window's public model drafts and editable API connections (never returns secrets).",
        parameters: toolObj({}), replay: "safe",
        execute: async () => jsonToolResult(await options.service.workspace(await clientId())),
      }),
      defineTool({
        name: "kulo_model_configuration_prepare",
        description: "Prepare a provider configuration card for the current window using public name/base_url/api/preset (or provider_id to edit an existing custom connection; multiple drafts for distinct connections are allowed); secrets are entered on the card.",
        parameters: toolObj({ provider_id: optStr(), name: optStr(), api: optEnum(CUSTOM_PROVIDER_APIS), base_url: optStr(), preset: optStr() }),
        execute: async (a) => jsonToolResult(await options.service.prepare({ clientId: await clientId(), providerId: a.provider_id, name: a.name, api: a.api, baseUrl: a.base_url, preset: a.preset })),
      }),
      defineTool({
        name: "kulo_model_configuration_discover",
        description: "Discover live model catalog entries for a draft (read latest expected_revision first; pass `draft_id` when multiple drafts exist; performs no generation or paid probes).",
        parameters: toolObj({ expected_revision: num(), draft_id: optStr() }), replay: "safe",
        execute: async (a) => jsonToolResult(await options.service.discover(await clientId(), a.expected_revision, a.draft_id)),
      }),
      defineTool({
        name: "kulo_model_configuration_update",
        description: "Update a public model draft for user review (provider_json holds id/name/api/baseUrl/models with no secrets; selected_model_ids selects models to add; optional draft_id and default_model_id; does not auto-save).",
        parameters: toolObj({ expected_revision: num(), draft_id: optStr(), provider_json: str(), selected_model_ids: arr(str()), default_model_id: optStr() }),
        execute: async (a) => {
          let provider: CustomProviderConfig;
          try { provider = JSON.parse(a.provider_json) as CustomProviderConfig; } catch { throw new Error("供应商草稿必须为有效 JSON 对象。"); }
          return jsonToolResult(await options.service.updateDraft({ clientId: await clientId(), draftId: a.draft_id, expectedRevision: a.expected_revision, provider, selectedModelIds: a.selected_model_ids, defaultModelId: a.default_model_id }));
        },
      }),
    ],
  });
}
