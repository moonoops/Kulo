import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { withAssistantTimeout, type EscalationPayload } from "./assistant-sorter.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantLedger, SorterRecipient, StoredAssistantDigest, StoredAssistantEvent } from "./assistant-ledger.js";
import { addRecoveredMatches, admitRules, claimEvents, dispatchRecipients, eventReceiptKeys, sameDispatchRule } from "./assistant-delivery.js";
import * as Pr from "./assistant-proactive.js";
import { isCriticalSafetyAlert } from "./assistant-proactive-guard.js";
import * as S from "./assistant-state.js";
import { ChatAttachmentGrantsDoc } from "./chat-attachment-deliveries.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import { assertDeliveryIntent, DeliveryReceiptDoc, writeDeliveryReceipt, type DeliveryAck, type DeliveryIntent, type DeliveryReceipt } from "./delivery-receipts.js";
import { applyTopicPreview, ensureDefaultRootTopic, KuloStateDoc, listSortedTopics, summarizeTopicPreview, type KuloDurableState } from "./state.js";
import { ContentPublicationEntry, type ContentPublicationData } from "./ui-cards.js";

export { AssistantSorter } from "./assistant-sorter.js";
export { AssistantEchoSuppressor, ECHO_DEFAULT_TTL_MS } from "./assistant-echo.js";
export { MAX_SORTER_PROMPT_EVENTS, sorterEventText } from "./assistant-sorter-input.js";
export { parseCoordinatorDecision, parseSorterOutput, situationIdFromKey, type CoordinatorDecision, type SorterParsedResult } from "./assistant-state.js";

function failHttp(status: number, code: string, msg: string): never {
  throw new KuloHttpError(status, code, msg);
}
const unref = <T extends NodeJS.Timeout>(t: T): T => t.unref();
const snapItems = (doc: S.AssistantDurableState, now: number) =>
  ({ revision: doc.assistantRevision, items: S.selectActiveAssistantItems(doc.items, now) });

// --- Coordinator & Right-Rail Item Actions ---
type ItemAck = DeliveryAck & { itemId?: string };
type ItemsSnap = { revision: number; items: P.AssistantItemView[] };
interface CoordinatorHost {
  available?: import("./ongoing-plan.js").PlanAuthority;
  harness: Harness; ledger: AssistantLedger; ambientModel: AmbientModelService;
  agentName(): string; redact(t: string): string; envDisplayName(id: string): string | undefined;
  isForegroundBusy(): boolean; canMutateState?(): boolean;
  createDetachedOrchestratorConversation(ctx: Context): Promise<{ id: ConversationId }>;
  onItemsChanged(rev: number, items: P.AssistantItemView[]): void;
  onTopicsChanged(topics: P.TopicSummary[]): void; onTopicContentChanged?(id: string): void;
  onMutedAppsChanged?(apps: string[]): void;
  materializeSnapshot?(ref: string, convId: number): Promise<P.ChatAttachment | undefined>;
  executePendingAction?(action: P.AssistantPendingAction): Promise<{ ok: boolean; preDispatch?: boolean; error?: string }>;
  executeProactiveWake?(i: Pr.ExecuteProactiveWakeInput): Promise<Pr.ExecuteProactiveWakeOutcome>;
  onCardAlertNotification?(i: { situationId: string; topicId?: string; title: string; summary: string; isCritical?: boolean }): void;
  onAlertSurfaced?(e: { situationId: string; kind: P.AssistantItemKind; sourceApp: string; sourceLabel: string; title: string; summary: string; urgency: "low" | "normal" | "high" }): void;
}
const unclassifiedKey = (ev: StoredAssistantEvent) => `unclassified:${ev.appId}:${ev.messageMeta?.chatId || ev.threadHint || ev.id}`;
const GENERIC_OUT = new Set("飞书 飞书私聊 飞书群聊 私聊 群聊 lark feishu".split(" "));
const CONFLICT_MSG = "提醒卡片已更新，请刷新重试。";
const hasLiveTopic = (st: Readonly<KuloDurableState> | undefined, id?: string): id is string =>
  Boolean(id && st?.topics?.[id] && !st.topics[id]!.deletedAt);
