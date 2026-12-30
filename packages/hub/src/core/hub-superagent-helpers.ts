import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, EntryId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "../ambient-model-service.js";
import { AssistantDoc, hasMutedAssistantApp, hasOpenSituationPromise, isAssistantAppActive, isHealthAppId, plainJson, type AssistantDurableState, type AssistantSituationRecord } from "../assistant-state.js";
import {
  backstageReviewLeaseMs, BackstageBudgetDoc, claimExpiredBackstageDraftForRecoveryInTx,
  ensureBackstageBudgetState, grantBackstageDirectApiInTx, grantBackstageSubscriptionInTx,
  revokeBackstageDirectApiInTx, revokeBackstageSubscriptionInTx, setBackstageLocalOnlyInTx,
  settleBackstageReviewTaskInTx, verifyBackstageSubscriptionGrant,
  type BackstageBudgetDurableState, type BackstageEvidenceItem, type BackstageReviewHost,
  type BackstageReviewTaskRecord, type BackstageSubscriptionGrant,
} from "../backstage-review.js";
import { verifyForegroundUserEntryInTx } from "../goal-convergence.js";
import { publicationMemoryScopeInTx } from "../native-memory-scope.js";
import { forgottenForScope, type PersonalityState } from "../personality-doc.js";
import { admitProactiveDeliveryInTx, allocateProactiveGenerationInTx, computeProactiveAuthEpoch, ProactiveDeliveryDoc, publicationRef, type ProactiveDeliveryRecord } from "../proactive-delivery.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "../schedule-authority.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "../settings.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "../settings-doc.js";
import { agentSelection, safeBackground } from "../specialist-models.js";
import { isActiveRootConversation, KuloStateDoc } from "../state.js";
import { confirmUnrequestedPublicationQuotaInTx, filterRightRailCandidates, getObservedConnectorEpoch, setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc, type SubconsciousRuntimeMode } from "../subconscious-tending.js";
import { ContentPublicationEntry, type ContentPublicationData } from "../ui-cards.js";
import { deferProactiveDeliveryForQuietWindowInTx } from "../work-continuity.js";
import {
  directMemberOfTopic, executeWorkHandoffInTx, findTicketWorkGrant, isWorkGrantLiveInDocs, lookupGrantAlias,
  WorkHandoffDoc, type KuloBackstageWakeEvent,
} from "../work-handoff.js";
import { memberGrantKey } from "../workspace-binding.js";
import { KuloHttpError } from "./errors.js";
import { compact } from "./validation.js";

const BS_REJECT_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
const BS_MODE_NEGATED_RE = /(?:(?:并未|未曾|尚未|暂未|没有|并不|并非|未|不(?:要|用|必|同意|确认|开启|启用|打开|激活|允许))\s*(?:开启|启用|打开|激活|主动|幕后|后台|潜意识)|(?:不要|不用|不必|别)\s*(?:开|开启|启用|打开|激活)|暂不(?:开启|启用|打开)?|先不(?:开|开启|启用)?|先别|算了|取消(?:开启|启用)?|拒绝(?:开启|启用)?|\b(?:did\s+not|didn't|do\s+not|don't|never|not)\s+(?:enable|activate|turn\s+on|switch\s+on|start)\b)/iu;
const BS_GRANT_NEGATED_RE = /(?:(?:并未|未曾|尚未|暂未|没有|并不|并非|未|不(?:要|用|必|同意|确认|允许|授权|批准))|暂不|先不|先别|算了|取消|拒绝|撤回|\b(?:did\s+not|didn't|do\s+not|don't|never|not|cancel|reject|decline)\b)/iu;
const BS_QUESTION_RE = /[?？]|(?:吗|呢|星期几|几点|什么意思|怎么弄|为什么|怎么样|如何)\s*$/u;
const BS_DOMAIN_RE = /(?:幕后|后台|潜意识|主动整理|静默整理|幕后审议|后台审议|订阅推理|后台模型|幕后模型|本地(?:小)?模型|\b(?:backstage|subconscious|background\s+(?:model|review)|ambient\s+model|local\s+models?)\b)/iu;
const BS_ACTIVE_POSITIVE_RE = /(?:主动(?:\s*模式|\s*整理|\s*运行)?|开启|启用|打开|激活|(?:只|仅)\s*(?:用|使用|跑|运行)\s*本地(?:模型|小模型|推理)?|\b(?:active(?:\s+mode)?|enable|activate|turn\s+on|switch\s+on|local(?:\s+models?)?\s+only|only\s+(?:use\s+)?local(?:\s+models?)?)\b)/iu;
const BS_EXPLICIT_GRANT_POSITIVE_RE = /(?:同意|授权|批准|授予|允许\s*(?:调用|付费|计费|收费|扣费|直连|订阅|使用(?:主脑|远程|云端|付费))|(?:开启|启用|打开)\s*(?:付费|计费|订阅推理|主脑授权|费用授权)|\b(?:grant|agree|consent|approve|authorize|allow\s+(?:billing|paid|charge|subscription|direct|main\s+brain))\b)/iu;
const BS_SHADOW_OR_DISABLE_RE = /(?:影子(?:\s*模式)?|静默(?:\s*模式)?|关闭|停用|禁用|暂停|下线|\b(?:shadow(?:\s+mode)?|disable|disabled|turn\s+off|switch\s+off|off)\b)/iu;
export const BS_FEE_OR_LOCAL_ONLY_FORBID_RE = /(?:不\s*(?:计费|收费|付费|扣费|花钱|消费)|(?:禁止|拒绝|不要|不用|不必|不允许|不同意|不授权|不开启|不启用|不使用|不接受|别|勿|免)\s*(?:收费|付费|扣费|计费|花钱|消费|调用|直连|授权|订阅|付费模型|远程模型|云端模型|后台模型|幕后模型)|(?:只|仅)\s*(?:用|使用|跑|运行|允许|启用|开启)\s*(?:本地(?:模型|小模型|推理)?|免费(?:模型)?)|撤销|撤回|取消授权|零费用|不花钱|免费|\b(?:forbid|prohibit|disallow|no\s+(?:fee|fees|charge|charging|paid|billing|cost|direct|remote|cloud|subscription)|free\s+only|local(?:\s+models?)?\s+only|only\s+(?:use\s+)?local(?:\s+models?)?|without\s+(?:billing|charge|charging|fee|fees|cost|paid)|revoke|decline)\b)/iu;
const BS_NEUTRAL_SET_RE = /(?:配置|设置|设为|切换|改为|改成|\b(?:configure|set|switch)\b)/iu;

