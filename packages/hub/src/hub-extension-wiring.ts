import type { Extension } from "@earendil-works/pi-durable";

interface CommonParts {
  redactionExt: Extension; codingToolsExt: Extension; computerUseExt: Extension; toolSearchExt: Extension;
  contentExt: Extension; skillExt: Extension; runHealthExt: Extension; mediaExt: Extension;
  voiceExt: Extension; contextCompactionExt: Extension;
}
export interface OrchestratorExtensionParts extends CommonParts {
  toolOverflowExt: Extension; orchestratorExt: Extension; orchestratorGuardExt: Extension;
  projectExt: Extension; orchestratorTailExt: Extension; builtinMemoryRecallExt?: Extension;
  healthOrchestratorExts: readonly Extension[]; memoryServiceExt: Extension; memorySetupExt: Extension;
  historyExt: Extension; assistantToolsExt: Extension; globalSettingsExt: Extension;
  customizationExtensions: readonly Extension[];
}
export interface WorkerExtensionParts extends CommonParts {
  androidExt: Extension; readOnlyAndroidTierExt: Extension; workerExt: Extension;
  mediaExportExt: Extension; memoryLifecycleExt: Extension; computerMixedAndroidTierExt: Extension;
}

export const composeOrchestratorExtensions = (p: OrchestratorExtensionParts, opts: { isRoot: boolean }): Extension[] => [
  p.redactionExt, p.toolOverflowExt, p.orchestratorExt, p.codingToolsExt, p.orchestratorGuardExt,
  p.computerUseExt, p.toolSearchExt, p.contentExt, p.projectExt, p.skillExt, p.orchestratorTailExt,
  ...(p.builtinMemoryRecallExt ? [p.builtinMemoryRecallExt] : []),
  ...p.healthOrchestratorExts, p.runHealthExt, p.mediaExt, p.voiceExt,
  ...(opts.isRoot ? [p.memoryServiceExt] : []),
  p.memorySetupExt, p.historyExt, p.assistantToolsExt, p.globalSettingsExt,
  ...p.customizationExtensions, p.contextCompactionExt,
];

export const composeWorkerExtensions = (
  p: WorkerExtensionParts,
  opts: { executionDomain: "computer" | "android" | undefined; androidTargetIds: readonly string[]; readOnly?: boolean },
): Extension[] => opts.executionDomain === "android" ? [
  p.redactionExt, p.androidExt, ...(opts.readOnly ? [p.readOnlyAndroidTierExt] : []),
  p.toolSearchExt, p.workerExt, p.contentExt, p.skillExt, p.runHealthExt, p.contextCompactionExt,
] : [
  p.redactionExt, p.codingToolsExt, p.computerUseExt, p.toolSearchExt, p.workerExt, p.contentExt,
  p.skillExt, p.mediaExt, p.voiceExt, p.mediaExportExt, p.memoryLifecycleExt,
  ...(opts.androidTargetIds.length ? [p.androidExt, p.computerMixedAndroidTierExt] : []),
  p.runHealthExt, p.contextCompactionExt,
];
