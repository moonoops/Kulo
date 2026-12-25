import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "../ambient-model-service.js";
import { AssistantDoc, hasOpenSituationPromise, isAssistantAppActive, isHealthAppId, plainJson, type AssistantDurableState, type AssistantSituationRecord } from "../assistant-state.js";
import { BackstageBudgetDoc, ensureBackstageBudgetState, grantBackstageSubscriptionInTx, revokeBackstageSubscriptionInTx, verifyBackstageSubscriptionGrant, type BackstageSubscriptionGrant } from "../backstage-review.js";
import { verifyForegroundUserEntryInTx } from "../goal-convergence.js";
import { computeProactiveAuthEpoch } from "../proactive-delivery.js";
import { resolveScheduleCallerFromState, scheduleAuthorityDenied } from "../schedule-authority.js";
import { KuloSettingsDoc, type KuloDurableSettings } from "../settings.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "../settings-doc.js";
import { agentSelection, safeBackground } from "../specialist-models.js";
import { isActiveRootConversation, KuloStateDoc } from "../state.js";
import { filterRightRailCandidates, getObservedConnectorEpoch, setSubconsciousRuntimeModeInTx, SubconsciousTendingDoc, type SubconsciousRuntimeMode } from "../subconscious-tending.js";
import { memberGrantKey } from "../workspace-binding.js";
import { KuloHttpError } from "./errors.js";
import { compact } from "./validation.js";