export function hasExplicitBackstageConfigIntent(
  text: string, opts: { subconsciousMode?: SubconsciousRuntimeMode; subscriptionConsent?: "granted" | "declined" },
): boolean {
  const clean = text.trim();
  if (!clean || BS_QUESTION_RE.test(clean) || !BS_DOMAIN_RE.test(clean) || (!opts.subconsciousMode && !opts.subscriptionConsent)) return false;
  if (opts.subconsciousMode === "active") {
    if (BS_REJECT_RE.test(clean) || BS_MODE_NEGATED_RE.test(clean) || BS_SHADOW_OR_DISABLE_RE.test(clean) || !BS_ACTIVE_POSITIVE_RE.test(clean)) return false;
  }
  if (opts.subconsciousMode === "shadow") {
    if (!BS_SHADOW_OR_DISABLE_RE.test(clean) && !BS_NEUTRAL_SET_RE.test(clean)) return false;
  }
  if (opts.subscriptionConsent === "granted") {
    if (BS_REJECT_RE.test(clean) || BS_GRANT_NEGATED_RE.test(clean) || BS_FEE_OR_LOCAL_ONLY_FORBID_RE.test(clean)
        || BS_SHADOW_OR_DISABLE_RE.test(clean) || !BS_EXPLICIT_GRANT_POSITIVE_RE.test(clean)) {
      return false;
    }
  }
  if (opts.subscriptionConsent === "declined") {
    if (!BS_SHADOW_OR_DISABLE_RE.test(clean) && !BS_FEE_OR_LOCAL_ONLY_FORBID_RE.test(clean) && !BS_REJECT_RE.test(clean) && !BS_GRANT_NEGATED_RE.test(clean)) return false;
  }
  return true;
}

export type BudgetWithDirectGrant = Pick<BackstageBudgetDurableState, "localOnly" | "subscriptionGrant" | "directApiGrant">;

export const isLocalAmbientMode = (m: string | undefined): boolean => m === "local-managed" || m === "local";

export function inspectDirectBackstageGrant(
  choice: NonNullable<ReturnType<typeof agentSelection>>, settings: Readonly<KuloDurableSettings> | undefined,
  asst: Readonly<AssistantDurableState> | undefined, budget: Readonly<BudgetWithDirectGrant> | undefined, defaultProviderId?: string,
): { authorized: boolean; localAmbientConfigured?: boolean; route?: "direct_main_brain" | "kulo_provider_bg"; reason?: string; providerId: string; modelId: string; directKey?: string } {
  const providerId = choice.defaultProvider?.trim() || defaultProviderId || "kulo-gateway", modelId = choice.defaultModel?.trim() || "";
  const safeBg = settings ? safeBackground(settings, asst?.backgroundModel) : { mode: "off" as const, revision: 1 };
  const bgDeclined = asst?.backgroundModel.consent === "declined";
  const localAmbientConfigured = Boolean(isLocalAmbientMode(safeBg.mode) && safeBg.modelId?.trim() && !bgDeclined);
  const directKey = modelId ? memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" }, settings?.externalClients, settings?.model) : undefined;
  if (budget?.localOnly === true) {
    return {
      authorized: false, localAmbientConfigured,
      reason: localAmbientConfigured ? "backstage_local_only" : "backstage_local_only_unavailable",
      providerId, modelId, directKey,
    };
  }
  if (!modelId && safeBg.mode !== "kulo-provider") {
    return { authorized: false, localAmbientConfigured, reason: "main_model_unconfigured", providerId, modelId };
  }
  if (bgDeclined) {
    return { authorized: false, localAmbientConfigured: false, reason: "backstage_model_declined", providerId, modelId, directKey };
  }
  const sub = budget?.subscriptionGrant, dGrant = budget?.directApiGrant ?? sub;
  const subDeclinedDirect = sub?.consent === "declined" && !sub.clientId && !sub.providerId?.startsWith("acp:");
  if (budget?.directApiGrant?.consent === "declined" || subDeclinedDirect) {
    return { authorized: false, localAmbientConfigured, reason: "backstage_model_declined", providerId, modelId, directKey };
  }
  if (dGrant?.consent === "granted") {
    const isAcpSubGrant = Boolean(("clientId" in dGrant && dGrant.clientId) || dGrant.providerId?.startsWith("acp:"));
    const grantBindingKey = dGrant.bindingKey ?? (sub?.consent === "granted" && !sub.clientId && !sub.providerId?.startsWith("acp:") ? sub.bindingKey : undefined);
    if (isAcpSubGrant || !modelId || !directKey || (dGrant.providerId && dGrant.providerId !== providerId)
        || (dGrant.modelId && dGrant.modelId !== modelId) || (grantBindingKey && grantBindingKey !== directKey)) {
      return {
        authorized: false, localAmbientConfigured,
        reason: isAcpSubGrant ? "backstage_subscription_binding_drifted" : "backstage_direct_binding_drifted",
        providerId, modelId, directKey,
      };
    }
    return { authorized: true, route: "direct_main_brain", providerId, modelId, directKey };
  }
  if (safeBg.mode === "kulo-provider" && safeBg.consent === "granted" && safeBg.providerId?.trim() && safeBg.modelId?.trim() && !safeBg.providerId.startsWith("acp:")) {
    return { authorized: true, route: "kulo_provider_bg", providerId: safeBg.providerId.trim(), modelId: safeBg.modelId.trim(), directKey: safeBg.bindingKey };
  }
  return { authorized: false, localAmbientConfigured, reason: "backstage_model_ungranted", providerId, modelId, directKey };
}

