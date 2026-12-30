import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { EscalationPayload } from "./assistant-sorter.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantLedger, SorterRecipient, StoredAssistantDigest, StoredAssistantEvent } from "./assistant-ledger.js";
import {
  addRecoveredMatches, admitRules, checkItemDeliveryReceiptInTx, claimEvents, deliverOrDeferCardAlert,
  dispatchRecipients, doesItemMatchOutgoingEvent, eventReceiptKeys, inspectItemDeliveryReceipt,
  mergeEscalationPayload, ruleVersion, sameDispatchRule, settleCardWatchRulesInTx, unclassifiedEventKey,
} from "./assistant-delivery.js";
import * as Pr from "./assistant-proactive.js";
import { isCriticalSafetyAlert } from "./assistant-proactive-guard.js";
import { cancelProactiveDeliveriesForDeletedEventsInTx, ProactiveDeliveryDoc } from "./proactive-delivery.js";
import { evaluateEffectiveQuietWindow } from "./quiet-window.js";
import * as S from "./assistant-state.js";
import { ChatAttachmentGrantsDoc } from "./chat-attachment-deliveries.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { DeliveryReceiptDoc, writeDeliveryReceipt, type DeliveryAck, type DeliveryIntent } from "./delivery-receipts.js";
import { publicationMemoryScopeInTx } from "./native-memory-scope.js";
import { applyTopicPreview, ensureDefaultRootTopic, KuloStateDoc, listSortedTopics, summarizeTopicPreview, type KuloDurableState } from "./state.js";
import { ContentPublicationEntry, type ContentPublicationData } from "./ui-cards.js";
import { evaluateAssistantProactiveAdmission } from "./work-continuity.js";

export { AssistantSorter } from "./assistant-sorter.js";
export { AssistantEchoSuppressor, ECHO_DEFAULT_TTL_MS } from "./assistant-echo.js";
export { MAX_SORTER_PROMPT_EVENTS, sorterEventText } from "./assistant-sorter-input.js";
export { parseCoordinatorDecision, parseSorterOutput, situationIdFromKey, type CoordinatorDecision, type SorterParsedResult } from "./assistant-state.js";

function failHttp(status: number, code: string, msg: string): never { throw new KuloHttpError(status, code, msg); }
const unref = <T extends NodeJS.Timeout>(t: T): T => t.unref();
const snapItems = (doc: S.AssistantDurableState, now: number) => ({ revision: doc.assistantRevision, items: S.selectActiveAssistantItems(doc.items, now) });

// --- Coordinator & Right-Rail Item Actions ---
type ItemAck = DeliveryAck & { itemId?: string };
type ItemsSnap = { revision: number; items: P.AssistantItemView[] };
interface CoordinatorHost {
  available?: import("./ongoing-plan.js").PlanAuthority; now?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  getProactivePreferencesText?: () => string | undefined | Promise<string | undefined>;
  harness: Harness; ledger: AssistantLedger; ambientModel: AmbientModelService;
  agentName(): string; redact(t: string): string; envDisplayName(id: string): string | undefined;
  isForegroundBusy(): boolean; canMutateState?(): boolean; canEmitNotification?(): boolean;
  createDetachedOrchestratorConversation(ctx: Context): Promise<{ id: ConversationId }>;
  onItemsChanged(rev: number, items: P.AssistantItemView[]): void;
  onTopicsChanged(topics: P.TopicSummary[]): void; onTopicContentChanged?(id: string): void;
  onMutedAppsChanged?(apps: string[]): void;
  materializeSnapshot?(ref: string, convId: number): Promise<P.ChatAttachment | undefined>;
  executePendingAction?(action: P.AssistantPendingAction): Promise<{ ok: boolean; preDispatch?: boolean; error?: string }>;
  considerUrgency?(situationId: string, topicId: string, eventIds: readonly string[], requiresRule: boolean, approved: () => void): void;
  executeProactiveWake?(i: Pr.ExecuteProactiveWakeInput): Promise<Pr.ExecuteProactiveWakeOutcome>;
  reconcileProactiveDeliveries?(ctx: Context): Promise<void>;
  onCardAlertNotification?(i: { situationId: string; topicId?: string; title: string; summary: string; isCritical?: boolean; notificationId?: string }): boolean | void;
  onAlertSurfaced?(e: { situationId: string; kind: P.AssistantItemKind; sourceApp: string; sourceLabel: string; title: string; summary: string; urgency: "low" | "normal" | "high" }): void;
  onBackgroundActivitySettled?(topicId: string): void;
}
const CONFLICT_MSG = "提醒卡片已更新，请刷新重试。";
const hasLiveTopic = (st: Readonly<KuloDurableState> | undefined, id?: string): id is string =>
  Boolean(id && st?.topics?.[id] && !st.topics[id]!.deletedAt);

