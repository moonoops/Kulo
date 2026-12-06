import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import type { AssistantPendingAction } from "@kulo/protocol";
import { AmbientModelService, type AmbientModelServiceHost } from "./ambient-model-service.js";
import { AssistantCoordinator, AssistantSorter, type AssistantEchoSuppressor } from "./assistant-engine.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { AssistantProactiveWakeService, type ProactiveWakeHost } from "./assistant-proactive.js";
import { isCriticalSafetyAlert } from "./assistant-proactive-guard.js";
import {
  AssistantDoc, LARK_BUNDLES, createWatchRuleInDoc, deleteWatchRuleInDoc, ensureAssistantState,
  listEffectiveWatchRules, setQuietHoursInDoc, updateWatchRuleInDoc, type AssistantDurableState,
} from "./assistant-state.js";
import { isHomeAssistantPreDispatchError, sanitizeServiceData, type HomeAssistantService } from "./connectors/home-assistant.js";
import { LarkConnectorService, type LarkConnectorServiceHost } from "./connectors/lark-connector.js";
import { SparkMailService } from "./connectors/spark-mail-service.js";
import { asRecord, compact, readNonEmptyString } from "./core/validation.js";
import type { AssistantWatchRuleHost } from "./tools-assistant.js";
import type { KuloUploadStore } from "./uploads.js";

export { createHubAppleHealthService as createHubAppleHealthWiring } from "./health-wiring.js";

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const commitDoc = <T>(harness: Harness, fn: (doc: AssistantDurableState) => T): Promise<T> =>
  harness.commit(async (tx) => { const doc = await tx.doc(AssistantDoc); ensureAssistantState(doc); return fn(doc); }, BACKGROUND_CONTEXT);
const runHa = async (work: () => Promise<unknown>, fallbackError: string) => {
  try { await work(); return { ok: true }; }
  catch (err) { return { ok: false, preDispatch: isHomeAssistantPreDispatchError(err), error: err instanceof Error ? err.message : fallbackError }; }
};

export function createHubAssistantServices(deps: {
  harness: Harness; envManager: Pick<EnvManager, "listEnvs" | "callConnector">; ledger: AssistantLedger;
  model: Pick<AmbientModelServiceHost, "stateDir" | "models" | "defaultModel" | "modelConfig">;
  redact(text: string): string; onLarkEvents: LarkConnectorServiceHost["onEvents"];
}) {
  const snap = () => deps.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
  const patch = (mutate: (doc: AssistantDurableState) => void) => commitDoc(deps.harness, (doc) => { mutate(doc); doc.revision += 1; });
  return {
    ambientModel: new AmbientModelService({
      ...deps.model, redact: deps.redact,
      persistedConfig: async () => (await snap())?.backgroundModel ?? { mode: "auto", revision: 1 },
      saveConfig: (next) => patch((doc) => { doc.backgroundModel = next; }),
    }),
    sparkMail: new SparkMailService({
      listOnlineEnvs: () => deps.envManager.listEnvs(),
      callConnector: (envId, req, timeoutMs) => deps.envManager.callConnector(envId, req, timeoutMs),
      isEnabled: async () => Boolean((await snap())?.spark?.enabled), redact: deps.redact,
    }),
    larkConnector: new LarkConnectorService({
      persistedConfig: async () => (await snap())?.lark ?? { enabled: false, selectedProfiles: [] },
      saveConfig: (next) => patch((doc) => { doc.lark = { enabled: next.enabled, selectedProfiles: [...next.selectedProfiles] }; }),
      cursorStore: deps.ledger.larkCursorStore(), redact: deps.redact, onEvents: deps.onLarkEvents,
    }),
  };
}

type WiringDeps = Pick<
  ProactiveWakeHost,
  "harness" | "redact" | "agentName" | "canMutateState" | "isVoiceCallActive" | "queueChat" |
  "resolveWatchedTopic" | "resumeIfNotRecovering" | "onItemsChanged" | "onTopicsChanged" | "emitNotification"
> & {
  ledger: AssistantLedger; ambientModel: AmbientModelService; echoSuppressor: AssistantEchoSuppressor;
  envManager: Pick<EnvManager, "getEnvDescriptor" | "setConnectorConfig">;
  uploads: Pick<KuloUploadStore, "saveUpload" | "bindAttachments">;
  sparkMail: SparkMailService; homeAssistant: HomeAssistantService; larkConnector: LarkConnectorService;
  isForegroundBusy(): boolean; isAssistantCloudCapped(): boolean; isMainModelLocal(): boolean;
  createDetachedOrchestratorConversation(context: Context): Promise<{ id: ConversationId }>;
  onTopicContentChanged(topicId: string): void;
};