export async function checkBackstageReadyAndAuthorized(opts: {
  harness: Harness; ambientModel: AmbientModelService; defaultProviderId?: string; ctx?: Context;
}): Promise<{ ready: boolean; reason?: string; mode: SubconsciousRuntimeMode }> {
  const ctx = opts.ctx ?? BG;
  const [budget, tending, st, settings, asst, ambientStatus] = await Promise.all([
    opts.harness.snapshot(BackstageBudgetDoc, ctx), opts.harness.snapshot(SubconsciousTendingDoc, ctx),
    opts.harness.snapshot(KuloStateDoc, ctx), opts.harness.snapshot(KuloSettingsDoc, ctx), opts.harness.snapshot(AssistantDoc, ctx),
    typeof opts.ambientModel.status === "function" ? opts.ambientModel.status().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const mode: SubconsciousRuntimeMode = tending?.mode === "active" ? "active" : "shadow";
  const choice = st && settings ? agentSelection(st, settings, "kulo") : undefined;
  if (!choice) return { ready: false, reason: "main_model_unconfigured", mode };
  if (budget?.localOnly === true) {
    const safeBg = settings ? safeBackground(settings, asst?.backgroundModel) : { mode: "off" as const, revision: 1 };
    const localReady = Boolean(
      isLocalAmbientMode(safeBg.mode) && safeBg.modelId?.trim()
      && asst?.backgroundModel.consent !== "declined"
      && ambientStatus && isLocalAmbientMode(ambientStatus.mode) && ambientStatus.running && !ambientStatus.error,
    );
    return localReady ? { ready: true, mode } : { ready: false, reason: "backstage_local_only_unavailable", mode };
  }
  if (choice.mainBrain) {
    const mb = choice.mainBrain;
    const persistedSub = budget?.subscriptionGrant ?? (asst?.backgroundModel.mode === "kulo-provider" && asst.backgroundModel.providerId === mb.provider ? asst.backgroundModel : undefined);
    try {
      verifyBackstageSubscriptionGrant({ mainBrain: mb, externalClients: settings?.externalClients, grant: persistedSub, ambient: opts.ambientModel });
      return { ready: true, mode };
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      return { ready: false, reason: typeof code === "string" ? code : "backstage_subscription_consent_required", mode };
    }
  }
  const direct = inspectDirectBackstageGrant(choice, settings, asst, budget, opts.defaultProviderId);
  if (!direct.authorized) {
    if (direct.reason === "backstage_direct_binding_drifted" || direct.reason === "backstage_subscription_binding_drifted") {
      return { ready: false, reason: direct.reason, mode };
    }
    if (direct.localAmbientConfigured && ambientStatus && isLocalAmbientMode(ambientStatus.mode) && ambientStatus.running && !ambientStatus.error) {
      return { ready: true, mode };
    }
    return { ready: false, reason: direct.localAmbientConfigured ? "assistant_model_unavailable" : direct.reason, mode };
  }
  if (direct.route === "kulo_provider_bg" && ambientStatus && (ambientStatus.mode === "off" || !ambientStatus.running || Boolean(ambientStatus.error))) {
    return { ready: false, reason: "assistant_model_unavailable", mode };
  }
  try {
    await opts.ambientModel.requireDirect(direct.providerId, direct.modelId);
    return { ready: true, mode };
  } catch {
    return { ready: false, reason: "assistant_model_unavailable", mode };
  }
}

export async function configureBackstageInTx(
  tx: Tx,
  input: { conversationId: number; userEntryId: number; automaticTurn?: boolean; subconsciousMode?: SubconsciousRuntimeMode; subscriptionConsent?: "granted" | "declined"; roleId?: "kulo" | "orchestrator"; defaultProviderId?: string; now?: number },
): Promise<{ mode: SubconsciousRuntimeMode; subscriptionGrant?: BackstageSubscriptionGrant }> {
  if (input.automaticTurn) throw scheduleAuthorityDenied("自动回合严禁修改幕后审议授权或潜意识模式。");
  const [st, sa, settings, asst, budget] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(SettingsAssistantDoc), tx.doc(KuloSettingsDoc), tx.doc(AssistantDoc), tx.doc(BackstageBudgetDoc),
  ]);
  ensureBackstageBudgetState(budget);
  const caller = resolveScheduleCallerFromState(st, { conversationId: input.conversationId, isAutomaticTurn: false });
  if (caller.isWorker || caller.isAutomaticTurn || isActiveSettingsConversation(input.conversationId, sa) || !isActiveRootConversation(input.conversationId, st)) {
    throw scheduleAuthorityDenied("仅允许在 Kulo 主会话的真实前台用户回合配置幕后审议与潜意识模式。");
  }
  const verified = await verifyForegroundUserEntryInTx(tx, input.conversationId, input.userEntryId, "配置幕后审议与潜意识运行模式");
  if (!input.subconsciousMode && !input.subscriptionConsent) throw new KuloHttpError(400, "invalid_backstage_config", "configure_backstage 必须指定 subconscious_mode 或 subscription_consent。");
  if (!hasExplicitBackstageConfigIntent(verified.text, input)) {
    throw new KuloHttpError(403, "config_intent_mismatch", "当前用户消息未包含与所请求幕后审议模式或费用授权一致的明确配置意图，拒绝更改配置。");
  }
  const roleId = input.roleId ?? "kulo", choice = agentSelection(st, settings, roleId), now = input.now ?? Date.now();
  const isLocalOnlyIntent = BS_FEE_OR_LOCAL_ONLY_FORBID_RE.test(verified.text);
  let subscriptionGrant = budget.subscriptionGrant;
  if (isLocalOnlyIntent) {
    await setBackstageLocalOnlyInTx(tx, true, now);
    if (input.subscriptionConsent === "declined" || budget.subscriptionGrant?.consent === "granted") {
      subscriptionGrant = await revokeBackstageSubscriptionInTx(tx, { roleId, now });
    }
    if (input.subscriptionConsent === "declined" || budget.directApiGrant?.consent === "granted") {
      await revokeBackstageDirectApiInTx(tx, { roleId, now });
    }
  } else if (input.subscriptionConsent === "declined") {
    subscriptionGrant = await revokeBackstageSubscriptionInTx(tx, { roleId, now });
    await revokeBackstageDirectApiInTx(tx, { roleId, now });
  } else if (input.subscriptionConsent === "granted") {
    await setBackstageLocalOnlyInTx(tx, false, now);
    if (choice?.mainBrain) {
      subscriptionGrant = await grantBackstageSubscriptionInTx(tx, { consent: "granted", roleId, now });
    } else if (choice?.defaultModel?.trim()) {
      const directGrant = await grantBackstageDirectApiInTx(tx, {
        consent: "granted", roleId, defaultProviderId: input.defaultProviderId, now,
      });
      if (!directGrant.bindingKey) {
        throw new KuloHttpError(409, "backstage_subscription_unavailable", "无法为当前直连模型生成有效的授权绑定指纹。");
      }
      subscriptionGrant = compact({ ...directGrant, revision: (budget.subscriptionGrant?.revision ?? 0) + 1 });
      budget.subscriptionGrant = subscriptionGrant;
    } else {
      throw new KuloHttpError(409, "backstage_subscription_unavailable", "请先为 Kulo 配置可用的模型后再授予幕后推理权限。");
    }
  }
  if (input.subconsciousMode === "active") {
    if (!choice) throw new KuloHttpError(409, "backstage_model_ungranted", "未配置可用主脑模型，无法开启潜意识主动模式。");
    if (budget.localOnly === true) {
      const safeBg = safeBackground(settings, asst?.backgroundModel);
      const localOk = Boolean(isLocalAmbientMode(safeBg.mode) && safeBg.modelId?.trim() && asst?.backgroundModel.consent !== "declined");
      if (!localOk) throw new KuloHttpError(409, "backstage_model_ungranted", "当前要求仅使用本地模型不计费，但本机潜意识模型未启用或不可用，无法开启主动模式。");
    } else if (choice.mainBrain) {
      const mb = choice.mainBrain, sub = subscriptionGrant;
      if (!sub || sub.consent !== "granted" || !sub.bindingKey || sub.providerId !== mb.provider || sub.modelId !== mb.modelId || sub.clientId !== mb.clientId) {
        throw new KuloHttpError(409, "backstage_model_ungranted", "开启潜意识主动模式前必须先授予当前订阅主脑的幕后推理权限。");
      }
    } else {
      const direct = inspectDirectBackstageGrant(choice, settings, asst, { localOnly: budget.localOnly, subscriptionGrant, directApiGrant: budget.directApiGrant }, input.defaultProviderId);
      if (direct.reason === "backstage_direct_binding_drifted" || direct.reason === "backstage_subscription_binding_drifted") {
        throw new KuloHttpError(409, direct.reason, "幕后直连模型端点或授权绑定已变更，请重新完成授权。");
      }
      if (!direct.authorized && !direct.localAmbientConfigured) {
        throw new KuloHttpError(409, "backstage_model_ungranted", "潜意识模型已关闭且未授予幕后推理费用权限，无法开启潜意识主动模式。");
      }
    }
  }
  const mode = input.subconsciousMode
    ? await setSubconsciousRuntimeModeInTx(tx, input.subconsciousMode)
    : ((await tx.doc(SubconsciousTendingDoc)).mode === "active" ? "active" : "shadow");
  return plainJson(compact({ mode, subscriptionGrant }));
}