export class AssistantCoordinator {
  readonly #inFlight = new Set<string>();
  readonly #promises = new Set<Promise<void>>();
  readonly #pending = new Map<string, EscalationPayload[]>();
  readonly #lifetime = new AbortController();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #quietTimer: ReturnType<typeof Pr.createCoordinatorQuietTimer>;
  #expiryTimer?: NodeJS.Timeout;
  #pruneInFlight: Promise<number> | null = null;
  #closed = false;
  constructor(private readonly host: CoordinatorHost) { this.#quietTimer = Pr.createCoordinatorQuietTimer(host, () => this.#now(), () => this.#blocked()); }
  syncQuietResumeTimer = (forceFlush = false) => this.#quietTimer.sync(forceFlush);
  #now = () => this.host.now?.() ?? Date.now();
  #rd = (s: string, n: number) => this.host.redact(s).slice(0, n);
  #gated = () => this.host.canMutateState?.() === false;
  #blocked = (ignoreGate = false) => this.#closed || (!ignoreGate && this.#gated());
  #emitItems = (c?: ItemsSnap) => c && this.host.onItemsChanged(c.revision, c.items);
  #surface = (sitId: string, kind: P.AssistantItemKind, d: StoredAssistantDigest, title: string, summary: string) =>
    this.host.onAlertSurfaced?.({ situationId: sitId, kind, sourceApp: d.appId, sourceLabel: d.appLabel, title, summary, urgency: d.urgency });
  #reviewAlert(id: string, target: string, d: StoredAssistantDigest, watched: boolean) {
    this.host.considerUrgency?.(id, target, d.eventIds, watched,
      () => this.#surface(id, "alert", d, "Kulo", "有一件需要尽快处理的事。"));
  }
  async #commitItems<T>(fn: (doc: S.AssistantDurableState, now: number, tx: Tx) => T | null | Promise<T | null>, ctx: Context = BG): Promise<T | null> {
    const res = await this.host.harness.commit(async (tx) => {
      const doc = await tx.doc(S.AssistantDoc), now = this.#now(), val = await fn(doc, now, tx);
      return val === null ? null : { val, changed: snapItems(doc, now) };
    }, ctx);
    if (!res) return null;
    this.#emitItems(res.changed);
    return res.val;
  }
  async start(ctx: Context = BG) {
    if (this.#closed) return;
    await this.reconcileDispatchedActions(ctx);
    await this.host.reconcileProactiveDeliveries?.(ctx);
    await this.syncQuietResumeTimer(false);
    await this.pruneExpiredItems(ctx, { ignoreGate: true });
    if (!this.#closed && !this.#expiryTimer)
      this.#expiryTimer = unref(setInterval(() => void this.pruneExpiredItems(BG).catch(() => {}), 5 * 60_000));
  }
  enqueueEscalation(input: EscalationPayload) {
    if (this.#closed) return;
    const key = input.digest.situationKey;
    if (this.#inFlight.has(key)) return this.#push(key, input);
    const urgent = input.digest.urgency === "high" || Boolean(input.matchedRuleIds?.length);
    if (this.#gated() || (!urgent && this.host.isForegroundBusy())) return this.#defer(key, input);
    this.#start(key, input);
  }
  async #isQueuedWithoutListener(pending: readonly { recKey: string; identity: { generation: number; notificationId: string } }[]): Promise<boolean> {
    if (!pending.length || this.host.canEmitNotification?.() !== false) return false;
    const doc = await this.host.harness.snapshot(ProactiveDeliveryDoc, BG).catch(() => undefined);
    return pending.every((p) => {
      const r = doc?.records?.[p.recKey];
      return Boolean(
        r && r.generation === p.identity.generation && r.notificationId === p.identity.notificationId
        && r.reviewOutcome !== "cancelled" && r.supersededAt === undefined && r.supersededByKey === undefined
        && r.notificationPending === true && r.notifiedAt === undefined && r.title !== "[已删除]",
      );
    });
  }
  async waitIdle() {
    while (this.#inFlight.size || this.#pending.size || this.#pruneInFlight)
      await new Promise((r) => setTimeout(r, 25));
  }
  async close() {
    this.#closed = true;
    this.#quietTimer.close();
    clearInterval(this.#expiryTimer);
    this.#expiryTimer = undefined;
    this.#pending.clear();
    this.#timers.forEach(clearTimeout);
    this.#lifetime.abort();
    this.#timers.clear();
    const wait = [...this.#promises, ...(this.#pruneInFlight ? [this.#pruneInFlight] : [])];
    if (!wait.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(wait), new Promise<void>((r) => { timer = unref(setTimeout(r, 2_000)); })])
      .finally(() => clearTimeout(timer));
  }
  #pump(key: string) {
    const q = this.#pending.get(key);
    if (!q || this.#closed || this.#inFlight.has(key)) return;
    if (this.#gated()) return this.#schedDefer(key);
    const next = q.shift()!;
    if (!q.length) this.#pending.delete(key);
    this.#start(key, next);
  }
  #push(key: string, input: EscalationPayload) {
    const queue = this.#pending.get(key) ?? [], last = queue.at(-1);
    // Preserve independent authorization snapshots. Merging two classified
    // digests could send one recipient data intended only for another.
    if (last && !last.decision && !input.decision) queue[queue.length - 1] = mergeEscalationPayload(last, input);
    else if (!queue.some((q) => q.digest.id === input.digest.id)) queue.push(input);
    this.#pending.set(key, queue);
  }
  #defer(key: string, input: EscalationPayload) { this.#push(key, input); this.#schedDefer(key); }
  #schedDefer(key: string) {
    if (this.#closed || this.#timers.has(key)) return;
    this.#timers.set(key, unref(setTimeout(() => { this.#timers.delete(key); this.#pump(key); }, 4_000)));
  }
  #start(key: string, input: EscalationPayload) {
    if (this.#closed || this.#inFlight.has(key)) return;
    this.#inFlight.add(key);
    const run = this.#dispatch(key, input).catch((e) => {
      if (!this.#closed) console.warn("[KuloAssistant] 未完成投递，保留检查记录", this.#rd(String(e), 160));
    }).finally(() => { this.#inFlight.delete(key); this.#promises.delete(run); this.#pump(key); });
    this.#promises.add(run);
  }

  async #dispatch(sitKey: string, input: EscalationPayload) {
    if (!input.decision) {
      if (await this.#evaluate(sitKey, input) === "deferred") this.#defer(sitKey, input);
      return;
    }
    const snap = await this.host.harness.snapshot(S.AssistantDoc, BG);
    const targets = dispatchRecipients(input.decision, snap?.watchRules ?? []);
    const results: SorterRecipient[] = [];
    for (const target of targets) {
      if (this.#closed) return;
      results.push(target);
      try {
        const delivered = await this.#evaluate(sitKey, input, target, results);
        if (delivered === "deferred") {
          this.#defer(sitKey, { ...input, recovered: true });
          return;
        }
        if (delivered) target.outcome = "delivered";
      } catch (err) {
        target.outcome = "failed";
        target.reason = "delivery_failed";
        if (!this.#closed) console.warn("[KuloAssistant] 目标投递失败，保留记录", this.#rd(String(err), 160));
      }
    }
    const outcome = results.some((r) => r.outcome === "failed") ? "failed"
      : input.decision.pendingRuleVersions ? "unresolved"
      : results.some((r) => r.outcome === "delivered" || r.outcome === "deduplicated") ? "delivered"
      : results.some((r) => r.outcome === "invalid") ? "invalid" : "suppressed";
    if (input.dispatchIds?.length && !this.#closed) await this.host.ledger.settleDispatch(input.dispatchIds, outcome, results);
    if (!this.#closed) this.host.onBackgroundActivitySettled?.(targets[0]?.topicId ?? "root");
  }

  async #evaluate(sitKey: string, input: EscalationPayload, recipient?: SorterRecipient, results?: SorterRecipient[]) {
    if (this.#closed) return;
    if (this.#gated()) return "deferred";
    const h = this.host, d = input.digest, now = this.#now(), cleanKey = this.#rd(sitKey, 160);
    const scoped = !!recipient?.ruleIds.length;
    const snap = await h.harness.snapshot(S.AssistantDoc, BG);
    const baseId = S.situationIdFromKey(cleanKey);
    const named = scoped && (recipient!.topicId !== "root" || snap?.situations?.[baseId]?.linkedTopicId);
    const sitId = named ? S.situationIdFromKey(JSON.stringify([cleanKey, recipient!.topicId])) : baseId;
    if (recipient) recipient.situationId = sitId;
    const available = () => h.ledger.eventsAvailable(input.events.map((e) => e.id));
    if (!S.isAssistantAppActive(snap, d.appId) || (recipient && !await available())) {
      if (recipient) { recipient.outcome = "invalid"; recipient.reason = "source_revoked"; }
      return;
    }
    const priorSit = snap!.situations?.[sitId] ?? (recipient ? undefined : S.findSituationByKey(snap!, cleanKey));
    const matterIdentity = input.matterIdentity ?? (input.events.length ? S.buildAssistantMatterIdentity(input.events) : priorSit?.matterIdentity);
    const incomingMsgIds = S.collectIncomingMessageIds(input.events);
    const activeItems = S.selectActiveAssistantItems(snap!.items, now);
    const activeRules = (snap!.watchRules ?? []).filter((r) => Pr.isWatchRuleActiveAt(r, now)), ruleById = new Map(activeRules.map((r) => [r.id, r]));
    const target = scoped ? recipient!.topicId : priorSit?.linkedTopicId ?? "root";
    const eventRuleCtx = { events: input.events, sourceApp: d.appId };
    const requested = recipient?.ruleIds ?? input.matchedRuleIds ?? [];
    const preIds = requested.filter((id) => {
      const r = ruleById.get(id);
      if (!r || (r.targetTopicId ?? "root") !== target) return false;
      if (recipient && !sameDispatchRule(r, input.decision)) return false;
      return S.doesWatchRuleStructurallyMatchEvents(r, input.events, d.appId);
    });
    const evalStruct = input.events.length
      ? Pr.evaluateWatchRulesForEvents(activeRules.filter((r) => (r.targetTopicId ?? "root") === target), input.events, now)
      : { deterministicMatches: [] as P.AssistantWatchRule[], semanticCandidates: [] as P.AssistantWatchRule[] };
    const directDetIds = !input.decision ? evalStruct.deterministicMatches.map((r) => r.id) : [];
    const effectivePreIds = [...new Set([...preIds, ...directDetIds])];
    const hasDet = directDetIds.length > 0 || preIds.some((id) => input.deterministicRuleIds?.includes(id));
    const isRequested = effectivePreIds.length > 0;
    const isPreCritical = isCriticalSafetyAlert({ sourceApp: d.appId, title: input.decision?.title ?? d.appLabel, summary: d.digest })
      || input.events.some((e) => isCriticalSafetyAlert({ sourceApp: e.appId, title: e.title, summary: e.body }));

    const origEvents = input.events;
    const origMatter = matterIdentity;
    // Stage 2 Pre-Delivery Live Outgoing Reply Recheck (exempt mandatory deterministic watch rules & critical safety alerts, `#56` B4)
    const liveOutgoing: S.OutgoingResolutionEval = origEvents.length
      ? await h.ledger.inspectOutgoingResolution({ events: origEvents, situationKey: cleanKey, matter: origMatter })
      : { replied: false, settled: false };
    if (liveOutgoing.replied && liveOutgoing.settled && !hasDet && !isPreCritical) {
      await this.#commitItems((doc, ts) => S.settleSituationAnchorsInDoc(doc, {
        situationId: sitId, sourceApp: d.appId, matter: origMatter, settledMessageIds: liveOutgoing.settledMessageIds ?? incomingMsgIds, now: ts,
      }));
      if (recipient) { recipient.outcome = "suppressed"; recipient.reason = "already_replied"; }
      return;
    }
    let activeBatchEvents = !hasDet && !isPreCritical && liveOutgoing.settledEventIds?.length && liveOutgoing.unsettledEvents?.length ? liveOutgoing.unsettledEvents : origEvents;
    let effMatter = activeBatchEvents !== origEvents ? (S.buildAssistantMatterIdentity(activeBatchEvents) ?? origMatter) : origMatter;
    let effIncomingMsgIds = activeBatchEvents !== origEvents ? S.collectIncomingMessageIds(activeBatchEvents) : incomingMsgIds;
    const partialPromiseEv = (liveOutgoing.replied && !liveOutgoing.settled ? liveOutgoing.promiseEvent : undefined)
      ?? (!origEvents.length ? input.outgoingPromiseEvent : undefined);
    const keys = recipient && eventReceiptKeys(input.events, target, input.decision?.candidateRules ? undefined : requested);
    if (recipient) {
      recipient.topicId = target;
      if (keys?.length && (input.recovered || input.events.some((e) => e.pendingRuleVersions))) {
        const receipts = await Promise.all(keys.map((k) => h.harness.snapshot(DeliveryReceiptDoc, k, BG)));
        if (receipts.every((r) => (r?.phase === "complete" || r?.phase === "admitted") && !(r.ack as { cancelled?: unknown })?.cancelled)) {
          if (preIds.length) {
            await h.harness.commit(async (tx) => {
              const doc = await tx.doc(S.AssistantDoc);
              if (S.isAssistantAppActive(doc, d.appId) && await available()) {
                await addRecoveredMatches(tx, doc, keys, preIds.map((id) => ruleById.get(id)!), target, sitId, this.#now(), h.available, d.eventIds, eventRuleCtx);
              }
            }, BG);
          }
          recipient.outcome = "deduplicated";
          return;
        }
      }
      if (requested.length && !preIds.length) { recipient.outcome = "invalid"; recipient.reason = "rules_changed"; return; }
      if (preIds.length < requested.length) {
        results?.push({ topicId: target, ruleIds: requested.filter((id) => !preIds.includes(id)), outcome: "invalid", reason: "rules_changed" });
        recipient.ruleIds = preIds;
      }
    }
    if (input.decision && priorSit?.status === "dismissed" && priorSit.updatedAt >= input.decision.startedAt) {
      if (recipient) recipient.reason = "dismissed";
      return;
    }
    if (partialPromiseEv) {
      const pBody = partialPromiseEv.body.trim().slice(0, 140);
      const pTitle = this.#rd(input.decision?.title || d.appLabel, 80);
      const pSummary = this.#rd(`已回复，仍需跟进「${pBody}」。需要提醒时，可以告诉我时间。`, 240);
      let pPrefsText: string | undefined, pPrefsErr = false;
      if (effectivePreIds.length) { try { pPrefsText = await h.getProactivePreferencesText?.(); } catch { pPrefsErr = true; } }
      const committedPromise = await this.#commitItems(async (doc, ts, tx) => {
        S.ensureAssistantState(doc);
        if (!S.isAssistantAppActive(doc, d.appId)) return null;
        const pRules = effectivePreIds.map((id) => doc.watchRules?.find((r) => r.id === id))
          .filter((r): r is P.AssistantWatchRule => Boolean(r && Pr.isWatchRuleActiveAt(r, ts) && S.doesWatchRuleStructurallyMatchEvents(r, origEvents, d.appId)));
        if (keys && (!await admitRules(tx, doc, preIds.map((id) => ruleById.get(id)!), target, ts, h.available, false, eventRuleCtx) || !await available())) {
          if (recipient) { recipient.outcome = "invalid"; recipient.reason = "admission_revoked"; }
          return null;
        }
        if (keys && !await claimEvents(tx, keys, ts, effectivePreIds)) {
          if (pRules.length) await addRecoveredMatches(tx, doc, keys, pRules, target, sitId, ts, h.available, d.eventIds, eventRuleCtx);
          if (recipient) recipient.outcome = "deduplicated";
          return null;
        }
        const recheckOut = origEvents.length
          ? await h.ledger.inspectOutgoingResolution({ events: origEvents, situationKey: cleanKey, matter: origMatter })
          : undefined;
        if (recheckOut?.replied && recheckOut.settled && !hasDet && !isPreCritical) {
          S.settleSituationAnchorsInDoc(doc, {
            situationId: sitId, sourceApp: d.appId, matter: origMatter,
            settledMessageIds: recheckOut.settledMessageIds ?? incomingMsgIds, now: ts,
          });
          if (recipient) { recipient.outcome = "suppressed"; recipient.reason = "already_replied"; }
          return null;
        }
        const pCardEvents = !hasDet && !isPreCritical && recheckOut?.settledEventIds?.length && recheckOut.unsettledEvents?.length
          ? recheckOut.unsettledEvents
          : (recheckOut ? origEvents : activeBatchEvents);
        const pCardMatter = pCardEvents !== origEvents ? (S.buildAssistantMatterIdentity(pCardEvents) ?? origMatter) : origMatter;
        const pCardIncomingIds = pCardEvents !== origEvents ? S.collectIncomingMessageIds(pCardEvents) : incomingMsgIds;
        S.upsertAssistantCardInDoc(doc, compact({
          situationId: sitId, situationKey: cleanKey, kind: "alert" as const, sourceApp: d.appId,
          matterIdentity: pCardMatter, incomingMessageIds: pCardIncomingIds,
          linkedTopicId: keys && target !== "root" ? target : undefined,
          sourceLabel: d.appLabel, title: pTitle, summary: pSummary, eventIds: d.eventIds, now: ts,
        }));
        S.mergeOutgoingResolutionIntoSituationInDoc(doc, sitId, recheckOut ? [recheckOut] : [liveOutgoing], recheckOut ? (!recheckOut.settled ? recheckOut.promiseEvent : undefined) : partialPromiseEv);
        doc.situations[sitId]!.status = "open";
        const settled = pRules.length ? await settleCardWatchRulesInTx(tx, doc, {
          matchedRules: pRules, effectivePreIds, hasKeys: Boolean(keys), receiptKeys: keys || undefined,
          expectAlertNotification: Boolean(h.onCardAlertNotification), isCritical: isPreCritical, track: "requested",
          now: ts, topicId: target, situationId: sitId, situationKey: cleanKey,
          sourceApp: d.appId, sourceLabel: d.appLabel, title: pTitle, summary: pSummary, eventIds: d.eventIds,
          proactivePreferencesText: pPrefsText, prefsReadFailed: pPrefsErr, ledgerDbPath: h.ledger.dbPath,
        }) : undefined;
        return { sitId, topicId: doc.situations[sitId]?.linkedTopicId, pRules, settled };
      });
      if (!committedPromise) return false;
      if (recipient) recipient.reason = "partial_reply_obligation";
      if (committedPromise.settled) {
        if (committedPromise.settled.quietDeferred) {
          if (!pPrefsErr) this.#reviewAlert(sitId, target, d, true);
          await this.#quietTimer.sync(false);
          return true;
        }
        const res = await deliverOrDeferCardAlert(h.harness, {
          sitId, sitKey: cleanKey, kind: "alert", topicId: committedPromise.topicId, targetTopicId: target,
          sourceApp: d.appId, sourceLabel: d.appLabel, title: pTitle, summary: pSummary, eventIds: d.eventIds,
          isCritical: isPreCritical, track: "requested", matchedRuleIds: committedPromise.pRules.map((r) => r.id),
          ruleVersions: Object.fromEntries(committedPromise.pRules.map((r) => [r.id, ruleVersion(r)])),
          timezone: snap?.quietHours?.timezone, ledgerDbPath: h.ledger.dbPath, getPreferencesText: h.getProactivePreferencesText,
          verifySourceEvents: (ids, vers) => h.ledger.verifySourceEvents(ids, vers),
          pendingDeliveries: committedPromise.settled.pendingDeliveries, continuousRules: committedPromise.settled.continuousRules,
          syncQuietTimer: () => this.#quietTimer.sync(false), onCardAlertNotification: (ev) => h.onCardAlertNotification?.(ev),
          now: () => this.#now(),
        });
        if (res === "rejected" && !(await this.#isQueuedWithoutListener(committedPromise.settled.pendingDeliveries))) {
          if (recipient) { recipient.outcome = "invalid"; recipient.reason = "source_revoked"; }
          return false;
        }
        if (res === "deferred" && !pPrefsErr) this.#reviewAlert(sitId, target, d, true);
        if (res === "delivered") this.#surface(sitId, "alert", d, pTitle, pSummary);
        else if (recipient) recipient.reason = res === "deferred" ? "quiet_card" : "card";
      }
      return true;
    }

    // MF-05: Coordinator model may ONLY intersect/narrow pre-authorized candidate rules that structurally match this event & target.
    const candidateRulesForCoord = input.decision
      ? effectivePreIds.map((id) => ruleById.get(id)).filter((r): r is P.AssistantWatchRule => Boolean(r))
      : [...new Map([...effectivePreIds.map((id) => ruleById.get(id)).filter((r): r is P.AssistantWatchRule => Boolean(r)), ...evalStruct.semanticCandidates].map((r) => [r.id, r])).values()];
    const allowedCoordRuleIds = new Set(candidateRulesForCoord.map((r) => r.id));

    let dec: S.CoordinatorDecision;
    if (input.decision && (input.rulesOnly || isRequested)) {
      dec = { action: !hasDet && input.decision.suggested === "verify" ? "wake_chat" : "upsert_card",
        kind: hasDet || d.urgency === "high" ? "alert" : "fyi", title: input.decision.title, summary: d.digest };
    } else if (input.decision?.cardKind && !priorSit && !isPreCritical && activeBatchEvents === origEvents) {
      dec = { action: "upsert_card", kind: input.decision.cardKind, title: input.decision.title, summary: d.digest };
    } else {
      const { items: recentDigests, truncated } = await h.ledger.recentDigests({ sinceMs: now - 8 * 3_600_000, limit: 60 });
      const userContent = S.buildCoordinatorPromptPayload(compact({
        digest: d, events: input.events, recentDigests, truncated, activeItems,
        sorterTitle: input.decision?.title, sorterSuggested: input.decision?.suggested,
        watchRulesPrompt: Pr.formatWatchRulesForPrompt(candidateRulesForCoord) || undefined,
        matchedRuleIds: effectivePreIds.length ? effectivePreIds : undefined,
      }));
      dec = await h.ambientModel.completeZeroToolJson({
        diagnosticPurpose: "assistant_coordinator", signal: this.#lifetime.signal,
        systemPrompt: S.COORDINATOR_SYSTEM_PROMPT, userContent, maxTokens: 900,
      }).then((raw) => S.parseCoordinatorDecision(raw, allowedCoordRuleIds))
        .catch(() => {
          if (input.decision && (d.urgency === "high" || d.appId === "home-assistant" || d.category === "security")) {
            return {
              action: input.decision.suggested === "verify" ? "wake_chat" : "upsert_card",
              kind: "alert", title: input.decision.title || d.appLabel, summary: d.digest,
            };
          }
          return S.fallbackCoordinatorDecision(d, { hasMatchedRule: isRequested });
        });
    }
    if (this.#closed) return;
    const modelAuthorizedIds = (dec.matchedRuleIds ?? []).filter((id) => allowedCoordRuleIds.has(id));
    const matchedRules = [...new Set([...effectivePreIds, ...modelAuthorizedIds])]
      .map((id) => ruleById.get(id))
      .filter((r): r is P.AssistantWatchRule => r !== undefined && S.doesWatchRuleStructurallyMatchEvents(r, input.events, d.appId));
    if (!input.decision && hasDet && dec.action !== "resolve_item") dec = { ...dec, action: "wake_chat", kind: "alert" };
    const rawTitle = dec.title || input.decision?.title || d.appLabel, rawSummary = dec.summary || d.digest;
    const title = this.#rd(rawTitle, 80), summary = this.#rd(rawSummary, 300);
    const isCritical = isPreCritical || isCriticalSafetyAlert({ sourceApp: d.appId, title, summary });
    // Post-inference live outgoing recheck on the FULL original batch BEFORE any ignore/FYI/resolve exit (`#101` Row 4).
    const postCoordOut = origEvents.length
      ? await h.ledger.inspectOutgoingResolution({ events: origEvents, situationKey: cleanKey, matter: origMatter })
      : undefined;
    if (postCoordOut?.replied && postCoordOut.settled && !hasDet && !isCritical) {
      await this.#commitItems((doc, ts) => S.settleSituationAnchorsInDoc(doc, {
        situationId: sitId, sourceApp: d.appId, matter: origMatter,
        settledMessageIds: postCoordOut.settledMessageIds ?? incomingMsgIds, now: ts,
      }));
      if (recipient) { recipient.outcome = "suppressed"; recipient.reason = "already_replied"; }
      return;
    }
    if (postCoordOut && !hasDet && !isCritical) {
      activeBatchEvents = postCoordOut.settledEventIds?.length && postCoordOut.unsettledEvents?.length
        ? postCoordOut.unsettledEvents
        : origEvents;
      effMatter = activeBatchEvents !== origEvents ? (S.buildAssistantMatterIdentity(activeBatchEvents) ?? origMatter) : origMatter;
      effIncomingMsgIds = activeBatchEvents !== origEvents ? S.collectIncomingMessageIds(activeBatchEvents) : incomingMsgIds;
    }
    const latestPreCommitOut = postCoordOut ?? liveOutgoing;
    const openPromiseEv = (!latestPreCommitOut.settled ? latestPreCommitOut.promiseEvent : undefined)
      ?? (!origEvents.length ? input.outgoingPromiseEvent : undefined);
    const hasOpenPromise = Boolean(
      openPromiseEv || Object.values(latestPreCommitOut.anchorPromises ?? {}).some((p) => (p.completedAt ?? 0) < p.promisedAt),
    );
    if ((dec.action === "ignore" || dec.action === "resolve_item") && hasOpenPromise) {
      dec = { ...dec, action: "upsert_card", kind: "alert", title: rawTitle, summary: rawSummary };
    }
    if (dec.action === "ignore") return;
    if (this.#gated()) return "deferred";
    const snapRef = [...input.events].reverse().find((e) => e.snapshotRef)?.snapshotRef;
    const envName = input.events.at(-1) ? h.envDisplayName(input.events.at(-1)!.envId) : undefined;
    // Unrequested right-rail noise guard: drop low-urgency or crowded unmerged passive FYI items (never drop open promises).
    if (!isRequested && !matchedRules.length && !isCritical && !hasOpenPromise && dec.action === "upsert_card") {
      const candKind = dec.kind ?? (d.urgency === "high" ? "alert" : "fyi");
      if (candKind === "fyi") {
        if (d.urgency === "low") return;
        const passiveCount = activeItems.filter((x) => !P.isAssistantDecisionItem(x)).length;
        if (passiveCount >= 3 && !dec.itemId && !activeItems.some((x) => x.situationId === sitId)) return;
      }
    }
    if (dec.action === "resolve_item") {
      await this.#commitItems((doc, ts) => S.resolveAssistantItemInDoc(doc, (i) =>
        (i.id === (dec.itemId ?? `asst-${sitId}`) || i.situationId === sitId)
        && S.canCoordinatorOperateOnItem({ mode: "resolve", item: i, itemSituation: doc.situations[i.situationId], incomingApp: d.appId, incomingMatter: effMatter, targetTopicId: target }), ts));
      return;
    }
    let prefsText: string | undefined, prefsErr = false;
    try { prefsText = await h.getProactivePreferencesText?.(); } catch { prefsErr = true; }
    const track = isRequested || matchedRules.length > 0 || hasOpenPromise ? "requested" : "unrequested";
    const { evaluation: prefEval } = prefsErr
      ? { evaluation: { allowed: true, action: "defer_quiet_hours" as const, reason: undefined } }
      : await evaluateAssistantProactiveAdmission(h.harness, {
          ledgerDbPath: h.ledger.dbPath, getPreferencesText: () => prefsText, track, isCritical, topicId: target,
          sourceApp: d.appId, sender: input.events.at(-1)?.sender, title, summary, nowMs: this.#now(), timezone: snap?.quietHours?.timezone,
        });
    if (!prefEval.allowed && prefEval.action !== "defer_quiet_hours") {
      if (recipient) { recipient.outcome = "suppressed"; recipient.reason = prefEval.reason ?? "proactive_preferences_suppressed"; }
      return;
    }
    const liveQh = (await h.harness.snapshot(S.AssistantDoc, BG))?.quietHours ?? snap?.quietHours;
    const realQuiet = prefsErr ? { quiet: true } : evaluateEffectiveQuietWindow({
      nowMs: this.#now(), quietHours: liveQh, proactivePreferencesText: prefsText, isCritical, isWatchRule: matchedRules.length > 0, timezone: liveQh?.timezone,
    });
    const quietSuppressed = realQuiet.quiet || prefEval.action === "defer_quiet_hours";
    if (dec.action === "wake_chat" && !quietSuppressed && h.executeProactiveWake) {
      const out = await h.executeProactiveWake(compact({
        situationId: sitId, situationKey: cleanKey, digest: d, events: activeBatchEvents, title, summary, envName,
        matterIdentity: effMatter, requested: isRequested || matchedRules.length > 0 || undefined,
        outgoingResolutions: [liveOutgoing, postCoordOut], fallbackPromiseEvent: openPromiseEv,
        snapshotRef: snapRef, matchedRules, isCritical, priorStatus: priorSit?.status, priorUpdatedAt: priorSit?.updatedAt ?? 0, rulesOnly: input.rulesOnly,
        receiptKeys: keys, targetTopicId: recipient ? target : undefined, eventsAvailable: recipient ? available : undefined,
      }));
      if (out.status === "deferred_by_gate") return "deferred";
      if (recipient) {
        recipient.reason = out.status;
        if (out.status === "woken") recipient.wakeId = out.wakeId;
        if (out.status === "skipped") recipient.outcome = "invalid";
      }
      if (out.status === "woken" || (out.status === "fallback_notified" && out.reason !== "quiet_hours_deferred") || (out.status === "deferred_by_voice" && isCritical)) {
        this.#surface(sitId, "alert", d, title, summary);
        return true;
      }
      if (out.status === "fallback_notified" && out.reason === "quiet_hours_deferred") this.#reviewAlert(sitId, target, d, matchedRules.length > 0);
      return out.status === "fallback_notified";
    }
    const kind: P.AssistantItemKind = dec.action === "wake_chat" || hasOpenPromise ? "alert" : (dec.kind ?? (d.urgency === "high" ? "alert" : "fyi"));
    const prior = dec.itemId ? activeItems.find((i) => i.id === dec.itemId) : undefined;
    const allowMerge = Boolean(prior && S.canCoordinatorOperateOnItem({
      mode: "merge", item: prior, itemSituation: snap!.situations?.[prior.situationId],
      incomingApp: d.appId, incomingMatter: effMatter, targetTopicId: target,
    }));
    const committed = await this.#commitItems(async (doc, ts, tx) => {
      S.ensureAssistantState(doc);
      if (!S.isAssistantAppActive(doc, d.appId)) return null;
      let cardIncomingIds = effIncomingMsgIds, cardMatter = effMatter;
      // Final commit-tx recheck MUST inspect the full original batch (`origEvents`) and overwrite stale per-anchor state (`#101` Row 4).
      const recheckOut = origEvents.length
        ? await h.ledger.inspectOutgoingResolution({ events: origEvents, situationKey: cleanKey, matter: origMatter })
        : undefined;
      const latestOut = recheckOut ?? latestPreCommitOut;
      let settledIds = latestOut.settledMessageIds;
      if (recheckOut && !hasDet && !isCritical) {
        if (recheckOut.replied && recheckOut.settled) {
          S.settleSituationAnchorsInDoc(doc, {
            situationId: sitId, sourceApp: d.appId, matter: origMatter,
            settledMessageIds: recheckOut.settledMessageIds ?? incomingMsgIds, now: ts,
          });
          if (recipient) { recipient.outcome = "suppressed"; recipient.reason = "already_replied"; }
          return null;
        }
        const finalEvents = recheckOut.settledEventIds?.length && recheckOut.unsettledEvents?.length
          ? recheckOut.unsettledEvents
          : origEvents;
        cardIncomingIds = finalEvents !== origEvents ? S.collectIncomingMessageIds(finalEvents) : incomingMsgIds;
        cardMatter = finalEvents !== origEvents ? (S.buildAssistantMatterIdentity(finalEvents) ?? origMatter) : origMatter;
      }
      const finalPromiseEv = (!latestOut.settled ? latestOut.promiseEvent : undefined)
        ?? (!origEvents.length ? openPromiseEv : undefined);
      const finalOpenPromise = Boolean(
        finalPromiseEv || Object.values(latestOut.anchorPromises ?? {}).some((p) => (p.completedAt ?? 0) < p.promisedAt),
      );
      const live = allowMerge && prior ? doc.items.find((i) => i.id === prior.id) : undefined;
      if (allowMerge && prior && !live && doc.situations[prior.situationId]?.status === "dismissed") return null;
      if (live && !S.canCoordinatorOperateOnItem({
        mode: "merge", item: live, itemSituation: doc.situations[live.situationId],
        incomingApp: d.appId, incomingMatter: cardMatter, targetTopicId: target,
      })) return null;
      const tSitId = live ? live.situationId : sitId, tKey = live ? this.#rd(doc.situations[tSitId]?.key ?? cleanKey, 160) : cleanKey;
      const tKind = live?.kind === "alert" || finalOpenPromise ? "alert" : kind;
      if (!live) {
        const cur = doc.situations[sitId];
        if ((cur?.status === "dismissed" && (priorSit?.status !== "dismissed" || cur.updatedAt > (priorSit?.updatedAt ?? 0)))
          || doc.items.some((i) => i.situationId === sitId && P.isAssistantDecisionItem(i))) return null;
      }
      if (keys && (!await admitRules(tx, doc, matchedRules, target, ts, h.available, false, eventRuleCtx) || !await available())) {
        if (recipient) { recipient.outcome = "invalid"; recipient.reason = "admission_revoked"; }
        return null;
      }
      if (keys && !await claimEvents(tx, keys, ts, matchedRules.length ? matchedRules.map((r) => r.id) : effectivePreIds)) {
        if (matchedRules.length) await addRecoveredMatches(tx, doc, keys, matchedRules, target, tSitId, ts, h.available, d.eventIds, eventRuleCtx);
        if (recipient) recipient.outcome = "deduplicated";
        return null;
      }
      if (settledIds?.length && doc.situations[tSitId]?.incomingMessageIds?.length) {
        const sSet = new Set(settledIds);
        doc.situations[tSitId]!.incomingMessageIds = doc.situations[tSitId]!.incomingMessageIds!.filter((id) => !sSet.has(id));
      }
      const prevSitMatter = doc.situations[tSitId]?.matterIdentity;
      const effectiveMatter = live ? (prevSitMatter?.chatId ? prevSitMatter : (cardMatter ?? prevSitMatter)) : cardMatter;
      const card = S.upsertAssistantCardInDoc(doc, compact({
        situationId: tSitId, situationKey: tKey, kind: tKind, sourceApp: d.appId,
        matterIdentity: effectiveMatter, incomingMessageIds: cardIncomingIds,
        linkedTopicId: keys && target !== "root" ? target : undefined,
        sourceLabel: d.appLabel, envName, title, summary, snapshotRef: snapRef, eventIds: d.eventIds, now: ts, rulesOnly: input.rulesOnly,
      }));
      S.mergeOutgoingResolutionIntoSituationInDoc(doc, tSitId, [latestOut], finalPromiseEv);
      const settledRules = await settleCardWatchRulesInTx(tx, doc, {
        matchedRules, effectivePreIds, hasKeys: Boolean(keys), receiptKeys: keys || undefined,
        expectAlertNotification: card.kind === "alert" && Boolean(h.onCardAlertNotification),
        isCritical, track, now: ts, topicId: target, situationId: tSitId, situationKey: tKey,
        sourceApp: d.appId, sourceLabel: d.appLabel, title, summary, eventIds: d.eventIds,
        proactivePreferencesText: prefsText, prefsReadFailed: prefsErr, ledgerDbPath: h.ledger.dbPath,
      });
      return { sitId: tSitId, sitKey: tKey, kind: card.kind, topicId: doc.situations[tSitId]?.linkedTopicId, ...settledRules };
    });
    if (!committed) return false;
    if (committed.quietDeferred) {
      if (!prefsErr && committed.kind === "alert") {
        this.#reviewAlert(committed.sitId, target, d, matchedRules.length > 0 || effectivePreIds.length > 0);
      }
      if (matchedRules.length || effectivePreIds.length) await this.#quietTimer.sync(false);
      if (recipient) recipient.reason = "quiet_card";
      return true;
    }
    const postAlert = await deliverOrDeferCardAlert(h.harness, {
      sitId: committed.sitId, sitKey: committed.sitKey, kind: committed.kind, topicId: committed.topicId, targetTopicId: target,
      sourceApp: d.appId, sourceLabel: d.appLabel, title, summary, eventIds: d.eventIds, isCritical, track,
      matchedRuleIds: matchedRules.map((r) => r.id),
      ruleVersions: matchedRules.length ? Object.fromEntries(matchedRules.map((r) => [r.id, ruleVersion(r)])) : undefined,
      timezone: snap?.quietHours?.timezone, ledgerDbPath: h.ledger.dbPath, getPreferencesText: h.getProactivePreferencesText,
      verifySourceEvents: (ids, vers) => h.ledger.verifySourceEvents(ids, vers),
      pendingDeliveries: committed.pendingDeliveries, continuousRules: committed.continuousRules,
      syncQuietTimer: () => this.#quietTimer.sync(false), onCardAlertNotification: (ev) => h.onCardAlertNotification?.(ev),
      now: () => this.#now(),
    });
    const queuedNoListener = postAlert === "rejected" && (await this.#isQueuedWithoutListener(committed.pendingDeliveries));
    if (recipient) {
      if (postAlert === "rejected" && !queuedNoListener) { recipient.outcome = "invalid"; recipient.reason = "source_revoked"; }
      else recipient.reason = postAlert === "deferred" ? "quiet_card" : "card";
    }
    if (postAlert === "deferred" && !prefsErr && committed.kind === "alert") this.#reviewAlert(committed.sitId, target, d, matchedRules.length > 0 || effectivePreIds.length > 0);
    if (postAlert !== "delivered") return postAlert === "deferred" || queuedNoListener;
    this.#surface(committed.sitId, committed.kind, d, title, summary);
    return true;
  }

  async proposeDecisionCard(
    i: {
      situationKey: string; sourceApp: string; sourceLabel: string; envName?: string;
      title: string; summary: string; pendingAction: P.AssistantPendingAction; suppressAlertNotification?: boolean;
      matterIdentity?: P.AssistantMatterIdentity;
    },
    ctx: Context = BG,
  ): Promise<P.AssistantItemView> {
    const key = this.#rd(i.situationKey, 160), sitId = S.situationIdFromKey(key);
    const rawFullBody = S.resolvePendingActionFullBody(i.pendingAction);
    const fullBody = this.#rd(rawFullBody, 16_000);
    const previewText = this.#rd(i.pendingAction.previewText || rawFullBody, 16_000);
    const matterIdentity = i.matterIdentity ?? i.pendingAction.binding?.matter;
    const card = (await this.#commitItems((doc, ts) => S.plainJson(S.upsertAssistantCardInDoc(doc, compact({
      situationId: sitId, situationKey: key, kind: "decision" as const, sourceApp: i.sourceApp,
      matterIdentity,
      sourceLabel: i.sourceLabel, envName: i.envName, title: this.#rd(i.title, 80),
      summary: this.#rd(i.summary, 300), primaryActionLabel: i.pendingAction.label.slice(0, 40),
      pendingAction: { ...i.pendingAction, previewText, fullBody }, now: ts,
    }))), ctx))!;
    if (!i.suppressAlertNotification)
      this.host.onCardAlertNotification?.({ situationId: sitId, title: card.title, summary: card.summary, isCritical: false });
    return card;
  }
  async resolveSituationByKey(sitKey: string, ctx: Context = BG): Promise<boolean> {
    if (this.#closed) return false;
    const key = this.#rd(sitKey, 160), sitId = S.situationIdFromKey(key);
    return Boolean(await this.#commitItems((doc, ts) => {
      let resolved = false;
      for (const item of [...doc.items]) if (item.situationId === sitId || doc.situations[item.situationId]?.key === key) {
        if (S.resolveAssistantItemInDoc(doc, (i) => i.id === item.id, ts)) resolved = true;
      }
      return resolved || null;
    }, ctx));
  }
  async reconcileDispatchedActions(ctx: Context = BG): Promise<number> {
    return (await this.#commitItems((doc, now) => S.reconcileDispatchedActionsInDoc(doc, now) || null, ctx)) ?? 0;
  }
  async forgetEvents(eventIds: readonly string[]) {
    if (!eventIds.length) return;
    const removed = new Set(eventIds);
    await this.#commitItems(async (doc, ts, tx) => {
      const stale = new Set(Object.values(doc.situations ?? {}).filter((s) =>
        s.eventIds?.some((id) => removed.has(id))
        || Boolean(s.promiseEventId && removed.has(s.promiseEventId))
        || Object.values(s.anchorPromises ?? {}).some((p) => Boolean(p.promiseEventId && removed.has(p.promiseEventId)))).map((s) => s.id));
      const cancelledDeliveries = await cancelProactiveDeliveriesForDeletedEventsInTx(tx, {
        eventIds, situationIds: stale, now: ts,
      });
      if (!stale.size && !cancelledDeliveries) return null;
      if (stale.size) {
        doc.items = doc.items.filter((item) => !stale.has(item.situationId));
        for (const id of stale) delete doc.situations[id];
        doc.assistantRevision++;
      }
      return true;
    });
  }
  async clearUnanalyzed(events: readonly StoredAssistantEvent[]) {
    const ev = events.at(-1);
    if (!ev || this.#blocked()) return;
    const id = S.situationIdFromKey(unclassifiedEventKey(ev));
    const item = (i: P.AssistantItemView) => i.situationId === id && i.kind === "fyi";
    if ((await this.host.harness.snapshot(S.AssistantDoc, BG))?.items.some(item) && !await this.host.ledger.hasPendingSemantic(ev)) {
      await this.#commitItems((doc, ts) => S.resolveAssistantItemInDoc(doc, item, ts));
    }
  }
  async noteUnanalyzed(events: readonly StoredAssistantEvent[], rules: readonly P.AssistantWatchRule[]) {
    const ev = events.at(-1);
    if (!ev || !rules.length || this.#blocked()) return;
    const key = unclassifiedEventKey(ev), id = S.situationIdFromKey(key);
    await this.#commitItems(async (doc, ts, tx) => {
      if (!S.isAssistantAppActive(doc, ev.appId) || doc.situations[id]?.status === "open" ||
          !await this.host.ledger.eventsAvailable(events.map((e) => e.id))) return null;
      let active: P.AssistantWatchRule | undefined;
      for (const r of rules) {
        if (await admitRules(tx, doc, [r], r.targetTopicId ?? "root", ts, this.host.available)) { active = r; break; }
      }
      if (!active) return null;
      return S.upsertAssistantCardInDoc(doc, {
        situationId: id, situationKey: key, sourceApp: ev.appId, sourceLabel: ev.appLabel, kind: "fyi", eventIds: events.map((e) => e.id),
        title: this.#rd(active.label, 80), summary: "尚未分析，恢复潜意识模型后会继续检查。", rulesOnly: true, now: ts,
      });
    });
  }
  async resolvePassiveCardsForOutgoingReply(events: readonly StoredAssistantEvent[], ctx: Context = BG): Promise<number> {
    if (this.#blocked()) return 0;
    const out = events.filter((e) => e.direction === "outgoing" && e.driverId === "lark-cli" && !e.messageMeta?.deleted && !e.messageMeta?.backfill)
      .sort((a, b) => a.occurredAt - b.occurredAt);
    if (!out.length) return 0;
    const matchDoc = (i: P.AssistantItemView, sits?: S.AssistantDurableState["situations"]) =>
      out.some((e) => doesItemMatchOutgoingEvent(i, sits?.[i.situationId], e));
    const snap = await this.host.harness.snapshot(S.AssistantDoc, ctx);
    const ids = new Set((snap?.items ?? []).filter((i) => matchDoc(i, snap?.situations)).map((i) => i.id));
    const cardlessSitIds = new Set(
      Object.values(snap?.situations ?? {})
        .filter((s) => s.status === "open" && !(snap?.items ?? []).some((i) => i.situationId === s.id)
          && out.some((e) => doesItemMatchOutgoingEvent({ kind: "alert", sourceApp: s.sourceApp, title: s.title, updatedAt: s.updatedAt, matterIdentity: s.matterIdentity }, s, e)))
        .map((s) => s.id),
    );
    if ((!ids.size && !cardlessSitIds.size) || this.#blocked()) return 0;
    return (await this.#commitItems((doc, ts) => S.settleOutgoingBatchInDoc(doc, {
      ids, cardlessSitIds, out, matches: doesItemMatchOutgoingEvent, ts,
      redactSummary: (body) => this.#rd(`已回复，仍需跟进「${body.trim().slice(0, 140)}」。需要提醒时，可以告诉我时间。`, 240),
    }) || null, ctx)) ?? 0;
  }
  async pruneExpiredItems(ctx: Context = BG, opts: { ignoreGate?: boolean } = {}): Promise<number> {
    if (this.#blocked(opts.ignoreGate)) return 0;
    if (this.#pruneInFlight) return this.#pruneInFlight;
    const run = (async () => {
      const snap = await this.host.harness.snapshot(S.AssistantDoc, ctx);
      if (!(snap?.items ?? []).some((i) => P.isAssistantItemExpired(i, Date.now())) || this.#blocked(opts.ignoreGate)) return 0;
      return (await this.#commitItems((doc, ts) => S.pruneExpiredAssistantItemsInDoc(doc, ts) || null, ctx)) ?? 0;
    })().finally(() => { if (this.#pruneInFlight === run) this.#pruneInFlight = null; });
    this.#pruneInFlight = run;
    return run;
  }
  async dismissItems(targets: readonly P.AssistantDismissTarget[], ctx: Context = BG) {
    const { changed, ...res } = await this.host.harness.commit(async (tx) => {
      const doc = await tx.doc(S.AssistantDoc);
      const ts = Date.now();
      const r = S.dismissAssistantItemsInDoc(doc, targets, ts);
      return {
        dismissedIds: r.dismissedIds, skippedIds: r.skippedIds, changed: r.changed,
        assistantRevision: doc.assistantRevision, items: S.selectActiveAssistantItems(doc.items, ts),
      };
    }, ctx);
    if (changed) this.host.onItemsChanged(res.assistantRevision, res.items);
    return res;
  }

  async performItemAction(input: {
    itemId: string; expectedRevision: number; action: P.AssistantItemAction; intent?: DeliveryIntent; context?: Context;
    expected?: { actionRevision: number; payloadHash: string };
  }): Promise<{ ack: ItemAck; deduplicated?: boolean }> {
    const ctx = input.context ?? BG;
    const h = this.host;
    const checkImage = (doc: Readonly<S.AssistantDurableState> | undefined, item: P.AssistantItemView, ref: string) => {
      const camera = h.ledger.haSnapshotCamera(ref);
      if (item.sourceApp !== "home-assistant" || !S.isAssistantAppActive(doc, item.sourceApp) ||
          (camera && !doc?.homeAssistant?.sentinel?.visionCameraAllowlist.includes(camera))) {
        failHttp(403, "assistant_source_revoked", "该摄像头的查看授权已停用。");
      }
    };
    const baseAck: ItemAck = { itemId: input.itemId, delivery: "accepted" };
    if (input.intent) {
      const dup = inspectItemDeliveryReceipt<ItemAck>(await h.harness.snapshot(DeliveryReceiptDoc, input.intent.key, ctx), input.intent, input.action === "confirm_action");
      if (dup) return { ack: dup, deduplicated: true };
    }
    if (input.action === "confirm_action") {
      if (!h.executePendingAction) failHttp(501, "assistant_action_unavailable", "未注册待确认动作执行器。");
      // Stage 3 Pre-Execution Live Outgoing Reply Recheck
      const preSnap = await h.harness.snapshot(S.AssistantDoc, ctx);
      const preItem = preSnap?.items?.find((c) => c.id === input.itemId);
      // Older clients send only the item revision. Pin both fields before awaiting the outgoing check.
      const expected = input.expected ?? { actionRevision: preItem?.pendingAction?.actionRevision, payloadHash: preItem?.pendingAction?.payloadHash };
      const preSit = preItem ? preSnap?.situations?.[preItem.situationId] : undefined;
      if (preItem?.pendingAction && preItem.revision === input.expectedRevision && preItem.pendingAction.kind === "lark_send_reply") {
        const pa = preItem.pendingAction;
        const chatId = typeof pa.params?.chatId === "string" ? pa.params.chatId : pa.binding?.chatId;
        const profile = typeof pa.params?.profile === "string" ? pa.params.profile : pa.binding?.profile ?? "default";
        const boundMatter: P.AssistantMatterIdentity | undefined = pa.binding?.matter ?? preItem.matterIdentity ?? preSit?.matterIdentity
          ?? (chatId ? compact({ accountKey: `lark:${profile}`, chatId, threadId: pa.binding?.threadId, replyToMessageId: pa.binding?.replyToMessageId }) : undefined);
        const outCheck = await h.ledger.inspectOutgoingResolution({
          eventIds: preSit?.eventIds, sourceApp: preItem.sourceApp, situationKey: preSit?.key,
          title: preItem.title, matter: boundMatter, minOccurredAt: preSit?.eventIds?.length ? undefined : preItem.createdAt,
        });
        if (outCheck.replied) failHttp(409, "assistant_matter_already_replied", "检测到你已在该会话回复过此事项，已阻止重复发送；如需继续请重新生成确认卡。");
      }
      const claimed = await h.harness.commit(async (tx) => {
        const dup = await checkItemDeliveryReceiptInTx<ItemAck>(tx, input.intent, true);
        if (dup) return { dup: true as const, ack: dup };
        const doc = await tx.doc(S.AssistantDoc), now = Date.now();
        const { pendingAction: pa, token } = S.claimPendingActionInDoc(doc, input.itemId, input.expectedRevision, now, expected);
        await writeDeliveryReceipt(tx, input.intent, baseAck, "admitted");
        return { dup: false as const, pa, token, changed: snapItems(doc, now) };
      }, ctx);
      if (claimed.dup) return { ack: claimed.ack, deduplicated: true };
      this.#emitItems(claimed.changed);
      const res = await h.executePendingAction(claimed.pa).catch((err) => ({ ok: false, preDispatch: false, error: err instanceof Error ? err.message : "执行异常" }));
      const pre = res.preDispatch === true, err = res.ok ? "" : this.#rd(res.error || "执行失败，请核对目标应用。", 300);
      const settled = await this.#commitItems(async (doc, now, tx) => {
        const applied = res.ok
          ? S.finalizePendingActionInDoc(doc, claimed.token, now)
          : S.updatePendingActionFailureInDoc(doc, claimed.token, pre ? "none" : "unknown", err, now);
        if (!applied) {
          const conflictNote = res.ok
            ? "动作已发出，但确认卡在执行期间发生并发冲突，请核对目标应用记录后收起。"
            : `动作结算冲突（${err || "状态未决"}），请核对目标应用记录后收起。`;
          const hadResidual = S.reconcilePendingActionConflictInDoc(doc, claimed.token, conflictNote, now);
          await writeDeliveryReceipt(
            tx, input.intent, !res.ok && pre ? {} : baseAck, !res.ok && pre ? "empty" : "complete",
            { outcome: "reconcile_required", executed: res.ok, residualReconciled: hadResidual },
          );
          return { applied: false as const, conflictNote };
        }
        await writeDeliveryReceipt(
          tx, input.intent, !res.ok && pre ? {} : baseAck, !res.ok && pre ? "empty" : "complete",
          !res.ok && !pre ? { outcome: "unknown" } : undefined,
        );
        return { applied: true as const };
      }, ctx);
      if (!res.ok) failHttp(502, pre ? "assistant_action_failed" : "assistant_action_unknown", pre ? err : `操作已发出但未确认结果：${err}。请核对后收起。`);
      if (!settled?.applied) {
        console.warn("[KuloAssistant] 确认动作结算 CAS 冲突，已转入对账状态", claimed.token.itemId);
        failHttp(409, "assistant_action_reconcile_required", settled?.conflictNote ?? "动作已发出，但确认卡状态在结算时发生冲突，请核对目标应用记录。");
      }
      return { ack: baseAck };
    }

    let preConv: { id: ConversationId } | undefined, promotedSnap: P.ChatAttachment | undefined;
    if (input.action === "promote_to_topic") {
      const [snap, st] = await Promise.all([h.harness.snapshot(S.AssistantDoc, ctx), h.harness.snapshot(KuloStateDoc, ctx)]);
      const item = snap?.items?.find((c) => c.id === input.itemId), sit = item ? snap?.situations?.[item.situationId] : undefined;
      if (item && !hasLiveTopic(st, item.linkedTopicId ?? sit?.linkedTopicId)) {
        if (item.revision !== input.expectedRevision) failHttp(409, "assistant_item_conflict", CONFLICT_MSG);
        if (sit?.snapshotRef) checkImage(snap, item, sit.snapshotRef);
        preConv = await h.createDetachedOrchestratorConversation(ctx);
        if (sit?.snapshotRef) {
          promotedSnap = await h.materializeSnapshot?.(sit.snapshotRef, preConv.id as number);
        }
      }
    }
    const out = await h.harness.commit(async (tx) => {
      const dup = await checkItemDeliveryReceiptInTx<ItemAck>(tx, input.intent, false);
      if (dup) return { ack: dup, deduplicated: true };
      const doc = await tx.doc(S.AssistantDoc), state = await tx.doc(KuloStateDoc), now = Date.now();
      S.ensureAssistantState(doc);
      ensureDefaultRootTopic(state, h.agentName());
      if (input.action === "acknowledge" || input.action === "mute_app") {
        const res = S.dismissAssistantItemInDoc(doc, input.itemId, input.expectedRevision, { muteApp: input.action === "mute_app", now });
        if ("conflict" in res) failHttp(409, "assistant_item_conflict", CONFLICT_MSG);
        if ("mutedApp" in res && res.mutedApp) {
          doc.providerEpochs ??= {};
          doc.providerEpochs[res.mutedApp] = (doc.providerEpochs[res.mutedApp] ?? 0) + 1;
        }
        await writeDeliveryReceipt(tx, input.intent, baseAck, "complete");
        return { ack: baseAck, itemsChanged: snapItems(doc, now), mutedApps: "mutedApp" in res && res.mutedApp ? [...doc.mutedApps] : undefined };
      }
      const idx = doc.items.findIndex((i) => i.id === input.itemId);
      if (idx < 0) failHttp(404, "assistant_item_not_found", "提醒事项已不存在。");
      const item = doc.items[idx]!;
      if (item.revision !== input.expectedRevision) failHttp(409, "assistant_item_conflict", CONFLICT_MSG);
      const sit = doc.situations[item.situationId];
      if (sit?.snapshotRef) checkImage(doc, item, sit.snapshotRef);
      let topicId = item.linkedTopicId ?? sit?.linkedTopicId, topicsChanged: P.TopicSummary[] | undefined;
      if (!hasLiveTopic(state, topicId)) {
        if (!preConv) failHttp(409, "topic_init_required", "未能初始化议题会话。");
        const convId = preConv.id as number;
        topicId = `topic-${convId}`;
        const rec: P.TopicSummary = {
          id: topicId, conversationId: convId, title: item.title, origin: "proactive",
          situationId: item.situationId, proactiveSeq: 1, createdAt: now, updatedAt: now,
        };
        state.topics![topicId] = rec;
        state.conversationToTopic![String(convId)] = topicId;
        const missing = sit?.snapshotRef && !promotedSnap ? "\n\n这次提醒的原始快照已不可用。" : "";
        const intro = `**${item.title}**（来源：${item.sourceLabel}${item.envName ? ` · ${item.envName}` : ""}）\n\n${item.summary}${missing}`;
        const parts: P.MessagePart[] = [{ partId: `promote:${item.id}:${now}`, type: "markdown", text: intro }];
        if (promotedSnap) {
          const grants = await tx.doc(ChatAttachmentGrantsDoc), scopes = grants.byAsset[promotedSnap.id] ?? [];
          if (!scopes.includes(`conversation:${convId}`)) grants.byAsset[promotedSnap.id] = [...scopes, `conversation:${convId}`];
          parts.push({ partId: `promote-img:${item.id}:${now}`, type: "image", assetId: promotedSnap.id, asset: S.plainJson(promotedSnap) });
        }
        const memScope = await publicationMemoryScopeInTx(tx);
        await tx.appendEntry(ContentPublicationEntry, convId as ConversationId, {
          data: compact({ parts, fallbackText: intro, createdAt: now, projectScope: null, memoryScope: memScope }) as unknown as ContentPublicationData & JsonObject,
        });
        applyTopicPreview(rec, summarizeTopicPreview([{ role: "assistant", text: intro, createdAt: now }]), now);
        topicsChanged = listSortedTopics(state);
      }
      if (sit) {
        sit.linkedTopicId = topicId;
        sit.updatedAt = now;
      }
      doc.items.splice(idx, 1);
      doc.assistantRevision++;
      const ack: ItemAck = { ...baseAck, topicId };
      await writeDeliveryReceipt(tx, input.intent, ack, "complete");
      return { ack, promotedTopicId: topicId, itemsChanged: snapItems(doc, now), topicsChanged };
    }, ctx);
    if (out.topicsChanged) h.onTopicsChanged(out.topicsChanged);
    if (out.promotedTopicId) h.onTopicContentChanged?.(out.promotedTopicId);
    this.#emitItems(out.itemsChanged);
    if (out.mutedApps) h.onMutedAppsChanged?.(out.mutedApps);
    return compact({ ack: out.ack, deduplicated: out.deduplicated ? true : undefined });
  }
}
