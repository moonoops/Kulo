import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { num } from "@earendil-works/pi-schema";
import { jsonToolResult, reqStr, strEnum, toolObj } from "./core/tool-helpers.js";
import type { KuloExtensions } from "./extensions.js";
import { EXTENSIONS_SETUP_GUIDE } from "./prompts.js";
import type { SettingsAssistant } from "./settings-assistant.js";

interface Host {
  extensions: KuloExtensions;
  settingsAssistant: Pick<SettingsAssistant, "capabilityContext" | "workspaceAction">;
}

export const createExtensionSetupExtension = (get: () => Host) => defineExtension({
  name: "kulo-extension-setup",
  sections: [section("kulo_extensions_setup", () => EXTENSIONS_SETUP_GUIDE, { tag: false })],
  tools: [defineTool({
    name: "kulo_extension_manage", deferred: true, replay: "safe",
    description: "Install, enable, stop, or propose removing a verified managed extension after reading `expected_revision` via `kulo_settings_read(section='extensions')`. 关键词：安装启用停用卸载扩展插件 Billion Context",
    parameters: toolObj({
      id: reqStr(), action: strEnum(["install", "enable", "stop", "remove"]), expected_revision: num(),
    }),
    execute: async ({ id, action, expected_revision }, api) => {
      const h = get(), client = await h.settingsAssistant.capabilityContext();
      const commandId = `extension:${api.callId}`;
      return jsonToolResult(action === "remove"
        ? await h.settingsAssistant.workspaceAction(
          commandId, "删除扩展", [id, "保留主对话和历史"], () => Promise.resolve(),
          { kind: "extension-remove", id, expectedRevision: expected_revision, commandId },
        )
        : await h.extensions.request({
          id, operation: action, expectedRevision: expected_revision, commandId, clientId: client.clientId,
        }));
    },
  })],
});
