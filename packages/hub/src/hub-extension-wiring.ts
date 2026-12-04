import type { Extension } from "@earendil-works/pi-durable";

interface CommonExtensionParts {
  redactionExt: Extension;
  codingToolsExt: Extension;
  computerUseExt: Extension;
  toolSearchExt: Extension;
  contentExt: Extension;
  skillExt: Extension;
  runHealthExt: Extension;
  mediaExt: Extension;
  voiceExt: Extension;
  contextCompactionExt: Extension;
}

export interface OrchestratorExtensionParts extends CommonExtensionParts {
  toolOverflowExt: Extension;
  orchestratorExt: Extension;
  orchestratorGuardExt: Extension;
  projectExt: Extension;
  orchestratorTailExt: Extension;
  builtinMemoryRecallExt?: Extension;
  healthOrchestratorExts: readonly Extension[];
  memoryServiceExt: Extension;
  memorySetupExt: Extension;
  historyExt: Extension;
  assistantToolsExt: Extension;
  globalSettingsExt: Extension;
  customizationExtensions: readonly Extension[];
}

export interface WorkerExtensionParts extends CommonExtensionParts {
  androidExt: Extension;
  readOnlyAndroidTierExt: Extension;
  workerExt: Extension;
  mediaExportExt: Extension;
  memoryLifecycleExt: Extension;
  computerMixedAndroidTierExt: Extension;
}

export function composeOrchestratorExtensions(
  parts: OrchestratorExtensionParts,
  options: { isRoot: boolean },
): Extension[] {
  return [
    parts.redactionExt,
    parts.toolOverflowExt,
    parts.orchestratorExt,
    parts.codingToolsExt,
    parts.orchestratorGuardExt,
    parts.computerUseExt,
    parts.toolSearchExt,
    parts.contentExt,
    parts.projectExt,
    parts.skillExt,
    parts.orchestratorTailExt,
    ...(parts.builtinMemoryRecallExt ? [parts.builtinMemoryRecallExt] : []),
    ...parts.healthOrchestratorExts,
    parts.runHealthExt,
    parts.mediaExt,
    parts.voiceExt,
    ...(options.isRoot ? [parts.memoryServiceExt] : []),
    parts.memorySetupExt,
    parts.historyExt,
    parts.assistantToolsExt,
    parts.globalSettingsExt,
    ...parts.customizationExtensions,
    parts.contextCompactionExt,
  ];
}

export function composeWorkerExtensions(
  parts: WorkerExtensionParts,
  options: {
    executionDomain: "computer" | "android" | undefined;
    androidTargetIds: readonly string[];
    readOnly?: boolean;
  },
): Extension[] {
  if (options.executionDomain === "android") {
    return [
      parts.redactionExt,
      parts.androidExt,
      ...(options.readOnly ? [parts.readOnlyAndroidTierExt] : []),
      parts.toolSearchExt,
      parts.workerExt,
      parts.contentExt,
      parts.skillExt,
      parts.runHealthExt,
      parts.contextCompactionExt,
    ];
  }
  return [
    parts.redactionExt,
    parts.codingToolsExt,
    parts.computerUseExt,
    parts.toolSearchExt,
    parts.workerExt,
    parts.contentExt,
    parts.skillExt,
    parts.mediaExt,
    parts.voiceExt,
    parts.mediaExportExt,
    parts.memoryLifecycleExt,
    ...(options.androidTargetIds.length ? [parts.androidExt, parts.computerMixedAndroidTierExt] : []),
    parts.runHealthExt,
    parts.contextCompactionExt,
  ];
}