function inspectReceipt(r: Readonly<DeliveryReceipt> | undefined, intent: DeliveryIntent, rejectAdmitted: boolean): ItemAck | undefined {
  if (!r) return undefined;
  assertDeliveryIntent(r, intent);
  if (r.phase === "complete") return r.ack as ItemAck;
  if (rejectAdmitted && r.phase === "admitted") failHttp(409, "action_in_flight_or_unknown", "该动作正在执行或结果未决，请先核对目标应用。");
  return undefined;
}
async function checkReceipt(tx: Tx, intent: DeliveryIntent | undefined, rejectAdmitted: boolean): Promise<ItemAck | undefined> {
  if (!intent) return undefined;
  return inspectReceipt(await tx.doc(DeliveryReceiptDoc, intent.key, { fingerprint: intent.fingerprint, action: intent.action }), intent, rejectAdmitted);
}
const mergeIds = (a?: string[], b?: string[]) => (a?.length || b?.length ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);
const mergeEsc = (prev: EscalationPayload | undefined, next: EscalationPayload): EscalationPayload =>
  !prev ? next : compact({
    digest: next.digest, rulesOnly: prev.rulesOnly || next.rulesOnly,
    dispatchIds: mergeIds(prev.dispatchIds, next.dispatchIds),
    decision: next.decision && { ...next.decision, ruleVersions: { ...prev.decision?.ruleVersions, ...next.decision.ruleVersions } },
    events: [...new Map([...prev.events, ...next.events].map((e) => [e.id, e])).values()].slice(-16),
    matchedRuleIds: mergeIds(prev.matchedRuleIds, next.matchedRuleIds),
    deterministicRuleIds: mergeIds(prev.deterministicRuleIds, next.deterministicRuleIds),
  });
function matchesOutgoing(item: P.AssistantItemView, sitKey: string | undefined, sitTitle: string | undefined, ev: StoredAssistantEvent): boolean {
  if (P.isAssistantDecisionItem(item) || item.sourceApp === "home-assistant" || !S.isSameAssistantAppFamily(item.sourceApp, ev.appId)) return false;
  if (item.sourceApp.startsWith("lark:") && item.sourceApp !== ev.appId) return false;
  if (ev.occurredAt < item.updatedAt - 60_000) return false;
  const m = ev.messageMeta, chat = (m?.chatId || ev.threadHint || "").trim().toLowerCase();
  const title = ev.title.trim().toLowerCase(), key = (sitKey ?? "").toLowerCase();
  const okTitle = title.length >= 2 && !GENERIC_OUT.has(title) &&
    (item.title.toLowerCase().includes(title) || (sitTitle ?? "").toLowerCase().includes(title) || key.includes(title));
  const boundChat = key.split(":").find((part) => part.startsWith("oc_"));
  const same = boundChat ? boundChat === chat : Boolean(chat && key.split(":").includes(chat)) || okTitle;
  return same && (m?.chatType === "p2p" || Boolean(m?.replyToMessageId || m?.threadId));
}