export function projectRightRailAssistantItems(items: readonly P.AssistantItemView[] | undefined, now = Date.now(), situations?: Readonly<Record<string, AssistantSituationRecord>>, opts?: { strictOnly?: boolean }): P.AssistantItemView[] {
  if (!Array.isArray(items) || !items.length) return [];
  const live = items.filter((i) => !P.isAssistantItemExpired(i, now)), strict = filterRightRailCandidates(live, { now });
  if (opts?.strictOnly) return plainJson(strict);
  const strictIds = new Set(strict.map((i) => i.id)), explicitKept: P.AssistantItemView[] = [], dedupedFyi = new Map<string, P.AssistantItemView>();
  for (const it of live) {
    if (filterRightRailCandidates([it], { now }).length > 0) continue;
    const sit = situations?.[it.situationId];
    if (it.kind === "alert" || it.rulesOnly === true || Boolean(it.linkedTopicId) || Boolean(sit && hasOpenSituationPromise(sit))) { explicitKept.push(it); continue; }
    const fk = `${it.sourceApp.trim().toLowerCase()}::${it.title.trim().toLowerCase().replace(/\s+/g, " ")}`, prev = dedupedFyi.get(fk);
    if (!prev || it.updatedAt > prev.updatedAt || (it.updatedAt === prev.updatedAt && it.revision > prev.revision)) dedupedFyi.set(fk, it);
  }
  return plainJson([...strict.filter((i) => strictIds.has(i.id)), ...explicitKept, ...dedupedFyi.values()].sort(P.compareAssistantItems));
}

export type CapturedEvidenceSource = { sourceApp: string; authEpoch: string; observedEpoch: string; supplementary?: boolean; eventIds?: string[] };

export function mergeUsedEvidenceSources(res: unknown, captured: readonly CapturedEvidenceSource[], primarySourceApp?: string): CapturedEvidenceSource[] {
  const byApp = new Map<string, CapturedEvidenceSource>();
  for (const c of captured) {
    const k = `${c.sourceApp}::${c.authEpoch}::${c.observedEpoch}`;
    const prev = byApp.get(k);
    byApp.set(k, prev ? { ...prev, eventIds: [...new Set([...(prev.eventIds ?? []), ...(c.eventIds ?? [])])] } : { ...c, eventIds: c.eventIds ? [...c.eventIds] : undefined });
  }
  const fromRes = (res as { usedEvidenceSources?: ReadonlyArray<{ sourceApp?: string; authEpoch?: string; observedEpoch?: string | number }> } | undefined)?.usedEvidenceSources;
  for (const raw of fromRes ?? []) {
    const s = raw.sourceApp?.trim();
    if (!s || s.toLowerCase().startsWith("kulo:") || !raw.authEpoch || raw.observedEpoch === undefined) continue;
    const k = `${s}::${raw.authEpoch}::${String(raw.observedEpoch)}`;
    if (!byApp.has(k)) byApp.set(k, { sourceApp: s, authEpoch: raw.authEpoch, observedEpoch: String(raw.observedEpoch), supplementary: s !== primarySourceApp });
  }
  return [...byApp.values()];
}

