import type * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import { ruleVersion } from "./assistant-delivery.js";
import type { AssistantEchoSuppressor } from "./assistant-echo.js";
import type { AssistantDispatch, AssistantLedger, StoredAssistantDigest, StoredAssistantEvent } from "./assistant-ledger.js";
import * as Pr from "./assistant-proactive.js";
import { MAX_SORTER_PROMPT_EVENTS, prepareSorter, SORTER_MAX_TOKENS } from "./assistant-sorter-input.js";
import * as S from "./assistant-state.js";
import { sortLarkChronologically } from "./connectors/lark-cli-parsers.js";
import { SerialQueue } from "./core/json-store.js";
import { asRecord, compact } from "./core/validation.js";

const unref = <T extends NodeJS.Timeout>(t: T): T => t.unref();

// --- Background Event Sorter ---
export interface EscalationPayload {
  digest: StoredAssistantDigest; events: StoredAssistantEvent[];
  matterIdentity?: P.AssistantMatterIdentity; outgoingPromiseEvent?: StoredAssistantEvent;
  matchedRuleIds?: string[]; deterministicRuleIds?: string[]; rulesOnly?: boolean;
  decision?: AssistantDispatch; dispatchIds?: string[]; recovered?: boolean;
}
interface SorterOptions {
  ledger: AssistantLedger; ambientModel: AmbientModelService; redact: (t: string) => string;
  onNotifyBrain: (i: EscalationPayload) => void; echoSuppressor?: AssistantEchoSuppressor;
  onAnalyzed?: (events: readonly StoredAssistantEvent[]) => Promise<void>;
  onUnanalyzed?: (events: readonly StoredAssistantEvent[], rules: readonly P.AssistantWatchRule[]) => Promise<void>;
  getSorterPolicy?: (appId?: string) => Promise<{ version: string; instructions: string; activation?: string }>;
  getWatchConfig?: () => Promise<{ rules: P.AssistantWatchRule[]; quietHours?: P.AssistantQuietHours; isAppActive?: (appId: string) => boolean }>;
  coalesceWindowMs?: number; maxCoalesceMs?: number; maxCallsPerMinute?: number;
}
interface Bucket { events: StoredAssistantEvent[]; slide?: NodeJS.Timeout; max?: NodeJS.Timeout; }
type DigestIn = Pick<StoredAssistantDigest, "createdAt" | "category" | "disposition" | "urgency" | "digest" | "eventIds" | "situationKey"> & {
  direction?: StoredAssistantDigest["direction"];
};
const digestTs = (s: StoredAssistantEvent, now: number) =>
  s.driverId === "lark-cli" && s.occurredAt > 0 && s.occurredAt <= now + 60_000 ? s.occurredAt : now;
function clearBucket(b: Bucket) {
  clearTimeout(b.slide);
  clearTimeout(b.max);
}
function candidateSnapshot(rule: P.AssistantWatchRule, redact: (text: string) => string): P.AssistantWatchRule {
  const { id, label, status, mode, apps, senders, keywords, chatIds, condition, targetTopicId, expiresAt, createdAt, updatedAt, plan } = rule;
  return compact({
    id, label: redact(label), status, mode, apps, senders: senders?.map(redact), keywords: keywords?.map(redact), chatIds,
    condition: condition && redact(condition), targetTopicId, expiresAt, createdAt, updatedAt,
    plan: plan && compact({ revision: plan.revision, assistantRevision: plan.assistantRevision, preferenceIds: plan.preferenceIds }),
  });
}