const BS_REJECT_RE = /^(?:拒绝|不同意|不确认|取消|不要|别改|算了|暂不|no\b|reject\b|cancel\b|decline\b)/iu;
const BS_MODE_NEGATED_RE = /(?:不(?:要|用|必|同意|确认|开启|启用|打开|激活|允许)\s*(?:开启|启用|打开|激活|主动|幕后|后台|潜意识)|(?:不要|不用|不必|别)\s*(?:开|开启|启用|打开|激活)|暂不(?:开启|启用|打开)?|先不(?:开|开启|启用)?|先别|算了|取消(?:开启|启用)?|拒绝(?:开启|启用)?|\b(?:do\s+not|don't|never)\s+(?:enable|activate|turn\s+on|switch\s+on|start)\b)/iu;
const BS_GRANT_NEGATED_RE = /(?:不(?:要|用|必|同意|确认|允许|授权)|暂不|先不|先别|算了|取消|拒绝|撤回|\b(?:do\s+not|don't|never|not|cancel|reject|decline)\b)/iu;
const BS_QUESTION_RE = /[?？]|(?:吗|呢|星期几|几点|什么意思|怎么弄|为什么|怎么样|如何)\s*$/u;
const BS_DOMAIN_RE = /(?:幕后|后台|潜意识|主动整理|静默整理|幕后审议|后台审议|订阅推理|后台模型|幕后模型|\b(?:backstage|subconscious|background\s+(?:model|review)|ambient\s+model)\b)/iu;
const BS_ACTIVE_POSITIVE_RE = /(?:主动(?:\s*模式|\s*整理|\s*运行)?|开启|启用|打开|激活|\b(?:active(?:\s+mode)?|enable|activate|turn\s+on|switch\s+on)\b)/iu;
const BS_EXPLICIT_GRANT_POSITIVE_RE = /(?:同意|授权|批准|授予|允许\s*(?:调用|付费|计费|收费|扣费|直连|订阅|使用(?:主脑|远程|云端|付费))|(?:开启|启用|打开)\s*(?:付费|计费|订阅推理|主脑授权|费用授权)|\b(?:grant|agree|consent|approve|authorize|allow\s+(?:billing|paid|charge|subscription|direct|main\s+brain))\b)/iu;
const BS_SHADOW_OR_DISABLE_RE = /(?:影子(?:\s*模式)?|静默(?:\s*模式)?|关闭|停用|禁用|暂停|下线|\b(?:shadow(?:\s+mode)?|disable|disabled|turn\s+off|switch\s+off|off)\b)/iu;
const BS_FEE_OR_LOCAL_ONLY_FORBID_RE = /(?:不\s*(?:计费|收费|付费|扣费|花钱|消费)|(?:禁止|拒绝|不要|不用|不必|不允许|不同意|不授权|不开启|不启用|不使用|不接受|别|勿|免)\s*(?:收费|付费|扣费|计费|花钱|消费|调用|直连|授权|订阅|付费模型|远程模型|云端模型|后台模型|幕后模型)|(?:只|仅)\s*(?:用|使用|跑|运行|允许|启用|开启)\s*(?:本地(?:模型|小模型|推理)?|免费(?:模型)?)|撤销|撤回|取消授权|零费用|不花钱|免费|\b(?:forbid|prohibit|disallow|no\s+(?:fee|fees|charge|charging|paid|billing|cost|direct|remote|cloud|subscription)|free\s+only|local(?:\s+models?)?\s+only|only\s+(?:use\s+)?local(?:\s+models?)?|without\s+(?:billing|charge|charging|fee|fees|cost|paid)|revoke|decline)\b)/iu;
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

export type BudgetWithDirectGrant = { subscriptionGrant?: BackstageSubscriptionGrant; directApiGrant?: BackstageSubscriptionGrant };

const isLocalAmbientMode = (m: string | undefined): boolean => m === "local-managed" || m === "local";

export function inspectDirectBackstageGrant(
  choice: NonNullable<ReturnType<typeof agentSelection>>, settings: Readonly<KuloDurableSettings> | undefined,
  asst: Readonly<AssistantDurableState> | undefined, budget: Readonly<BudgetWithDirectGrant> | undefined, defaultProviderId?: string,
): { authorized: boolean; localAmbientConfigured?: boolean; route?: "direct_main_brain" | "kulo_provider_bg"; reason?: string; providerId: string; modelId: string; directKey?: string } {
  const providerId = choice.defaultProvider?.trim() || defaultProviderId || "kulo-gateway", modelId = choice.defaultModel?.trim() || "";
  const safeBg = settings ? safeBackground(settings, asst?.backgroundModel) : { mode: "off" as const, revision: 1 };
  const localAmbientConfigured = Boolean(isLocalAmbientMode(safeBg.mode) && safeBg.modelId?.trim() && asst?.backgroundModel.consent !== "declined");
  if (!modelId && safeBg.mode !== "kulo-provider") {
    return { authorized: false, localAmbientConfigured, reason: "main_model_unconfigured", providerId, modelId };
  }
  const sub = budget?.subscriptionGrant, dGrant = budget?.directApiGrant ?? sub;
  const subDeclinedDirect = sub?.consent === "declined" && !sub.clientId && !sub.providerId?.startsWith("acp:");
  if (asst?.backgroundModel.consent === "declined" || budget?.directApiGrant?.consent === "declined" || subDeclinedDirect) {
    return { authorized: false, localAmbientConfigured: false, reason: "backstage_model_declined", providerId, modelId };
  }
  const directKey = modelId ? memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" }, settings?.externalClients, settings?.model) : undefined;
  if (dGrant?.consent === "granted") {
    if (dGrant.clientId || dGrant.providerId?.startsWith("acp:") || !modelId || (dGrant.providerId && dGrant.providerId !== providerId)
        || (dGrant.modelId && dGrant.modelId !== modelId) || (dGrant.bindingKey && directKey && dGrant.bindingKey !== directKey)) {
      return { authorized: false, localAmbientConfigured, reason: "backstage_subscription_binding_drifted", providerId, modelId, directKey };
    }
    return { authorized: true, route: "direct_main_brain", providerId, modelId, directKey };
  }
  if (safeBg.mode === "kulo-provider" && safeBg.consent === "granted" && safeBg.providerId?.trim() && safeBg.modelId?.trim() && !safeBg.providerId.startsWith("acp:")) {
    return { authorized: true, route: "kulo_provider_bg", providerId: safeBg.providerId.trim(), modelId: safeBg.modelId.trim(), directKey: safeBg.bindingKey };
  }
  // Never treat `safeBg.mode === "local"` as a paid direct Main-Brain grant unless `dGrant?.consent === "granted"` matched above!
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
  const direct = inspectDirectBackstageGrant(choice, settings, asst, budget as BudgetWithDirectGrant | undefined, opts.defaultProviderId);
  if (!direct.authorized) {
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
  const extBudget = budget as typeof budget & BudgetWithDirectGrant;
  let subscriptionGrant = budget.subscriptionGrant;
  if (input.subscriptionConsent === "declined") {
    subscriptionGrant = await revokeBackstageSubscriptionInTx(tx, { roleId, now });
    extBudget.directApiGrant = { consent: "declined", revision: (extBudget.directApiGrant?.revision ?? 0) + 1, updatedAt: now };
  } else if (input.subscriptionConsent === "granted") {
    if (choice?.mainBrain) {
      subscriptionGrant = await grantBackstageSubscriptionInTx(tx, { consent: "granted", roleId, now });
    } else if (choice?.defaultModel?.trim()) {
      const providerId = choice.defaultProvider?.trim() || input.defaultProviderId || "kulo-gateway", modelId = choice.defaultModel.trim();
      const bindingKey = memberGrantKey({ defaultProvider: providerId, defaultModel: modelId, thinkingLevel: "off" }, settings.externalClients, settings.model);
      if (!bindingKey) throw new KuloHttpError(409, "backstage_subscription_unavailable", "无法为当前直连模型生成有效的授权绑定指纹。");
      subscriptionGrant = compact({ consent: "granted" as const, bindingKey, providerId, modelId, revision: (budget.subscriptionGrant?.revision ?? 0) + 1, updatedAt: now });
      budget.subscriptionGrant = subscriptionGrant; extBudget.directApiGrant = subscriptionGrant; budget.revision++;
    } else {
      throw new KuloHttpError(409, "backstage_subscription_unavailable", "请先为 Kulo 配置可用的模型后再授予幕后推理权限。");
    }
  }
  if (input.subconsciousMode === "active") {
    if (!choice) throw new KuloHttpError(409, "backstage_model_ungranted", "未配置可用主脑模型，无法开启潜意识主动模式。");
    if (choice.mainBrain) {
      const mb = choice.mainBrain, sub = subscriptionGrant;
      if (!sub || sub.consent !== "granted" || !sub.bindingKey || sub.providerId !== mb.provider || sub.modelId !== mb.modelId || sub.clientId !== mb.clientId) {
        throw new KuloHttpError(409, "backstage_model_ungranted", "开启潜意识主动模式前必须先授予当前订阅主脑的幕后推理权限。");
      }
    } else {
      const direct = inspectDirectBackstageGrant(choice, settings, asst, { subscriptionGrant, directApiGrant: extBudget.directApiGrant }, input.defaultProviderId);
      if (!direct.authorized && !direct.localAmbientConfigured) {
        throw new KuloHttpError(409, "backstage_model_ungranted", "后台模型已关闭且未授予幕后推理费用权限，无法开启潜意识主动模式。");
      }
    }
  }
  const mode = input.subconsciousMode
    ? await setSubconsciousRuntimeModeInTx(tx, input.subconsciousMode)
    : ((await tx.doc(SubconsciousTendingDoc)).mode === "active" ? "active" : "shadow");
  return compact({ mode, subscriptionGrant });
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
  && !asstDoc.mutedApps?.includes(src.sourceApp) && !asstDoc.mutedApps?.includes(src.sourceApp.split(":")[0]!)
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
