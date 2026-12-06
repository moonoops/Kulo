import type { Conversation, Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import type { KuloActionConfirmations } from "../action-confirmations.js";
import type { KuloAgentConfiguration } from "../agent-configuration.js";
import type { AmbientModelService } from "../ambient-model-service.js";
import type { AssistantCoordinator } from "../assistant-coordinator.js";
import type { AssistantEchoSuppressor } from "../assistant-echo.js";
import type { AssistantLedger } from "../assistant-ledger.js";
import type { AssistantProactiveWakeService } from "../assistant-proactive-wake.js";
import type { AssistantSorter } from "../assistant-sorter.js";
import type { KuloCapabilities } from "../capabilities.js";
import type { KuloHubConfig } from "../config.js";
import type { KuloConnections } from "../connections.js";
import type { HaLanAudioRelay } from "../connectors/ha-lan-audio.js";
import type { HomeAssistantService } from "../connectors/home-assistant.js";
import type { LarkConnectorService } from "../connectors/lark-connector.js";
import type { SparkMailService } from "../connectors/spark-mail-service.js";
import type { KuloConversationHistory } from "../conversation-history.js";
import type { ExternalAgentQuotaService } from "../external-agent-quotas.js";
import type { KuloExtensions } from "../extensions.js";
import type { HubRuntimeGates, InlineDispatchWaiters, LiveSettingsStore, TurnContextReader } from "../hub-kernel-ports.js";
import type { HubMemoryRuntime } from "../hub-memory-runtime.js";
import type { KuloIdentityFiles } from "../identity-files.js";
import type { KuloImageConfiguration } from "../image-configuration.js";
import type { MainCheckinScheduler } from "../main-checkin-scheduler.js";
import type { McpAppBridgeService } from "../mcp-app-bridge.js";
import type { KuloMediaJobs } from "../media-jobs.js";
import type { MemoryLlmBridge } from "../memory-llm-bridge.js";
import type { KuloMemoryService } from "../memory-service.js";
import type { KuloModelConfiguration } from "../model-configuration.js";
import type { KuloPersonality } from "../personality.js";
import type { KuloProjects } from "../projects.js";
import type { KuloSearch } from "../search.js";
import type { SettingsAssistant } from "../settings-assistant.js";
import type { SideQuestionService } from "../side-questions.js";
import type { KuloSkills } from "../skills.js";
import type { AssistantWatchRuleHost } from "../tools-assistant.js";
import type { ConnectionToolController } from "../tools-connections.js";
import type { DeviceJoinStaging } from "../tools-devices.js";
import type { KuloUiCards } from "../ui-cards.js";
import type { KuloUploadStore } from "../uploads.js";
import type { KuloUsageCaps } from "../usage-caps.js";
import type { KuloVoiceCalls } from "../voice-calls.js";
import type { KuloVoiceService } from "../voice-service.js";

export type ClusterDirtyKind = "sqlite" | "assistant" | "memory" | "vault" | "files" | "uploads";

/** Narrow runtime ports shared across Hub services without back-importing `hub.ts`. */
export interface HubKernelPorts {
  readonly settings: LiveSettingsStore;
  readonly runtimeGates: HubRuntimeGates;
  readonly turnContext: TurnContextReader;
  readonly inlineWaiters: InlineDispatchWaiters;
  readonly redact: (text: string) => string;
  readonly rememberSecrets: (values: readonly string[]) => void;
  readonly notifyClusterDirty: (kind: ClusterDirtyKind) => void;
}

/** Typed registry of cohesive Hub domain services hosted on KuloHub. */
export interface HubServiceRegistry {
  readonly config: KuloHubConfig; readonly envManager: EnvManager; readonly harness: Harness;
  readonly rootConversation: Conversation; readonly identityFiles: KuloIdentityFiles; readonly personality: KuloPersonality;
  readonly uploads: KuloUploadStore; readonly settingsAssistant: SettingsAssistant; readonly sideQuestions: SideQuestionService;
  readonly uiCards: KuloUiCards; readonly actionConfirmations: KuloActionConfirmations; readonly projects: KuloProjects;
  readonly skills: KuloSkills; readonly capabilities: KuloCapabilities; readonly imageConfiguration: KuloImageConfiguration;
  readonly modelConfiguration: KuloModelConfiguration; readonly agentConfiguration: KuloAgentConfiguration;
  readonly externalClientQuotas: ExternalAgentQuotaService; readonly usageCaps: KuloUsageCaps; readonly search: KuloSearch;
  readonly voice: KuloVoiceService; readonly voiceCalls: KuloVoiceCalls; readonly mediaJobs: KuloMediaJobs;
  readonly memoryLlmBridge: MemoryLlmBridge; readonly memoryService: KuloMemoryService; readonly memoryRuntime: HubMemoryRuntime;
  readonly extensions: KuloExtensions; readonly history: KuloConversationHistory; readonly assistantLedger: AssistantLedger;
  readonly ambientModel: AmbientModelService; readonly mainCheckins: MainCheckinScheduler;
  readonly assistantProactiveWake: AssistantProactiveWakeService; readonly assistantWatchRules: AssistantWatchRuleHost;
  readonly assistantSorter: AssistantSorter; readonly assistantCoordinator: AssistantCoordinator;
  readonly sparkMail: SparkMailService; readonly haLanAudio: HaLanAudioRelay; readonly homeAssistant: HomeAssistantService;
  readonly larkConnector: LarkConnectorService; readonly connectionManager: KuloConnections; readonly mcpApps: McpAppBridgeService;
  readonly connections: ConnectionToolController; readonly deviceJoinStaging: DeviceJoinStaging;
  readonly assistantEchoSuppressor: AssistantEchoSuppressor;
}

export type HubServices = HubServiceRegistry & HubKernelPorts;
export type HubServiceSlice<K extends keyof HubServices> = Pick<HubServices, K>;
export type HubPortsInput = Omit<HubKernelPorts, "redact" | "rememberSecrets"> & Partial<Pick<HubKernelPorts, "redact" | "rememberSecrets">>;

/** Wraps a `KuloHub` host + kernel ports into a live `HubServices` view preserving private getters. */
export function createHubServices(host: HubServiceRegistry, ports: HubPortsInput): HubServices {
  const overrides: Record<PropertyKey, unknown> = {
    settings: ports.settings, runtimeGates: ports.runtimeGates, turnContext: ports.turnContext,
    inlineWaiters: ports.inlineWaiters, notifyClusterDirty: ports.notifyClusterDirty,
    redact: ports.redact ?? ((text: string) => host.connectionManager.redact(text)),
    rememberSecrets: ports.rememberSecrets ?? ((values: readonly string[]) => host.connectionManager.rememberSecrets(values)),
  };
  return new Proxy(host as unknown as HubServices, {
    get(target, prop) {
      if (Object.hasOwn(overrides, prop)) return overrides[prop];
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(target, prop) {
      return Object.hasOwn(overrides, prop) || Reflect.has(target, prop);
    },
  });
}
