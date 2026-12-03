import type { Models } from "@earendil-works/pi-ai";
import type { ConversationId, Extension, Harness, ModelRef } from "@earendil-works/pi-durable";
import type { CompactionConfig, ExecutionTrustMode } from "@kulo/protocol";
import { createOrchestratorBashWrapExtension, createWorkerBashWrapExtension } from "./bash-telemetry-wrap.js";
import type { CapabilityDowngradeReason, ModelCapabilityInput } from "./model-capability-profile.js";
import { createResourceMeterController } from "./resource-meter-extension.js";
import { createWorkerOverflowWrapExtension } from "./worker-overflow-wrap.js";

export interface HarnessFrontierWiringDeps {
  getHarness: () => Harness | undefined;
  getModels: () => Models;
  getExecutionTrustMode: () => ExecutionTrustMode;
  getCompactionConfig: () => CompactionConfig;
  metadataRegistry?: ModelCapabilityInput["registry"];
  resolveFallbackModel: () => ModelRef | undefined;
  redact: (text: string) => string;
  isKnownSecret?: (text: string) => boolean;
}

interface CommonExtensionParts {
  redactionExt: Extension;
  codingToolsExt: Extension;
  computerUseExt: Extension;
  toolSearchExt: Extension;
  contentExt: Extension;
  skillExt: Extension;
  batchToolsExt: Extension;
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
  builtinMemoryRecallExt: Extension;
  healthOrchestratorExts: readonly Extension[];
  memoryServiceExt: Extension;
  memorySetupExt: Extension;
  historyExt: Extension;
  assistantToolsExt: Extension;
  globalSettingsExt: Extension;
  customizationExtensions: readonly Extension[];
}

interface WorkerExtensionParts extends CommonExtensionParts {
  androidExt: Extension;
  readOnlyAndroidTierExt: Extension;
  workerExt: Extension;
  mediaExportExt: Extension;
  memoryLifecycleExt: Extension;
  computerMixedAndroidTierExt: Extension;
}

export function createHarnessFrontierWiring(deps: HarnessFrontierWiringDeps) {
  const orchestratorBashWrapExt = createOrchestratorBashWrapExtension({ getExecutionTrustMode: deps.getExecutionTrustMode });
  const workerBashWrapExt = createWorkerBashWrapExtension();
  const workerOverflowWrapExt = createWorkerOverflowWrapExtension({ redact: deps.redact, isKnownSecret: deps.isKnownSecret });
  const resourceMeter = createResourceMeterController({
    getHarness: deps.getHarness,
    getModels: deps.getModels,
    getCompactionConfig: deps.getCompactionConfig,
    ...(deps.metadataRegistry ? { metadataRegistry: deps.metadataRegistry } : {}),
    resolveFallbackModel: deps.resolveFallbackModel,
  });

  return {
    registryExtensions: [orchestratorBashWrapExt, workerBashWrapExt, workerOverflowWrapExt, resourceMeter.extension],
    orchestratorBashWrapExt,
    workerBashWrapExt,
    workerOverflowWrapExt,
    resourceMeter,
    markRunDowngraded(conversationId: number | ConversationId, runFirstEntryId: number, reason?: CapabilityDowngradeReason) {
      resourceMeter.markRunDowngraded(conversationId, runFirstEntryId, reason);
    },
    close() { resourceMeter.clear(); },

    composeOrchestratorExtensions(parts: OrchestratorExtensionParts, options: { isRoot: boolean; includeBatchTools?: boolean }): Extension[] {
      return [
        parts.redactionExt,
        parts.toolOverflowExt,
        parts.orchestratorExt,
        parts.codingToolsExt,
        orchestratorBashWrapExt,
        parts.orchestratorGuardExt,
        parts.computerUseExt,
        parts.toolSearchExt,
        parts.contentExt,
        parts.projectExt,
        parts.skillExt,
        parts.orchestratorTailExt,
        ...(options.includeBatchTools ? [parts.batchToolsExt] : []),
        parts.builtinMemoryRecallExt,
        ...parts.healthOrchestratorExts,
        parts.runHealthExt,
        resourceMeter.extension,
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
    },

    composeWorkerExtensions(parts: WorkerExtensionParts, options: {
      executionDomain: "computer" | "android" | undefined; androidTargetIds: readonly string[]; readOnly?: boolean;
    }): Extension[] {
      if (options.executionDomain === "android") {
        return [
          parts.redactionExt, parts.androidExt, ...(options.readOnly ? [parts.readOnlyAndroidTierExt] : []),
          parts.toolSearchExt, parts.workerExt, parts.contentExt, parts.skillExt, parts.runHealthExt, parts.contextCompactionExt,
        ];
      }
      return [
        parts.redactionExt,
        parts.codingToolsExt,
        parts.computerUseExt,
        parts.toolSearchExt,
        parts.workerExt,
        workerBashWrapExt,
        workerOverflowWrapExt,
        parts.batchToolsExt,
        parts.contentExt,
        parts.skillExt,
        parts.mediaExt,
        parts.voiceExt,
        parts.mediaExportExt,
        parts.memoryLifecycleExt,
        ...(options.androidTargetIds.length ? [parts.androidExt, parts.computerMixedAndroidTierExt] : []),
        parts.runHealthExt,
        resourceMeter.extension,
        parts.contextCompactionExt,
      ];
    },
  };
}