// A proposed follow-up has no scheduler or external action attached.
function outgoingIntent(body: string) {
  const text = body.trim();
  if (/[？?]|不(会|能|再|用|需要)|没(有)?(完成|核实)/u.test(text)) return "reply";
  if (/^(?:我|本人)(?:会|来|负责)?(?:今天|今晚|明早|明天|明晚|后天|下周[一二三四五六日天]?|稍后|一会儿?|尽快)(?:上午|下午|早上|晚上|中午|再|去|来|负责|会|前|[0-9一二三四五六七八九十]+点)*(?:核实|核对|确认|检查|跟进|处理|回复|提交|发给|交付|整理|补充|联系)/u.test(text) ||
    /^I(?:'ll| will) (?:check|confirm|verify|send|review|follow up|deliver)\b/iu.test(text)) return "promise";
  return /^(?:我)?已(?:经)?(?:核实|核对|检查|确认|提交|交付|完成|处理完)(?:了|完毕)?(?:[。，！!\s]|$)/u.test(text) ? "complete" : "reply";
}

export class AssistantCoordinator {
  readonly #inFlight = new Set<string>();
  readonly #promises = new Set<Promise<void>>();
  readonly #pending = new Map<string, EscalationPayload[]>();
  readonly #ctrls = new Set<AbortController>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  #expiryTimer?: NodeJS.Timeout;
  #pruneInFlight: Promise<number> | null = null;
  #closed = false;
  constructor(private readonly host: CoordinatorHost) {}
  #rd = (s: string, n: number) => this.host.redact(s).slice(0, n);
  #gated = () => this.host.canMutateState?.() === false;
  #blocked = (ignoreGate = false) => this.#closed || (!ignoreGate && this.#gated());
  #emitItems = (c?: ItemsSnap) => c && this.host.onItemsChanged(c.revision, c.items);
  #surface = (sitId: string, kind: P.AssistantItemKind, d: StoredAssistantDigest, title: string, summary: string) =>
    this.host.onAlertSurfaced?.({ situationId: sitId, kind, sourceApp: d.appId, sourceLabel: d.appLabel, title, summary, urgency: d.urgency });
  async #commitItems<T>(fn: (doc: S.AssistantDurableState, now: number, tx: Tx) => T | null | Promise<T | null>, ctx: Context = BG): Promise<T | null> {
    const res = await this.host.harness.commit(async (tx) => {
      const doc = await tx.doc(S.AssistantDoc), now = Date.now(), val = await fn(doc, now, tx);
      return val === null ? null : { val, changed: snapItems(doc, now) };
    }, ctx);
    if (!res) return null;
    this.#emitItems(res.changed);
    return res.val;
  }
  async start(ctx: Context = BG) {
    if (this.#closed) return;
    await this.reconcileDispatchedActions(ctx);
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
  async waitIdle() {
    while (this.#inFlight.size || this.#pending.size || this.#pruneInFlight)
      await new Promise((r) => setTimeout(r, 25));
  }
  async close() {
    this.#closed = true;
    clearInterval(this.#expiryTimer);
    this.#expiryTimer = undefined;
    this.#pending.clear();
    this.#timers.forEach(clearTimeout);
    this.#ctrls.forEach((c) => c.abort());
    this.#timers.clear();
    this.#ctrls.clear();
    const wait = [...this.#promises, ...(this.#pruneInFlight ? [this.#pruneInFlight] : [])];
    if (!wait.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(wait),
      new Promise<void>((r) => {
        timer = unref(setTimeout(r, 2_000));
      }),
    ]).finally(() => clearTimeout(timer));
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
    if (last && !last.decision && !input.decision) queue[queue.length - 1] = mergeEsc(last, input);
    else if (!queue.some((q) => q.digest.id === input.digest.id)) queue.push(input);
    this.#pending.set(key, queue);
  }
  #defer(key: string, input: EscalationPayload) {
    this.#push(key, input);
    this.#schedDefer(key);
  }
  #schedDefer(key: string) {
    if (this.#closed || this.#timers.has(key)) return;
    this.#timers.set(key, unref(setTimeout(() => {
      this.#timers.delete(key);
      this.#pump(key);
    }, 4_000)));
  }
  #start(key: string, input: EscalationPayload) {
    if (this.#closed || this.#inFlight.has(key)) return;
    this.#inFlight.add(key);
    const run = this.#dispatch(key, input).catch((e) => {
      if (!this.#closed) console.warn("[KuloAssistant] 未完成投递，保留检查记录", this.#rd(String(e), 160));
    }).finally(() => {
      this.#inFlight.delete(key);
      this.#promises.delete(run);
      this.#pump(key);
    });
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
  }

  async #evaluate(sitKey: string, input: EscalationPayload, recipient?: SorterRecipient, results?: SorterRecipient[]) {
    if (this.#closed) return;
    if (this.#gated()) return "deferred";
    const h = this.host, d = input.digest, now = Date.now(), cleanKey = this.#rd(sitKey, 160);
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
    const activeItems = S.selectActiveAssistantItems(snap!.items, now);
    const activeRules = (snap!.watchRules ?? []).filter((r) => Pr.isWatchRuleActiveAt(r, now)), ruleById = new Map(activeRules.map((r) => [r.id, r]));
    const requested = recipient?.ruleIds ?? input.matchedRuleIds ?? [];
    const preIds = requested.filter((id) => {
      const r = ruleById.get(id);
      return !!r && (!recipient || ((r.targetTopicId ?? "root") === recipient.topicId && sameDispatchRule(r, input.decision)));
    });
    const hasDet = preIds.some((id) => input.deterministicRuleIds?.includes(id));
    const target = scoped ? recipient!.topicId : priorSit?.linkedTopicId ?? "root";
    const keys = recipient && eventReceiptKeys(input.events, target, input.decision?.candidateRules ? undefined : requested);
    if (recipient) {
      recipient.topicId = target;
      if (keys?.length && (input.recovered || input.events.some((e) => e.pendingRuleVersions))) {
        const receipts = await Promise.all(keys.map((k) => h.harness.snapshot(DeliveryReceiptDoc, k, BG)));
        if (receipts.every((r) => r?.phase === "complete")) {
          if (preIds.length && input.decision?.candidateRules) {
            await h.harness.commit(async (tx) => {
              const doc = await tx.doc(S.AssistantDoc);
              if (S.isAssistantAppActive(doc, d.appId) && await available()) {
                await addRecoveredMatches(tx, doc, keys, preIds.map((id) => ruleById.get(id)!), target, sitId, Date.now(), h.available);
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
    let dec: S.CoordinatorDecision;
    if (input.decision) {
      dec = { action: !hasDet && input.decision.suggested === "verify" ? "wake_chat" : "upsert_card",
        kind: hasDet || d.urgency === "high" ? "alert" : "fyi", title: input.decision.title, summary: d.digest };
    } else {
      const { items: recentDigests, truncated } = await h.ledger.recentDigests({ sinceMs: now - 8 * 3_600_000, limit: 60 });
      const userContent = S.buildCoordinatorPromptPayload(compact({
        digest: d, events: input.events, recentDigests, truncated, activeItems,
        watchRulesPrompt: Pr.formatWatchRulesForPrompt(activeRules) || undefined, matchedRuleIds: preIds.length ? preIds : undefined,
      }));
      dec = await withAssistantTimeout(this.#ctrls, 25_000, (signal) => h.ambientModel.completeZeroToolJson({
        systemPrompt: S.COORDINATOR_SYSTEM_PROMPT, userContent, maxTokens: 900, signal,
      })).then((raw) => S.parseCoordinatorDecision(raw, new Set(ruleById.keys())))
        .catch(() => S.fallbackCoordinatorDecision(d, { hasMatchedRule: preIds.length > 0 }));
    }
    if (this.#closed) return;
    const matchedRules = [...new Set([...preIds, ...(dec.matchedRuleIds ?? [])])].map((id) => ruleById.get(id)).filter((r): r is P.AssistantWatchRule => Boolean(r));
    if (!input.decision && hasDet && dec.action !== "resolve_item") dec = { ...dec, action: "wake_chat", kind: "alert" };
    if (dec.action === "ignore") return;
    if (this.#gated()) return "deferred";
    const snapRef = [...input.events].reverse().find((e) => e.snapshotRef)?.snapshotRef;
    const envName = input.events.at(-1) ? h.envDisplayName(input.events.at(-1)!.envId) : undefined;
    const title = this.#rd(dec.title || d.appLabel, 80), summary = this.#rd(dec.summary || d.digest, 300);
    const isCritical = isCriticalSafetyAlert({ sourceApp: d.appId, title, summary });
    if (dec.action === "resolve_item") {
      await this.#commitItems((doc, ts) => S.resolveAssistantItemInDoc(
        doc, (i) => (i.id === (dec.itemId ?? `asst-${sitId}`) || i.situationId === sitId) && S.isSameAssistantAppFamily(i.sourceApp, d.appId), ts,
      ));
      return;
    }
    const quietSuppressed = Pr.isWithinQuietHours(snap!.quietHours, now) && !isCritical && !(matchedRules.length > 0 && snap!.quietHours?.allowWatchRules === true);
    if (dec.action === "wake_chat" && !quietSuppressed && h.executeProactiveWake) {
      const out = await h.executeProactiveWake(compact({
        situationId: sitId, situationKey: cleanKey, digest: d, events: input.events, title, summary, envName,
        snapshotRef: snapRef, matchedRules, isCritical, priorStatus: priorSit?.status, priorUpdatedAt: priorSit?.updatedAt ?? 0, rulesOnly: input.rulesOnly,
        receiptKeys: keys, targetTopicId: recipient ? target : undefined, eventsAvailable: recipient ? available : undefined,
      }));
      if (out.status === "deferred_by_gate") return "deferred";
      if (recipient) {
        recipient.reason = out.status;
        if (out.status === "woken") recipient.wakeId = out.wakeId;
        if (out.status === "skipped") recipient.outcome = "invalid";
      }
      if (out.status === "woken" || out.status === "fallback_notified" || (out.status === "deferred_by_voice" && isCritical)) {
        this.#surface(sitId, "alert", d, title, summary);
        return true;
      }
      return;
    }
    const kind: P.AssistantItemKind = dec.action === "wake_chat" ? "alert" : (dec.kind ?? (d.urgency === "high" ? "alert" : "fyi"));
    const prior = dec.itemId ? activeItems.find((i) => i.id === dec.itemId) : undefined;
    const allowMerge = Boolean(prior && !P.isAssistantDecisionItem(prior) && d.appId !== "home-assistant"
      && prior.sourceApp !== "home-assistant" && S.isSameAssistantAppFamily(prior.sourceApp, d.appId));
    const committed = await this.#commitItems(async (doc, ts, tx) => {
      S.ensureAssistantState(doc);
      if (!S.isAssistantAppActive(doc, d.appId)) return null;
      const live = allowMerge && prior ? doc.items.find((i) => i.id === prior.id) : undefined;
      if (allowMerge && prior && !live && doc.situations[prior.situationId]?.status === "dismissed") return null;
      if (live && (P.isAssistantDecisionItem(live) || !S.isSameAssistantAppFamily(live.sourceApp, d.appId))) return null;
      const tSitId = live ? live.situationId : sitId, tKey = live ? this.#rd(doc.situations[tSitId]?.key ?? cleanKey, 160) : cleanKey;
      const tKind = live?.kind === "alert" ? "alert" : kind;
      if (!live) {
        const cur = doc.situations[sitId];
        if ((cur?.status === "dismissed" && (priorSit?.status !== "dismissed" || cur.updatedAt > (priorSit?.updatedAt ?? 0)))
          || doc.items.some((i) => i.situationId === sitId && P.isAssistantDecisionItem(i))) return null;
      }
      if (keys && (!await admitRules(tx, doc, matchedRules, target, ts, h.available) || !await available())) {
        if (recipient) { recipient.outcome = "invalid"; recipient.reason = "admission_revoked"; }
        return null;
      }
      if (keys && !await claimEvents(tx, keys, ts, preIds)) {
        if (recipient) recipient.outcome = "deduplicated";
        return null;
      }
      S.upsertAssistantCardInDoc(doc, compact({
        situationId: tSitId, situationKey: tKey, kind: tKind, sourceApp: d.appId,
        linkedTopicId: keys && target !== "root" ? target : undefined,
        sourceLabel: d.appLabel, envName, title, summary, snapshotRef: snapRef, eventIds: d.eventIds, now: ts, rulesOnly: input.rulesOnly,
      }));
      if (keys && !quietSuppressed && preIds.length) S.recordWatchRulesTriggeredInDoc(doc, preIds, ts, tSitId);
      return { sitId: tSitId, kind: tKind, topicId: doc.situations[tSitId]?.linkedTopicId };
    });
    if (recipient && committed) recipient.reason = quietSuppressed ? "quiet_card" : "card";
    if (!committed || quietSuppressed) return Boolean(committed);
    if (committed.kind === "alert") h.onCardAlertNotification?.(compact({ situationId: committed.sitId, topicId: committed.topicId, title, summary, isCritical }));
    this.#surface(committed.sitId, committed.kind, d, title, summary);
    return true;
  }

  async proposeDecisionCard(
    i: {
      situationKey: string; sourceApp: string; sourceLabel: string; envName?: string;
      title: string; summary: string; pendingAction: P.AssistantPendingAction; suppressAlertNotification?: boolean;
    },
    ctx: Context = BG,
  ): Promise<P.AssistantItemView> {
    const key = this.#rd(i.situationKey, 160), sitId = S.situationIdFromKey(key);
    const card = (await this.#commitItems((doc, ts) => S.plainJson(S.upsertAssistantCardInDoc(doc, compact({
      situationId: sitId, situationKey: key, kind: "decision" as const, sourceApp: i.sourceApp,
      sourceLabel: i.sourceLabel, envName: i.envName, title: this.#rd(i.title, 80),
      summary: this.#rd(i.summary, 300), primaryActionLabel: i.pendingAction.label.slice(0, 40),
      pendingAction: { ...i.pendingAction, previewText: this.#rd(i.pendingAction.previewText, 400) }, now: ts,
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
    await this.#commitItems((doc) => {
      const stale = new Set(Object.values(doc.situations ?? {}).filter((s) =>
        s.eventIds?.some((id) => removed.has(id)) || (s.promiseEventId && removed.has(s.promiseEventId))).map((s) => s.id));
      if (!stale.size) return null;
      doc.items = doc.items.filter((item) => !stale.has(item.situationId));
      for (const id of stale) delete doc.situations[id];
      doc.assistantRevision++;
      return true;
    });
  }
  async clearUnanalyzed(events: readonly StoredAssistantEvent[]) {
    const ev = events.at(-1);
    if (!ev || this.#blocked()) return;
    const id = S.situationIdFromKey(unclassifiedKey(ev));
    const item = (i: P.AssistantItemView) => i.situationId === id && i.kind === "fyi";
    if ((await this.host.harness.snapshot(S.AssistantDoc, BG))?.items.some(item) && !await this.host.ledger.hasPendingSemantic(ev)) {
      await this.#commitItems((doc, ts) => S.resolveAssistantItemInDoc(doc, item, ts));
    }
  }
  async noteUnanalyzed(events: readonly StoredAssistantEvent[], rules: readonly P.AssistantWatchRule[]) {
    const ev = events.at(-1);
    if (!ev || !rules.length || this.#blocked()) return;
    const key = unclassifiedKey(ev), id = S.situationIdFromKey(key);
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
        title: this.#rd(active.label, 80), summary: "尚未分析，恢复后台模型后会继续检查。", rulesOnly: true, now: ts,
      });
    });
  }
  async resolvePassiveCardsForOutgoingReply(events: readonly StoredAssistantEvent[], ctx: Context = BG): Promise<number> {
    if (this.#blocked()) return 0;
    const out = events.filter((e) => e.direction === "outgoing" && e.driverId === "lark-cli" && !e.messageMeta?.deleted && !e.messageMeta?.backfill)
      .sort((a, b) => a.occurredAt - b.occurredAt);
    if (!out.length) return 0;
    const matchDoc = (i: P.AssistantItemView, sits?: S.AssistantDurableState["situations"]) =>
      out.some((e) => matchesOutgoing(i, sits?.[i.situationId]?.key, sits?.[i.situationId]?.title, e));
    const snap = await this.host.harness.snapshot(S.AssistantDoc, ctx);
    const ids = new Set((snap?.items ?? []).filter((i) => matchDoc(i, snap?.situations)).map((i) => i.id));
    if (!ids.size || this.#blocked()) return 0;
    return (await this.#commitItems((doc, ts) => {
      let n = 0;
      for (const id of ids) {
        const live = doc.items.find((i) => i.id === id);
        const sit = live && doc.situations[live.situationId];
        if (!live || !sit || !S.isAssistantAppActive(doc, live.sourceApp)) continue;
        let changed = false;
        for (const ev of out) {
          if (!matchesOutgoing(live, sit.key, sit.title, ev) || ev.occurredAt < (sit.repliedAt ?? 0) || ev.id === sit.promiseEventId) continue;
          sit.repliedAt = ev.occurredAt;
          changed = true;
          const intent = outgoingIntent(ev.body);
          if (intent === "promise") {
            sit.promisedAt = ev.occurredAt;
            sit.promiseEventId = ev.id;
            live.kind = "alert";
            live.summary = this.#rd(`已回复，仍需跟进「${ev.body.trim().slice(0, 140)}」。需要提醒时，可以告诉我时间。`, 240);
            live.updatedAt = ts;
            live.revision++;
            doc.assistantRevision++;
          } else if (intent === "complete") sit.completedAt = ev.occurredAt;
        }
        if (!changed) continue;
        if (!sit.promisedAt || (sit.completedAt ?? 0) >= sit.promisedAt) S.resolveAssistantItemInDoc(doc, (i) => i.id === id, ts);
        n++;
      }
      return n || null;
    }, ctx)) ?? 0;
  }
  async pruneExpiredItems(ctx: Context = BG, opts: { ignoreGate?: boolean } = {}): Promise<number> {
    if (this.#blocked(opts.ignoreGate)) return 0;
    if (this.#pruneInFlight) return this.#pruneInFlight;
    const run = (async () => {
      const snap = await this.host.harness.snapshot(S.AssistantDoc, ctx);
      if (!(snap?.items ?? []).some((i) => P.isAssistantItemExpired(i, Date.now())) || this.#blocked(opts.ignoreGate)) return 0;
      return (await this.#commitItems((doc, ts) => S.pruneExpiredAssistantItemsInDoc(doc, ts) || null, ctx)) ?? 0;
    })().finally(() => {
      if (this.#pruneInFlight === run) this.#pruneInFlight = null;
    });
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
      const dup = inspectReceipt(await h.harness.snapshot(DeliveryReceiptDoc, input.intent.key, ctx), input.intent, input.action === "confirm_action");
      if (dup) return { ack: dup, deduplicated: true };
    }
    if (input.action === "confirm_action") {
      if (!h.executePendingAction) failHttp(501, "assistant_action_unavailable", "未注册待确认动作执行器。");
      const claimed = await h.harness.commit(async (tx) => {
        const dup = await checkReceipt(tx, input.intent, true);
        if (dup) return { dup: true as const, ack: dup };
        const doc = await tx.doc(S.AssistantDoc), now = Date.now();
        const pa = S.claimPendingActionInDoc(doc, input.itemId, input.expectedRevision, now);
        await writeDeliveryReceipt(tx, input.intent, baseAck, "admitted");
        return { dup: false as const, pa, changed: snapItems(doc, now) };
      }, ctx);
      if (claimed.dup) return { ack: claimed.ack, deduplicated: true };
      this.#emitItems(claimed.changed);
      const res = await h.executePendingAction(claimed.pa).catch((err) => ({ ok: false, preDispatch: false, error: err instanceof Error ? err.message : "执行异常" }));
      const pre = res.preDispatch === true, err = res.ok ? "" : this.#rd(res.error || "执行失败，请核对目标应用。", 300);
      await this.#commitItems(async (doc, now, tx) => {
        if (res.ok) S.finalizePendingActionInDoc(doc, input.itemId, now);
        else S.updatePendingActionFailureInDoc(doc, input.itemId, pre ? "none" : "unknown", err, now);
        await writeDeliveryReceipt(
          tx, input.intent, !res.ok && pre ? {} : baseAck, !res.ok && pre ? "empty" : "complete",
          !res.ok && !pre ? { outcome: "unknown" } : undefined,
        );
        return true;
      }, ctx);
      if (!res.ok) failHttp(502, pre ? "assistant_action_failed" : "assistant_action_unknown", pre ? err : `操作已发出但未确认结果：${err}。请核对后收起。`);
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
      const dup = await checkReceipt(tx, input.intent, false);
      if (dup) return { ack: dup, deduplicated: true };
      const doc = await tx.doc(S.AssistantDoc), state = await tx.doc(KuloStateDoc), now = Date.now();
      S.ensureAssistantState(doc);
      ensureDefaultRootTopic(state, h.agentName());
      if (input.action === "acknowledge" || input.action === "mute_app") {
        const res = S.dismissAssistantItemInDoc(doc, input.itemId, input.expectedRevision, { muteApp: input.action === "mute_app", now });
        if ("conflict" in res) failHttp(409, "assistant_item_conflict", CONFLICT_MSG);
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
        await tx.appendEntry(ContentPublicationEntry, convId as ConversationId, {
          data: { parts, fallbackText: intro, createdAt: now } as unknown as ContentPublicationData & JsonObject,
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