export function collectSupplementaryEventIds(res: unknown, captured: readonly CapturedEvidenceSource[]): { allIds: string[]; realLedgerEventIds: string[] } {
  const raw = new Set<string>(), real = new Set<string>();
  const addId = (id: string | undefined, fromDigestEvents = false) => {
    const clean = id?.trim();
    if (!clean || clean.startsWith("wake:") || clean.startsWith("backstage-wake:")) return;
    raw.add(clean);
    if (fromDigestEvents || !clean.startsWith("digest:")) real.add(clean);
  };
  for (const c of captured) for (const eid of c.eventIds ?? []) addId(eid, true);
  const fromRes = (res as { usedEvidenceEventIds?: readonly string[] } | undefined)?.usedEvidenceEventIds;
  for (const eid of fromRes ?? []) addId(eid, false);
  return { allIds: [...raw], realLedgerEventIds: [...real] };
}

export const areUsedSourcesValidInDocs = (
  harness: Harness, sources: readonly CapturedEvidenceSource[], asstDoc: Readonly<AssistantDurableState>,
  stateDoc: Readonly<Parameters<typeof computeProactiveAuthEpoch>[1]>, topicId: string,
): boolean => sources.every((src) =>
  !isHealthAppId(src.sourceApp) && isAssistantAppActive(asstDoc, src.sourceApp)
  && !hasMutedAssistantApp(asstDoc.mutedApps, src.sourceApp, src.sourceApp.split(":")[0])
  && computeProactiveAuthEpoch(asstDoc, stateDoc, topicId, src.sourceApp) === src.authEpoch
  && String(getObservedConnectorEpoch(harness, asstDoc, src.sourceApp)) === src.observedEpoch);

export const findReusableBackstageDeliveryInDoc = (
  delivDoc: { records?: Record<string, { key: string; wakeId: string; target: string; conversationId: number; supersededAt?: number; supersededByKey?: string; reviewOutcome?: string; deliveryStatus?: string; publicationRef?: string; updatedAt: number; outcomeReason?: string }> },
  wakeId: string, target: string, convId: number,
) => Object.values(delivDoc.records ?? {}).find((r) =>
  r.wakeId === wakeId && r.target === target && r.conversationId === convId
  && r.supersededAt === undefined && r.supersededByKey === undefined
  && r.reviewOutcome !== "cancelled" && r.reviewOutcome !== "failed" && r.reviewOutcome !== "uncertain"
  && r.deliveryStatus !== "published" && !r.publicationRef);

export class QuotaConfirmAbortError extends Error { constructor() { super("quota_confirm_rejected"); } }
export type EvidenceItemWithEvents = BackstageEvidenceItem & { eventIds?: string[] };
export type LeasedReviewTask = BackstageReviewTaskRecord;
export type RecoverableBackstageDeliveryRec = {
  key: string; wakeId: string; target: string; conversationId: number; situationId: string; situationKey: string;
  sourceApp: string; sourceLabel: string; title: string; summary: string; isCritical?: boolean;
  track: "requested" | "unrequested"; ruleIds: string[]; authEpoch?: string; receiptKeys?: string[];
  sourceEventIds?: string[]; sourceEventVersions?: Record<string, string>; createdAt?: number;
};

export async function resolveEffectiveBackstageHostInHarness(
  harness: Harness, baseHost: BackstageReviewHost, defaultProviderId?: string,
): Promise<BackstageReviewHost> {
  const [budgetSnap, stSnap, settingsSnap, asstSnap] = await Promise.all([
    harness.snapshot(BackstageBudgetDoc, BG), harness.snapshot(KuloStateDoc, BG),
    harness.snapshot(KuloSettingsDoc, BG), harness.snapshot(AssistantDoc, BG),
  ]);
  const choice = stSnap && settingsSnap ? agentSelection(stSnap, settingsSnap, "kulo") : undefined;
  if (!choice || choice.mainBrain) return baseHost;
  const direct = inspectDirectBackstageGrant(choice, settingsSnap, asstSnap, budgetSnap, defaultProviderId);
  if (direct.reason === "backstage_subscription_binding_drifted"
      || (direct.reason === "backstage_direct_binding_drifted" && !direct.directKey && !budgetSnap?.directApiGrant?.bindingKey)) {
    return { ...baseHost, directApiGrant: { consent: "declined" } };
  }
  if (!direct.authorized && direct.localAmbientConfigured && (budgetSnap?.localOnly === true || direct.reason === "backstage_model_declined")) {
    return { ...baseHost, directApiGrant: {} };
  }
  return baseHost;
}

export function buildSuppEpochsMap(sources: readonly CapturedEvidenceSource[], primaryApp?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const src of sources) if (src.supplementary || src.sourceApp !== primaryApp) {
    out[`supp_auth:${src.sourceApp}`] = src.authEpoch;
    out[`supp_obs:${src.sourceApp}`] = src.observedEpoch;
  }
  return out;
}