export class AssistantSorter {
  readonly #coalesceMs: number;
  readonly #maxCoalesceMs: number;
  readonly #maxPerMin: number;
  readonly #buckets = new Map<string, Bucket>();
  readonly #lifetime = new AbortController();
  readonly #queue = new SerialQueue();
  #calls: number[] = [];
  #retryTimer?: NodeJS.Timeout;
  readonly #queued = new Set<string>();
  #closed = false;
  constructor(private readonly opt: SorterOptions) {
    this.#coalesceMs = Math.max(0, opt.coalesceWindowMs ?? 8_000);
    this.#maxCoalesceMs = Math.max(this.#coalesceMs, opt.maxCoalesceMs ?? 25_000);
    this.#maxPerMin = Math.max(1, opt.maxCallsPerMinute ?? 20);
  }
  #run = (events: readonly StoredAssistantEvent[], fn: () => Promise<void>) => void this.#queue.run(fn).catch((error) => {
    if (this.#closed || error instanceof Error && error.message === "assistant_event_withdrawn") return;
    console.warn("[KuloAssistant] 分拣未完成，保留事件待复查", this.opt.redact(String(error)).slice(0, 160));
  }).finally(() => events.forEach((e) => this.#queued.delete(e.id)));
  #retry() {
    if (this.#closed || this.#retryTimer) return;
    this.#retryTimer = unref(setTimeout(() => {
      this.#retryTimer = undefined;
      void this.recoverUndigested().catch((e) => console.warn("[KuloAssistant] 待处理事件读取失败", this.opt.redact(String(e)).slice(0, 160)));
    }, 60_000));
  }
  #save = (s: StoredAssistantEvent, f: DigestIn, decision?: AssistantDispatch) =>
    this.opt.ledger.recordDigest(compact({
      appId: s.appId, appLabel: s.appLabel, threadHint: s.threadHint,
      driverId: s.driverId, direction: f.direction ?? s.direction, ...f,
    }), this.opt.redact, decision);
  #quickSave(
    ev: StoredAssistantEvent, category: string, disposition: "archive" | "noise",
    digest: string, keyPart: string, createdAt: number, direction?: StoredAssistantDigest["direction"],
  ) {
    this.#run([ev], async () => {
      if (this.#closed) return;
      await this.#save(ev, compact({
        createdAt, category, disposition, urgency: "low" as const, digest: digest.slice(0, 200),
        eventIds: [ev.id], situationKey: `${ev.appId}:${keyPart}`.slice(0, 120), direction,
      }), { startedAt: Date.now(), suggested: "remind", title: ev.title, policyVersion: "mandatory-v1", candidateRules: [], rulesOnly: true,
        reason: direction === "outgoing" ? "outgoing" : "echo" });
    });
  }
  async recoverUndigested(sinceMs?: number): Promise<number> {
    if (this.#closed) return 0;
    await this.opt.ledger.flushDeletedEvents();
    for (const { digest, events, decision } of await this.opt.ledger.pendingDispatches()) {
      if (this.#closed) return 0;
      if (events.length !== digest.eventIds.length || events.some((e) => e.messageMeta?.deleted || Date.now() - e.receivedAt > 86_400_000)) {
        await this.opt.ledger.settleDispatch([digest.id], "invalid");
        continue;
      }
      const matterIdentity = S.buildAssistantMatterIdentity(events);
      this.opt.onNotifyBrain(compact({ digest, events, matterIdentity, ...decision, decision, dispatchIds: [digest.id], recovered: true }));
    }
    const list = await this.opt.ledger.listUndigestedEvents(compact({ sinceMs, limit: 100 }));
    if (list.length && !this.#closed) this.enqueue(list);
    if (list.length === 100) this.#retry();
    return list.length;
  }
  enqueue(events: readonly StoredAssistantEvent[]) {
    if (this.#closed || !events.length) return;
    for (const ev of events) {
      if (ev.messageMeta?.deleted || this.#queued.has(ev.id)) continue;
      this.#queued.add(ev.id);
      if (ev.direction === "outgoing") {
        const tgt = ev.title || ev.threadHint || ev.appLabel;
        const msg = ev.messageMeta?.deleted ? `我在「${tgt}」撤回了一条消息` : `我在「${tgt}」回复：${ev.body.slice(0, 120)}`;
        this.#quickSave(ev, "message", "archive", msg, ev.threadHint || ev.title || "self", digestTs(ev, Date.now()), "outgoing");
        continue;
      }
      if (this.opt.echoSuppressor?.isSelfNotificationEcho(ev) || this.opt.echoSuppressor?.consumeIfEcho(ev)) {
        const msg = `[${ev.appLabel}] ${ev.title || ev.sender || "回执"}（已抑制本机外发回声）`;
        this.#quickSave(ev, "noise", "noise", msg, ev.threadHint || ev.sender || ev.title || "echo", Date.now());
        continue;
      }
      const m = ev.messageMeta;
      const matterBucket = m?.threadId ? `thread:${m.threadId}`
        : m?.replyToMessageId ? `msg:${m.replyToMessageId}` : undefined;
      const key = JSON.stringify([ev.driverId, ev.appId, m?.chatId || ev.threadHint || ev.sender || ev.title || "default",
        matterBucket, m?.backfill, ev.pendingRuleVersions]);
      let b = this.#buckets.get(key);
      if (!b) {
        b = { events: [], max: this.#maxCoalesceMs > 0 ? unref(setTimeout(() => this.#flush(key), this.#maxCoalesceMs)) : undefined };
        this.#buckets.set(key, b);
      }
      b.events.push(ev);
      clearTimeout(b.slide);
      if (this.#coalesceMs === 0) this.#flush(key);
      else b.slide = unref(setTimeout(() => this.#flush(key), this.#coalesceMs));
    }
  }
  async flushAll() {
    [...this.#buckets.keys()].forEach((k) => this.#flush(k));
    await this.#queue.drain().catch(() => {});
  }
  async close() {
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#queued.clear();
    this.#buckets.forEach(clearBucket);
    this.#buckets.clear();
    this.#lifetime.abort();
    await this.#queue.drain().catch(() => {});
  }
  #flush(key: string) {
    const b = this.#buckets.get(key);
    if (!b) return;
    this.#buckets.delete(key);
    clearBucket(b);
    if (!this.#closed && b.events.length) this.#run(b.events, async () => this.#process(b.events));
  }
  async #process(rawEvents: StoredAssistantEvent[]) {
    if (this.#closed || !rawEvents.length) return;
    const events = sortLarkChronologically(rawEvents, (e) => ({
      occurredAt: e.occurredAt, chatId: e.messageMeta?.chatId ?? e.threadHint, messagePosition: e.messageMeta?.messagePosition,
    }));
    const config = await this.opt.getWatchConfig?.();
    const pending = events[0]!.pendingRuleVersions, now = Date.now();
    const rules = (config?.rules ?? []).filter((r) => !pending || pending[r.id] === ruleVersion(r));
    const revoked = config?.isAppActive?.(events[0]!.appId) === false ||
      !!(pending && Object.keys(pending).length && !rules.some((r) => Pr.isWatchRuleActiveAt(r, now)));
    // A recipient must only see messages eligible for their own subscription.
    // Do not let a matched sender expose a neighbouring sender in the same chat.
    const groups = new Map<string, StoredAssistantEvent[]>();
    for (const e of events) {
      const match = Pr.evaluateWatchRulesForEvents(rules, [e], now);
      const key = JSON.stringify([...match.deterministicMatches, ...match.semanticCandidates].map((r) => r.id));
      const group = groups.get(key);
      if (group) group.push(e);
      else groups.set(key, [e]);
    }
    for (const group of groups.values()) {
      const hasSemantic = Pr.evaluateWatchRulesForEvents(rules, group, now).semanticCandidates.length;
      const size = hasSemantic ? MAX_SORTER_PROMPT_EVENTS : group.length;
      for (let i = 0; i < group.length && !this.#closed; i += size) {
        await this.#classify(group.slice(i, i + size), rules, revoked);
      }
    }
  }
  async #classify(events: StoredAssistantEvent[], rules: P.AssistantWatchRule[], revoked: boolean): Promise<void> {
    const sample = events.at(-1)!, now = Date.now(), eventIds = events.map((e) => e.id);
    const matterIdentity = S.buildAssistantMatterIdentity(events);
    const situationKey = S.deriveMatterSituationKey(sample, events);
    const recheck = async () => {
      const unavailable = await this.opt.ledger.unavailableEventIds(eventIds);
      if (!unavailable.size) return true;
      const retained = events.filter((e) => !unavailable.has(e.id));
      if (retained.length) await this.#classify(retained, rules, revoked);
      return false;
    };
    if (!await recheck()) return;
    const reject = async (policyVersion = "mandatory-v1", modelVersion?: string) => {
      await this.#save(sample, { createdAt: now, category: "system", disposition: "archive", urgency: "low", digest: "来源或订阅授权已变更", eventIds, situationKey },
        { startedAt: now, suggested: "remind", title: "", reason: "revoked", rulesOnly: true, policyVersion, modelVersion, candidateRules: [] });
      await this.opt.onAnalyzed?.(events);
    };
    if (revoked) return reject();
    const baseline = prepareSorter(events, rules, now);
    const { deterministicMatches, semanticCandidates } = baseline;
    const detIds = deterministicMatches.map((r) => r.id);
    const all = [...deterministicMatches, ...semanticCandidates];
    const versions = (rs: P.AssistantWatchRule[]) => Object.fromEntries(rs.map((r) => [r.id, ruleVersion(r)]));
    const mandatory = detIds.length > 0 || baseline.requiredAlert;
    const checkOrSuppressSettledReply = async (exemptSuppression: boolean, policyVersion = "mandatory-v1", modelVersion?: string) => {
      const outCheck = await this.opt.ledger.inspectOutgoingResolution({ events, situationKey, matter: matterIdentity });
      if (!exemptSuppression && outCheck.settledEventIds?.length && outCheck.unsettledEvents?.length) {
        const settledSet = new Set(outCheck.settledEventIds);
        const settledEvents = events.filter((e) => settledSet.has(e.id));
        const tgt = settledEvents.at(-1)?.title || sample.title || sample.sender || sample.appLabel;
        await this.#save(
          settledEvents.at(-1) ?? sample,
          { createdAt: digestTs(settledEvents.at(-1) ?? sample, Date.now()), category: "message", disposition: "archive", urgency: "low",
            digest: `[${sample.appLabel}] ${tgt}：已回复消解`.slice(0, 200), eventIds: settledEvents.map((e) => e.id), situationKey },
          compact({ startedAt: now, suggested: "remind" as const, title: (sample.title || sample.appLabel).slice(0, 120),
            reason: "already_replied", rulesOnly: true, policyVersion, modelVersion, candidateRules: [] }),
        );
        await this.#classify(outCheck.unsettledEvents, rules, revoked);
        return null;
      }
      if (!outCheck.replied || !outCheck.settled || exemptSuppression) return outCheck;
      const tgt = sample.title || sample.sender || sample.appLabel;
      await this.#save(
        sample,
        { createdAt: digestTs(sample, Date.now()), category: "message", disposition: "archive", urgency: "low",
          digest: `[${sample.appLabel}] ${tgt}：已回复消解`.slice(0, 200), eventIds, situationKey },
        compact({ startedAt: now, suggested: "remind" as const, title: (sample.title || sample.appLabel).slice(0, 120),
          reason: "already_replied", rulesOnly: true, policyVersion, modelVersion, candidateRules: [] }),
      );
      await this.opt.onAnalyzed?.(events);
      return null;
    };
    let liveOutgoing = await checkOrSuppressSettledReply(mandatory);
    if (!liveOutgoing) return;
    const needsModel = !mandatory || semanticCandidates.length > 0;
    this.#calls = this.#calls.filter((t) => now - t < 60_000);
    let parsed: S.SorterParsedResult | undefined, modelVersion: string | undefined;
    let policyVersion: string | undefined, policyActivation: string | undefined, reason = "mandatory";
    if (needsModel && this.#calls.length < this.#maxPerMin) {
      const withdrawn = new Error("sorter_scope_changed");
      let dispatched = false;
      try {
        const selected = await this.opt.getSorterPolicy?.(sample.appId);
        const policy = selected ?? S.SORTER_BASELINE;
        if (this.#closed || !await recheck()) return;
        // A policy lookup or previous chunk may have overlapped a permission
        // change. Intersect the original scope, never adopt newly added rules.
        const current = await this.opt.getWatchConfig?.();
        if (current?.isAppActive?.(sample.appId) === false) return reject();
        if (current && all.length) {
          const live = new Map(current.rules.filter((r) => Pr.isWatchRuleActiveAt(r, Date.now())).map((r) => [r.id, ruleVersion(r)]));
          const eligible = all.filter((r) => live.get(r.id) === ruleVersion(r));
          if (eligible.length !== all.length) return this.#classify(events, eligible, !eligible.length && !baseline.requiredAlert);
        }
        const input = policy === S.SORTER_BASELINE ? baseline : prepareSorter(events, rules, now, policy.instructions);
        const stillApproved = async () => {
          if (selected && selected !== S.SORTER_BASELINE) {
            const latest = await this.opt.getSorterPolicy?.(sample.appId);
            if (!latest || latest.version !== selected.version || latest.instructions !== selected.instructions ||
              latest.activation !== selected.activation) throw withdrawn;
          }
        };
        // Model preparation can wait on an account, environment or queue.
        // Keep this request on the selected version or withhold it entirely.
        const beforeSend = async () => {
          const active = await this.opt.getWatchConfig?.();
          if (active?.isAppActive?.(sample.appId) === false || (active && all.some(rule =>
            !active.rules.some(r => r.id === rule.id && Pr.isWatchRuleActiveAt(r, Date.now()) && ruleVersion(r) === ruleVersion(rule)))) ||
            (await this.opt.ledger.unavailableEventIds(eventIds)).size) throw withdrawn;
        };
        policyVersion = policy.version;
        this.#calls.push(now);
        const raw = await this.opt.ambientModel.completeZeroToolJson({
          diagnosticPurpose: "assistant_sorter", signal: this.#lifetime.signal,
          systemPrompt: input.systemPrompt, userContent: input.userContent, maxTokens: SORTER_MAX_TOKENS,
          beforeSend,
          // The provider still checks its destination after beforeSend.
          // A withdrawal during that wait must also prevent dispatch.
          onWireSend: async () => {
            await stillApproved();
            dispatched = true;
            policyActivation = selected?.activation;
          },
          onModelResolved: (version: string) => { modelVersion = version; },
        });
        await stillApproved();
        parsed = input.parse(raw);
        reason = "model";
      } catch (err) {
        const code = asRecord(err)?.code;
        if (err === withdrawn) {
          if (!dispatched) { this.#calls.pop(); modelVersion = undefined; }
          reason = "policy_unavailable";
        } else if (code === "assistant_model_disabled" || code === "assistant_model_unavailable") {
          if (policyVersion && !dispatched) { this.#calls.pop(); modelVersion = undefined; }
          reason = code;
        } else if (err instanceof Error && err.message.startsWith("sorter_")) reason = "invalid_decision";
        else reason = policyVersion ? "model_failed" : "policy_unavailable";
      }
    } else if (needsModel) reason = "rate_limited";
    else policyVersion = "mandatory-v1";
    if (this.#closed) return;
    if (needsModel && policyVersion) {
      if (!await recheck()) return;
      const current = await this.opt.getWatchConfig?.();
      if (current?.isAppActive?.(sample.appId) === false) return reject(policyVersion, modelVersion);
      liveOutgoing = await checkOrSuppressSettledReply(mandatory || Boolean(parsed?.matchedRuleIds?.length), policyVersion, modelVersion);
      if (!liveOutgoing) return;
    }
    const pending = !parsed && (semanticCandidates.length || !mandatory) ? versions(semanticCandidates) : undefined;
    const result = parsed ?? baseline.mandatory();
    const hasOpenPrePromise = Boolean(
      !liveOutgoing.settled
      && (liveOutgoing.promiseEvent || Object.values(liveOutgoing.anchorPromises ?? {}).some((p) => (p.completedAt ?? 0) < p.promisedAt)),
    );
    const hasPartialPromise = Boolean(liveOutgoing.replied && hasOpenPrePromise);
    const effectiveDisposition = !parsed && !mandatory
      ? "unresolved"
      : (hasPartialPromise || (hasOpenPrePromise && result.disposition === "archive")) ? "notify_brain" : result.disposition;
    const matched = result.matchedRuleIds ?? [];
    const decision: AssistantDispatch = compact({
      startedAt: now, suggested: hasPartialPromise ? "remind" as const : parsed?.suggested ?? (parsed && matched.length ? "verify" as const : "remind" as const),
      title: this.opt.redact(result.title).slice(0, 120), rulesOnly: !parsed || undefined, modelVersion, policyVersion, policyActivation,
      reason: hasPartialPromise ? "partial_reply_obligation" : reason,
      cardKind: !mandatory && !matched.length && !hasOpenPrePromise ? parsed?.cardKind : undefined,
      candidateRules: all.map((r) => candidateSnapshot(r, this.opt.redact)), ruleVersions: versions(all),
      matchedRuleIds: matched.length ? matched : undefined, deterministicRuleIds: detIds.length ? detIds : undefined,
      pendingRuleVersions: pending, evidence: result.evidence, ruleEvidence: result.ruleEvidence,
    });
    const saved = await this.#save(sample, {
      createdAt: digestTs(sample, Date.now()), category: result.category,
      disposition: effectiveDisposition,
      urgency: !parsed && !mandatory ? "low" : (hasOpenPrePromise ? "high" : result.urgency),
      digest: !parsed && !mandatory ? "尚未完成分拣" : result.digest, eventIds, situationKey,
    }, decision);
    if (saved.disposition === "notify_brain" && !this.#closed) {
      this.opt.onNotifyBrain(compact({
        digest: saved, events, matterIdentity,
        outgoingPromiseEvent: hasOpenPrePromise ? liveOutgoing.promiseEvent : undefined,
        ...decision, decision, dispatchIds: [saved.id],
      }));
    }
    if (pending) {
      if (reason === "rate_limited") this.#retry();
      if (semanticCandidates.length) await this.opt.onUnanalyzed?.(events, semanticCandidates);
    } else if (semanticCandidates.length) await this.opt.onAnalyzed?.(events);
  }
}