export function createHubAssistantRuntime(deps: WiringDeps) {
  const snap = () => deps.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
  const proactiveWake = new AssistantProactiveWakeService({
    ...deps,
    shouldSkipCloudWake: async () => deps.isAssistantCloudCapped() && !deps.isMainModelLocal(),
    recordSelfNotification: (body) => deps.echoSuppressor.recordSelfNotification(body),
  });

  const executePendingAction = async (action: AssistantPendingAction) => {
    const p = action.params;
    switch (action.kind) {
      case "spark_create_draft": {
        const res = await deps.sparkMail.executeConfirmedDraft(compact({
          replyToThreadId: str(p.replyToThreadId), to: str(p.to), subject: str(p.subject), body: str(p.body) ?? "",
        }), action.envId);
        return compact({ ok: res.ok, preDispatch: res.preDispatch, error: res.error || undefined });
      }
      case "ha_call_service":
        return runHa(() => deps.homeAssistant.callService(compact({
          domain: str(p.domain) ?? "", service: str(p.service) ?? "", entityId: str(p.entityId),
          serviceData: p.serviceData !== undefined ? sanitizeServiceData(p.serviceData) : undefined,
          triggerSource: "user_confirmed_l2" as const,
        })), "HA 服务调用失败。");
      case "ha_upsert_automation": {
        const configId = str(p.configId) ?? "", config = asRecord(p.config);
        return !configId || !config ? { ok: false, preDispatch: true, error: "自动化参数缺失。" }
          : runHa(() => deps.homeAssistant.upsertAutomation({ configId, config }), "写入 HA 自动化失败。");
      }
      case "ha_delete_automation": {
        const configId = str(p.configId) ?? "";
        return !configId ? { ok: false, preDispatch: true, error: "缺少自动化 ID。" }
          : runHa(() => deps.homeAssistant.deleteAutomation(configId), "删除 HA 自动化失败。");
      }
      case "lark_send_reply": {
        const profile = readNonEmptyString(p.profile) ?? "default", text = str(p.text) ?? "";
        const res = await deps.larkConnector.executeConfirmedReply(compact({ profile: str(p.profile), chatId: str(p.chatId) ?? "", text }));
        if (res.ok) {
          deps.echoSuppressor.recordOutgoing({ appId: `lark:${profile}`, body: text, selfSenders: deps.larkConnector.getSelfSenderAliases(profile), requireSenderMatch: true });
          for (const appId of LARK_BUNDLES) deps.echoSuppressor.recordOutgoing({ appId, body: text });
        }
        return res;
      }
      default: return { ok: false, preDispatch: true, error: "不支持的待确认动作。" };
    }
  };

  const coordinator = new AssistantCoordinator({
    ...deps,
    envDisplayName: (envId) => deps.envManager.getEnvDescriptor(envId)?.name,
    shouldSkipCloudModel: async () => deps.isAssistantCloudCapped() && (await deps.ambientModel.willUseCloudModel(true)),
    materializeSnapshot: async (snapshotRef, convId) => {
      const s = deps.homeAssistant.sentinel?.readTemporarySnapshot(snapshotRef);
      if (!s) return undefined;
      const asset = deps.uploads.saveUpload({ name: s.fileName, mimeType: s.mimeType, bytes: s.bytes, ownerId: "assistant:home-assistant", idempotencyKey: `ha-snapshot:${snapshotRef}` });
      deps.uploads.bindAttachments([asset], `conversation:${convId}`, "assistant:home-assistant");
      return asset;
    },
    executeProactiveWake: (input) => proactiveWake.executeWake(input),
    onCardAlertNotification: (input) => proactiveWake.emitCardAlertNotification(input),
    onAlertSurfaced: (ev) => {
      const text = ev.summary.includes(ev.title) ? ev.summary : `${ev.title}：${ev.summary}`;
      void deps.homeAssistant.announce({ text, urgency: ev.urgency, critical: isCriticalSafetyAlert(ev), situationId: ev.situationId }).catch(() => {});
    },
    onMutedAppsChanged: (mutedApps) => {
      void snap().then((s) => deps.envManager.setConnectorConfig({ driverId: "macos-notifications", enabled: Boolean(s?.enabled), mutedApps })).catch(() => {});
    },
    executePendingAction,
  });

  const sorter = new AssistantSorter({
    ...deps,
    getWatchConfig: async () => { const s = await snap(); return compact({ rules: listEffectiveWatchRules(s?.watchRules), quietHours: s?.quietHours }); },
    shouldSkipCloudModel: async () => deps.isAssistantCloudCapped() && (await deps.ambientModel.willUseCloudModel(false)),
    isCloudCapped: deps.isAssistantCloudCapped,
    onNotifyBrain: (payload) => coordinator.enqueueEscalation(payload),
  });

  const watchRules: AssistantWatchRuleHost = {
    list: async () => {
      const s = await snap();
      return compact({ rules: listEffectiveWatchRules(s?.watchRules), quietHours: s?.quietHours, mutedApps: s?.mutedApps ? [...s.mutedApps] : [] });
    },
    create: (draft) => commitDoc(deps.harness, (doc) => createWatchRuleInDoc(doc, draft, Date.now())),
    update: (ruleId, patch) => commitDoc(deps.harness, (doc) => updateWatchRuleInDoc(doc, ruleId, patch, Date.now())),
    remove: (ruleId) => commitDoc(deps.harness, (doc) => deleteWatchRuleInDoc(doc, ruleId)),
    setQuietHours: (qh) => commitDoc(deps.harness, (doc) => setQuietHoursInDoc(doc, qh)),
  };

  return { proactiveWake, coordinator, sorter, watchRules };
}
