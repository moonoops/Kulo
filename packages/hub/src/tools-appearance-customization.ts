import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { DEFAULT_APPEARANCE_CUSTOMIZATION, validateAppearanceCustomization, type AppearanceCustomization } from "@kulo/protocol";
import { jsonToolResult, reqStr, toolObj } from "./core/tool-helpers.js";
import { APPEARANCE_CUSTOMIZATION_GUIDE } from "./prompts.js";

export interface AppearanceCustomizationHost {
  read: () => Promise<AppearanceCustomization | null>;
  propose: (customization: AppearanceCustomization, commandId: string) => Promise<unknown>;
}

export const createAppearanceCustomizationToolsExtension = (host: AppearanceCustomizationHost) => defineExtension({
  name: "kulo-appearance-customization",
  sections: [section("kulo_appearance_customization", () => APPEARANCE_CUSTOMIZATION_GUIDE, { tag: false })],
  tools: [defineTool({
    name: "kulo_appearance_propose", replay: "safe",
    description: "Validate light/dark contrast and create a user preview/apply card (`config` JSON with `name`, `palettes`, `useDefaultColors`, `fonts`; read current values first via `kulo_settings_read(section='appearance')`).",
    parameters: toolObj({ config: reqStr() }),
    execute: async ({ config }, api) => {
      if (config.length > 24_000) throw new Error("外观方案内容过长。");
      const proposed = validateAppearanceCustomization(JSON.parse(config), (await host.read()) ?? DEFAULT_APPEARANCE_CUSTOMIZATION);
      return jsonToolResult(await host.propose(proposed, `appearance-${api.callId}`));
    },
  })],
});