export async function publishBackstageDraftInTx(
  tx: Tx, p: { convId: number; wakeId: string; deliveryKey?: string; text: string; projectScope: string | null; now: number; speech?: P.SpeechSegment },
) {
  const [memScope, priorLatestEid, delivDoc] = await Promise.all([
    publicationMemoryScopeInTx(tx),
    typeof tx.latestEntryId === "function" ? tx.latestEntryId(p.convId as ConversationId) : Promise.resolve(undefined),
    tx.doc(ProactiveDeliveryDoc),
  ]);
  const preloadedSubs = new Map<string, unknown>();
  if (typeof tx.submissionByRequest === "function") {
    for (const r of Object.values(delivDoc.records ?? {})) {
      if (r.conversationId !== p.convId || !r.requestId || (r.wakeId !== p.wakeId && r.key !== p.deliveryKey)) continue;
      for (const qReq of [r.requestId, `acp:${p.convId}:${r.requestId}`]) {
        if (!preloadedSubs.has(qReq)) preloadedSubs.set(qReq, await tx.submissionByRequest(p.convId as ConversationId, qReq));
      }
    }
  }
  const entry = await tx.appendEntry(ContentPublicationEntry, p.convId as ConversationId, {
    data: compact({ parts: [{ partId: `superagent:${p.wakeId}`, type: "markdown", text: p.text }], fallbackText: p.text, wakeId: p.wakeId, speech: p.speech, deliveryKey: p.deliveryKey, projectScope: p.projectScope, memoryScope: memScope, createdAt: p.now }) as unknown as ContentPublicationData & JsonObject,
  });
  const txWithPub = new Proxy(tx, {
    get(target, prop) {
      if (prop === "entry") return (id: EntryId) => (Number(id) === Number(entry.id) ? Promise.resolve(entry) : target.entry(id));
      if (prop === "latestEntryId") return (cid: ConversationId) => (Number(cid) === p.convId ? Promise.resolve(priorLatestEid) : target.latestEntryId(cid));
      if (prop === "submissionByRequest") return (cid: ConversationId, reqId: string) => Promise.resolve(Number(cid) === p.convId ? preloadedSubs.get(reqId) : undefined);
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  return { pubRef: publicationRef(p.convId, Number(entry.id)), txWithPub };
}

export const settleTaskWithLeaseInTx = (
  tx: Tx, opts: { candidateKey: string; publicationRef?: string; outcomeReason?: string; expectedLeaseToken?: string; now: number },
) => settleBackstageReviewTaskInTx(tx, opts);

export async function bindBackstageWhyRefsInTx(
  txWithPub: Tx, p: { key: string; taskCandidateKey: string; pubRef: string; delivKey?: string; expectedLeaseToken?: string; now: number },
) {
  const ok = await confirmUnrequestedPublicationQuotaInTx(txWithPub, { candidateKey: p.key, publicationRef: p.pubRef, deliveryKey: p.delivKey, now: p.now, skipHistoricalScan: true });
  if (!ok) throw new QuotaConfirmAbortError();
  await settleTaskWithLeaseInTx(txWithPub, { candidateKey: p.taskCandidateKey, publicationRef: p.pubRef, expectedLeaseToken: p.expectedLeaseToken, now: p.now });
}

// Callback targets may refer to a ticket or a topic. Resolve the owner and the
// original audience together, using the same live grants as work handoff.
export async function backstageWorkTarget(tx: Tx, event: KuloBackstageWakeEvent) {
  const [state, doc] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkHandoffDoc)]);
  const { targetKey: key, targetKind: kind } = event;
  const ticket = key && kind !== "topic" ? state.tickets?.[key.replace(/^ticket:/, "")] : undefined;
  const grant = ticket ? findTicketWorkGrant(doc, ticket) : lookupGrantAlias(doc, key, kind)?.grant;
  if (grant && (!isWorkGrantLiveInDocs(doc, state, await tx.doc(AssistantDoc), grant)
    || (grant.ownerId !== "kulo" && !grant.supervisors.includes("kulo")))) return;
  const origin = ticket?.originConversationId;
  const topicId = grant?.topicId ?? ticket?.originTopicId ?? (origin != null ? state.conversationToTopic?.[String(origin)] : undefined)
    ?? (kind === "topic" || key?.startsWith("topic:") ? key?.replace(/^topic:/, "") : !key && !kind ? "root" : undefined);
  if (!topicId || (origin != null && !grant && state.topics?.[topicId]?.conversationId !== origin)) return;
  const ownerId = grant?.ownerId ?? ticket?.memberExecution?.memberId ?? directMemberOfTopic(state, topicId) ?? "kulo";
  return { topicId, ownerId, generation: grant?.generation, authEpoch: grant?.authEpoch };
}

export async function deferRequestedBackstageInTx(
  tx: Tx, p: { idemp: string; entryId: string; topicId: string; convId: number; title: string; summary: string; rawSummary: string; quietEndsAt: number | null; redact: (s: string) => string; now: number },
) {
  const delivDoc = await tx.doc(ProactiveDeliveryDoc);
  const existing = findReusableBackstageDeliveryInDoc(delivDoc as never, p.idemp, p.topicId, p.convId);
  const recKey = existing?.key ?? (await admitProactiveDeliveryInTx(tx, { wakeId: p.idemp, target: p.topicId, conversationId: p.convId, generation: await allocateProactiveGenerationInTx(tx, p.idemp, p.topicId), track: "requested", situationId: p.idemp, situationKey: `backstage:${p.idemp}`, sourceApp: "kulo:backstage", sourceLabel: "Kulo", title: p.title, summary: p.summary, preExistingOwed: true, ruleIds: [], requestId: `kulo:backstage:${p.idemp}`, createdAt: p.now, updatedAt: p.now })).key;
  await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey, now: p.now, quietEndsAt: p.quietEndsAt });
  await settleBackstageReviewTaskInTx(tx, { candidateKey: p.entryId, now: p.now });
  await executeWorkHandoffInTx(tx, { id: p.entryId, key: p.idemp, topicId: p.topicId, conversationId: p.convId, disposition: "record", summary: p.rawSummary, redact: p.redact, now: p.now });
}

export async function resetBackstageReviewTaskInHarness(
  harness: Harness, candKey: string, hadPriorFp: string | undefined, reason: string, settle = false,
) {
  await harness.commit(async (tx) => {
    const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
    if (!settle) {
      if (hadPriorFp === undefined) delete b.lastInputFingerprints[candKey];
      else b.lastInputFingerprints[candKey] = hadPriorFp;
    }
    const t = b.reviewTasks?.[candKey];
    if (t) Object.assign(t, { status: (settle ? "settled" : "retry_pending") as BackstageReviewTaskRecord["status"], retryable: !settle, outcomeReason: reason, updatedAt: Date.now() });
    b.revision++;
  }, BG).catch(() => {});
}

