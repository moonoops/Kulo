import type { SettingsAssistantModule } from "@kulo/protocol";

export interface SettingsAssistantPageScope {
  active: boolean; module: SettingsAssistantModule; generation: number;
}

export const advanceSettingsAssistantPageScope = (
  prev: SettingsAssistantPageScope, active: boolean, module: SettingsAssistantModule,
): SettingsAssistantPageScope =>
  prev.active === active && prev.module === module ? prev : { active, module, generation: prev.generation + 1 };