export async function holdBackstageReviewTaskInFlight(
  harness: Harness, candKey: string, recKey: string | undefined,
  verdict: { reviewOutcome: BackstageReviewTaskRecord["lastOutcome"]; disposition: BackstageReviewTaskRecord["lastDisposition"]; draftText?: string; whyEvidence?: string; whyDelivery?: string; usedEvidenceSources?: BackstageReviewTaskRecord["usedEvidenceSources"]; usedEvidenceEventIds?: string[]; leaseToken?: string },
  fallbackLeaseToken?: string,
): Promise<string | undefined> {
  const snap = await harness.snapshot(BackstageBudgetDoc, BG);
  const cur = snap?.reviewTasks?.[candKey];
  if (verdict.leaseToken && cur?.leaseToken && cur.leaseToken !== verdict.leaseToken) return verdict.leaseToken;
  if (cur?.status === "in_flight" && cur.deliveryRecordKey === recKey && cur.leaseToken
      && cur.lastOutcome === verdict.reviewOutcome && cur.lastDisposition === verdict.disposition && cur.draftText === verdict.draftText
      && Date.now() - (cur.updatedAt ?? 0) < 30_000) {
    return cur.leaseToken;
  }
  return harness.commit(async (tx) => {
    const b = await tx.doc(BackstageBudgetDoc); ensureBackstageBudgetState(b);
    const t = b.reviewTasks?.[candKey];
    if (verdict.leaseToken && t?.leaseToken && t.leaseToken !== verdict.leaseToken) return verdict.leaseToken;
    if (!t || t.status === "settled") return t?.leaseToken;
    const leaseToken = t.leaseToken ?? verdict.leaseToken ?? fallbackLeaseToken;
    Object.assign(t, compact({
      status: "in_flight" as const, deliveryRecordKey: recKey ?? t.deliveryRecordKey,
      lastOutcome: verdict.reviewOutcome, lastDisposition: verdict.disposition, draftText: verdict.draftText ?? t.draftText,
      whyEvidence: verdict.whyEvidence ?? t.whyEvidence, whyDelivery: verdict.whyDelivery ?? t.whyDelivery,
      usedEvidenceSources: verdict.usedEvidenceSources ?? t.usedEvidenceSources,
      usedEvidenceEventIds: verdict.usedEvidenceEventIds ?? t.usedEvidenceEventIds,
      leaseToken, updatedAt: Date.now(),
    }));
    b.revision++;
    return leaseToken;
  }, BG).catch(() => verdict.leaseToken ?? fallbackLeaseToken);
}

export const collectBackstageForgottenTerms = (
  personalDoc: Readonly<PersonalityState> | undefined,
  projScope: string | null | undefined,
) => [...forgottenForScope(personalDoc, projScope ?? null, "relationship"), ...forgottenForScope(personalDoc, null, "relationship")];

export type DeferredBackstageDeliveryFields = Pick<
  ProactiveDeliveryRecord,
  | "deferredDraftText" | "deferredDisposition" | "deferredReviewOutcome"
  | "deferredWhyEvidence" | "deferredWhyDelivery" | "deferredUsedEvidenceSources" | "deferredSupplementaryEventIds"
>;

export function clearDeferredBackstageDraftOnRec(rec: DeferredBackstageDeliveryFields | undefined): void {
  if (!rec) return;
  delete rec.deferredDraftText;
  delete rec.deferredDisposition;
  delete rec.deferredReviewOutcome;
  delete rec.deferredWhyEvidence;
  delete rec.deferredWhyDelivery;
  delete rec.deferredUsedEvidenceSources;
  delete rec.deferredSupplementaryEventIds;
}

export async function persistQuietDeferredBackstageDraftInTx(
  tx: Tx,
  p: {
    recKey: string; taskCandKey: string; wakeId: string; topicId: string; convId: number; track: "requested" | "unrequested";
    disposition: "deliver" | "attach_next"; draftText: string; whyEvidence: string; whyDelivery: string;
    usedEvidenceSources: readonly CapturedEvidenceSource[]; supplementaryEventIds: readonly string[];
    quietEndsAt: number | null; now: number;
  },
): Promise<void> {
  const [budgetDoc, delivDoc] = await Promise.all([tx.doc(BackstageBudgetDoc), tx.doc(ProactiveDeliveryDoc)]);
  ensureBackstageBudgetState(budgetDoc);
  await deferProactiveDeliveryForQuietWindowInTx(tx, { recKey: p.recKey, now: p.now, quietEndsAt: p.quietEndsAt });
  const curRec = delivDoc.records?.[p.recKey];
  const revOutcome = p.disposition === "attach_next" ? ("prepared" as const) : ("publish_requested" as const);
  if (curRec) {
    Object.assign(curRec, {
      deliveryStatus: "deferred" as const,
      outcomeReason: "quiet_hours_deferred",
      disposition: p.disposition,
      deferredDraftText: p.draftText,
      deferredDisposition: p.disposition,
      deferredReviewOutcome: revOutcome,
      deferredWhyEvidence: p.whyEvidence,
      deferredWhyDelivery: p.whyDelivery,
      deferredUsedEvidenceSources: plainJson([...p.usedEvidenceSources]),
      deferredSupplementaryEventIds: [...p.supplementaryEventIds],
    });
  }
  const rotatedLease = `quiet-defer-${p.now}-${++budgetDoc.revision}`;
  const curTask = budgetDoc.reviewTasks?.[p.taskCandKey];
  (budgetDoc.reviewTasks ??= {})[p.taskCandKey] = compact({
    candidateKey: p.taskCandKey,
    fingerprint: curTask?.fingerprint ?? `defer:${p.wakeId}`,
    track: curTask?.track ?? p.track,
    status: "retry_pending" as const,
    leaseToken: rotatedLease,
    wakeId: p.wakeId,
    topicId: p.topicId,
    conversationId: p.convId,
    deliveryRecordKey: p.recKey,
    lastOutcome: revOutcome,
    lastDisposition: p.disposition,
    outcomeReason: "quiet_hours_deferred",
    draftText: p.draftText,
    whyEvidence: p.whyEvidence,
    whyDelivery: p.whyDelivery,
    usedEvidenceSources: plainJson([...p.usedEvidenceSources]),
    usedEvidenceEventIds: [...p.supplementaryEventIds],
    retryable: true,
    attempts: curTask?.attempts ?? 1,
    updatedAt: p.now,
  });
}

export async function claimExpiredBackstageDraftInTx(tx: Tx, rec: RecoverableBackstageDeliveryRec, now: number) {
  const [budgetDoc, delivDoc] = await Promise.all([tx.doc(BackstageBudgetDoc), tx.doc(ProactiveDeliveryDoc)]);
  ensureBackstageBudgetState(budgetDoc);
  const curRec = delivDoc.records?.[rec.key];
  const hasDeferredRecDraft = Boolean(curRec && (curRec.deferredDraftText !== undefined || curRec.deferredDisposition !== undefined));
  if (!curRec || curRec.deliveryStatus === "published" || Boolean(curRec.publicationRef) || curRec.reviewOutcome === "cancelled"
      || curRec.reviewOutcome === "silent_decided"
      || (curRec.reviewOutcome === "prepared" && curRec.disposition === "attach_next" && curRec.deliveryStatus !== "deferred" && !hasDeferredRecDraft)) {
    return { kind: "settled" as const };
  }
  const claimed = await claimExpiredBackstageDraftForRecoveryInTx(tx, {
    deliveryRecordKey: rec.key, wakeId: rec.wakeId, topicId: rec.target, now,
  });
  if (claimed) {
    const effDisp = (claimed.disposition && claimed.disposition !== "record" ? claimed.disposition : curRec.deferredDisposition) ?? claimed.disposition;
    return plainJson({
      kind: "claimed" as const, candidateKey: claimed.task.candidateKey, recoveryLeaseToken: claimed.recoveryLeaseToken,
      reviewOutcome: claimed.reviewOutcome, disposition: effDisp,
      draftText: claimed.draftText ?? curRec.deferredDraftText,
      whyEvidence: claimed.whyEvidence ?? curRec.deferredWhyEvidence ?? "recovered_persisted_backstage_review",
      whyDelivery: claimed.whyDelivery ?? curRec.deferredWhyDelivery ?? "租约超时后恢复已持久化幕后审议草稿",
      usedEvidenceSources: claimed.usedEvidenceSources?.length ? claimed.usedEvidenceSources : (curRec.deferredUsedEvidenceSources ?? []),
      usedEvidenceEventIds: claimed.usedEvidenceEventIds?.length ? claimed.usedEvidenceEventIds : (curRec.deferredSupplementaryEventIds ?? []),
    });
  }
  const fallbackCandKey = `wake:assistant_wake:${rec.wakeId}`;
  const found = budgetDoc.reviewTasks?.[fallbackCandKey] ?? Object.values(budgetDoc.reviewTasks ?? {}).find((t) =>
    Boolean(t && (t.deliveryRecordKey === rec.key || (t.wakeId === rec.wakeId && t.topicId === rec.target))));
  if (found?.status === "retry_pending" && found.resumeAt && found.resumeAt > now) return { kind: "active" as const };
  if (found && found.status === "in_flight" && typeof found.updatedAt === "number" && Number.isFinite(found.updatedAt) && now - found.updatedAt < backstageReviewLeaseMs(found)) {
    return { kind: "active" as const };
  }
  const canUseFound = Boolean(found && found.status !== "settled" && (found.lastOutcome === "publish_requested" || found.lastOutcome === "prepared" || found.lastOutcome === "silent_decided"));
  if (!canUseFound && !hasDeferredRecDraft) {
    return found?.status === "settled" ? { kind: "settled" as const } : { kind: "none" as const };
  }
  const recoveryLeaseToken = `recover-${now}-${++budgetDoc.revision}`;
  const candKey = found?.candidateKey ?? fallbackCandKey;
  const effDisp = (found && found.status !== "settled" && found.lastDisposition && found.lastDisposition !== "record" ? found.lastDisposition : curRec.deferredDisposition) ?? found?.lastDisposition ?? "deliver";
  const effOutcome = (found && found.status !== "settled" && found.lastOutcome ? found.lastOutcome : curRec.deferredReviewOutcome)
    ?? (effDisp === "attach_next" ? ("prepared" as const) : ("publish_requested" as const));
  const effDraft = (found && found.status !== "settled" ? found.draftText : undefined) ?? curRec.deferredDraftText;
  const effWhyEv = (found && found.status !== "settled" ? found.whyEvidence : undefined) ?? curRec.deferredWhyEvidence ?? "recovered_persisted_backstage_review";
  const effWhyDeliv = (found && found.status !== "settled" ? found.whyDelivery : undefined) ?? curRec.deferredWhyDelivery ?? "恢复已保存幕后审议草稿";
  const effSources = (found && found.status !== "settled" && found.usedEvidenceSources?.length ? found.usedEvidenceSources : undefined) ?? curRec.deferredUsedEvidenceSources ?? [];
  const effEvIds = (found && found.status !== "settled" && found.usedEvidenceEventIds?.length ? found.usedEvidenceEventIds : undefined) ?? curRec.deferredSupplementaryEventIds ?? [];
  if (found) {
    delete found.resumeAt;
    Object.assign(found, { leaseToken: recoveryLeaseToken, status: "in_flight" as const, updatedAt: Math.max(found.updatedAt ?? 0, now) });
  } else {
    (budgetDoc.reviewTasks ??= {})[candKey] = compact({
      candidateKey: candKey, fingerprint: `recover:${rec.wakeId}`, track: rec.track, status: "in_flight" as const,
      leaseToken: recoveryLeaseToken, wakeId: rec.wakeId, topicId: rec.target, conversationId: rec.conversationId,
      deliveryRecordKey: rec.key, lastOutcome: effOutcome, lastDisposition: effDisp, draftText: effDraft,
      whyEvidence: effWhyEv, whyDelivery: effWhyDeliv, usedEvidenceSources: effSources, usedEvidenceEventIds: effEvIds,
      retryable: true, attempts: 1, updatedAt: now,
    });
  }
  return plainJson({
    kind: "claimed" as const, candidateKey: candKey, recoveryLeaseToken,
    reviewOutcome: effOutcome, disposition: effDisp,
    draftText: effDraft, whyEvidence: effWhyEv, whyDelivery: effWhyDeliv,
    usedEvidenceSources: effSources, usedEvidenceEventIds: effEvIds,
  });
}
