import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { EntryId, Harness, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AssistantLedger } from "./assistant-ledger.js";
import type { AmbientModelService } from "./ambient-model-service.js";
import { AssistantDoc, isAssistantAppActive } from "./assistant-state.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloStateDoc } from "./state.js";
import { UiCardsDoc } from "./ui-cards.js";
import { TopicReadsDoc } from "./topic-reads.js";
import { effectiveQuietHours } from "./quiet-policy.js";
import { evaluateEffectiveQuietWindow, nextQuietBoundary } from "./quiet-window.js";
import { resolveProactivePreferencesTextInTx } from "./work-handoff.js";
import { createQuietUrgencyReviewer, type QuietUrgencyInput } from "./quiet-urgency-review.js";
import { QuietPresentation } from "./quiet-presentation.js";
import { buildQuietUrgencyInput } from "./quiet-urgent-candidate.js";
import { prepareQuietEvent } from "./quiet-event-context.js";
import { PUSH_TTL } from "./push-quiet.js";
import type { DeviceAlertInput, DeviceAlertPermit } from "./device-alert.js";
import type { AuthorizePushQuiet, OnQuietOutcome, PushQuietEvent } from "./push-quiet.js";
import {
  claimDigestInTx, enqueueInTx, findQuietMemberInTx, nextDigestDueInTx, QuietDigestDoc, recordOutcomeInTx, settleDigestInTx,
  validateDigestInTx, type QuietDigestMember,
} from "./quiet-digest.js";

type Rule = P.EffectiveQuietHours;
type Event = P.MainSessionNotificationEvent;
type QuietHost = {
  harness: Harness; ledger: AssistantLedger; ambientModel: AmbientModelService; defaultProviderId?: string;
  larkBinding(profile: string): { deviceId: string; accountFingerprint: string; epoch: string } | undefined;
  getIdentityDir?(): string;
  isBlocked(): boolean; hubId(): string; hasListener(): boolean;
  emit(event: Event): void; emitUrgent(event: Event): void; emitLocalUrgent?(event: Event): void; redact(s: string): string;
};
type Business = { eventId: string; eventVersion: number | string };
type GrantOptions = {
  situationId?: string; device?: string; sensitive?: boolean; sent?: () => void; at?: number; business?: Business;
};
type Grant = GrantOptions & {
  consumed?: boolean; offered?: boolean; input: QuietUrgencyInput; until: number; topicId: string; notificationId?: string;
};
const businessOf = (g: Grant) => g.business ?? { eventId: g.input.eventId, eventVersion: g.input.eventVersion };
function notificationFact(kind: string, privateContext?: boolean, summary?: string, title?: string) {
  if (privateContext || P.isSensitiveNotificationPayload({ appId: "kulo", title, body: summary })) return kind + " · 私密提醒，未提供正文";
  return kind + " · " + ([title, summary].filter(Boolean).join(" ").slice(0, 430) || "有新事件");
}
const issue = (err: unknown) => console.warn("[QuietHours] alert held", err instanceof Error ? err.name : "error");
const scope = (topic: P.TopicSummary | { projectId?: string; conversationId?: number; collaboration?: unknown }) =>
  canonicalFingerprint([topic.projectId ?? null, topic.conversationId, topic.collaboration ?? null]);
const urgent = "quiet-urgent:";
const digest = "quiet-digest:";

/** A display decision never advances a read cursor or alters formal work. */
export class HubQuietDelivery {
  readonly presentation = new QuietPresentation();
  readonly #review;
  readonly #permits = new Map<string, Grant>();
  #rule?: Rule;
  #changedAt = 0;
  #timer?: ReturnType<typeof setTimeout>;
  #busy = false;
  #dirty = false;
  #closed = false;
  #boundary?: { revision: number; zone: string; from: number; until: number };
  constructor(private readonly host: QuietHost) { this.#review = createQuietUrgencyReviewer(host); }
  #owner() { return { hubId: this.host.hubId(), recipientId: "owner" }; }
  #blocked() { return this.#closed || this.host.isBlocked(); }
  async start(reset: boolean) {
    if (reset) await this.host.harness.commit(async tx => {
      const ledger = await tx.doc(QuietDigestDoc);
      ledger.members = {}; ledger.digests = {}; ledger.retired = {};
    }, BG);
    await this.canAlert();
    this.sync();
  }
  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#review.close();
    this.presentation.clear();
    this.#permits.clear();
  }
  changed(rule: Rule) {
    if (this.#rule && this.#rule.revision > rule.revision) return;
    this.#rule = rule;
    this.#changedAt = Date.now();
    this.presentation.clear();
    this.#permits.clear();
    this.#boundary = undefined;
    this.sync();
  }
  allowsLocal(now = Date.now()) {
    return !this.#blocked() && !!this.#rule && !P.isQuietAt(this.#rule, now);
  }
  async #current() {
    const rule = effectiveQuietHours((await this.host.harness.snapshot(AssistantDoc, BG))?.quietHours);
    if (!this.#rule || rule.revision >= this.#rule.revision) this.#rule = rule;
    return this.#rule;
  }
  async canAlert() {
    if (this.#blocked()) return false;
    try { await this.#current(); return this.allowsLocal(); }
    catch (e) { this.#rule = undefined; issue(e); return false; }
  }
  #change(rule: Rule, now: number) {
    if (!rule.enabled) return;
    const cached = this.#boundary;
    if (cached && cached.revision === rule.revision && cached.zone === rule.timezone &&
        cached.from <= now && now < cached.until) return cached.until;
    const until = nextQuietBoundary(rule, now) ?? now + 60_000;
    this.#boundary = { revision: rule.revision, zone: rule.timezone, from: now, until };
    return until;
  }

  async session(event: Event, entryId: number | string, formal: boolean, proactive: boolean, sent?: () => void) {
    if (this.#blocked()) return;
    try {
      const at = event.messageAt ?? event.createdAt;
      const route = await this.host.harness.commit(async tx => {
        const rule = effectiveQuietHours((await tx.doc(AssistantDoc)).quietHours);
        const topic = (await tx.doc(KuloStateDoc)).topics?.[event.topicId];
        if (!topic || topic.deletedAt || topic.archived) return;
        const now = Date.now();
        if (proactive) {
          const { text } = await resolveProactivePreferencesTextInTx(tx, { ledgerDbPath: this.host.ledger.dbPath, projectId: topic.projectId });
          if (evaluateEffectiveQuietWindow({ nowMs: now, timezone: rule.timezone, proactivePreferencesText: text }).preferenceQuiet) return;
        }
        // A watcher can first observe an old reply on unlock. Don't treat that as a new alert.
        const quiet = P.isQuietAt(rule, now);
        if (at >= this.#changedAt && !P.isQuietAt(rule, at) && !quiet) return { rule, ordinary: true } as const;
        const business = formal && entryId && !event.privateContext
          ? { eventId: `topic.${topic.conversationId}.${entryId}`, eventVersion: at } : undefined;
        if (business) {
          await enqueueInTx(tx, {
            ...this.#owner(), ...business, scope: scope(topic), topicId: event.topicId, entryId,
            kind: event.kind === "attention_required" ? "decision" : "result", now, policyRevision: rule.revision,
          });
        }
        if (quiet && rule.mode === "smart" && at >= this.#changedAt && now < at + PUSH_TTL) {
          return { rule, now, business, ordinary: false, cid: topic.conversationId } as const;
        }
      }, BG);
      if (route?.ordinary) {
        if (this.#rule?.revision === route.rule.revision && this.allowsLocal() && this.host.hasListener()) {
          this.host.emit(event);
          sent?.();
        }
        return;
      }
      if (formal) this.sync();
      if (!route || this.#blocked()) return;
      const { rule, now, business, cid } = route;
      const input = await prepareQuietEvent(this.host, {
        rule, now, key: `session:${cid}:${entryId || event.id}:${event.kind}`, source: event.kind, topicId: event.topicId,
        version: at, readThrough: at, expiresAt: at + PUSH_TTL,
        facts: [notificationFact(event.kind, event.privateContext, event.summary, event.topicTitle)],
        current: async tx => {
          const topic = (await tx.doc(KuloStateDoc)).topics?.[event.topicId];
          if (!topic || topic.conversationId !== cid) return;
          if (typeof entryId === "string" && event.kind === "attention_required") {
            const card = (await tx.doc(UiCardsDoc)).cards[entryId];
            if (!card || card.status !== "ready" || !card.actions.length) return;
            return canonicalFingerprint([scope(topic), card]);
          }
          if (typeof entryId === "number" && entryId > 0 && (await tx.entry(entryId as EntryId))?.conversationId !== cid) return;
          return scope(topic);
        },
      });
      if (input) await this.#offer(input, event.topicId, event.kind, { business, at, sensitive: !!event.privateContext, sent });
    } catch (e) { issue(e); }
  }

  consider(situationId: string, topicId: string, eventIds: readonly string[], requiresRule = false, approved?: () => void) {
    if (this.#blocked()) return;
    void this.#consider(situationId, topicId, eventIds, requiresRule).then(ok => { if (ok) approved?.(); }).catch(issue);
  }

  async #consider(situationId: string, topicId: string, eventIds: readonly string[], requiresRule: boolean) {
    const rule = await this.#current(), now = Date.now();
    if (rule.mode !== "smart" || !P.isQuietAt(rule, now) || this.#blocked()) return;
    const input = await buildQuietUrgencyInput(this.host, {
      situationId, topicId, eventIds, requiresRule, rule, recipientId: this.#owner().recipientId, target: "owner-device", now,
    });
    if (input) return this.#offer(input, topicId, "assistant_alert", { situationId, sensitive: true });
  }

  async #offer(input: QuietUrgencyInput, topicId: string, kind: Event["kind"], options: GrantOptions) {
    const grant = await this.#grant(input, topicId, options);
    if (!grant || grant.offered || grant.consumed || this.#blocked()) return;
    grant.offered = true;
    this.host.emitUrgent({
      id: input.eventId, topicId, kind, urgency: "critical", createdAt: Date.now(), messageAt: options.at,
      summary: "有一件需要尽快处理的事。", privateContext: options.sensitive,
    });
    return true;
  }

  async #grant(input: QuietUrgencyInput, topicId: string, options: GrantOptions): Promise<Grant | undefined> {
    const decision = await this.#review.review(input);
    if (!decision.allow || this.#blocked() || Date.now() >= decision.expiresAt) return;
    const grant: Grant = { input, until: decision.expiresAt, topicId, ...options };
    if (!await this.host.harness.commit(tx => this.#valid(tx, grant, false), BG)) return;
    const now = Date.now();
    if (this.#blocked() || this.#rule?.revision !== input.rule.revision || now >= grant.until || !P.isQuietAt(input.rule, now)) return;
    for (const [key, value] of this.#permits) if (value.until <= now) this.#permits.delete(key);
    const prior = this.#permits.get(input.eventId);
    if (prior) return prior;
    this.#permits.set(input.eventId, grant);
    return grant;
  }

  async #valid(tx: Tx, grant: Grant, consume: boolean, target?: string) {
    const { input, until, topicId, situationId } = grant;
    const rule = effectiveQuietHours((await tx.doc(AssistantDoc)).quietHours);
    const now = Date.now();
    if (this.#blocked() || grant.consumed || rule.mode !== "smart" || rule.revision !== input.rule.revision ||
        !P.isQuietAt(rule, now) || until <= now || !await input.isCurrent(tx)) return false;
    const key = { ...this.#owner(), ...businessOf(grant) };
    const prior = await findQuietMemberInTx(tx, key);
    if (prior?.attemptedAt !== undefined || prior?.closedAt !== undefined) return false;
    if (!consume) return true;
    if (!target || (grant.device && target !== "local:" + grant.device)) return false;
    if (!prior && !await enqueueInTx(tx, { ...key, scope: situationId ? "assistant" : "notification",
      kind: situationId ? "decision" : "other", topicId, entryId: situationId,
      now, policyRevision: rule.revision, expiresAt: situationId ? input.deadlineAt : until })) return false;
    return recordOutcomeInTx(tx, { ...key, now, outcome: "attempted", deliveryTarget: canonicalFingerprint([target]), deliveryExpiresAt: until });
  }

  #live(grant: Grant) {
    return !this.#blocked() && this.#rule?.revision === grant.input.rule.revision &&
      this.#rule.mode === "smart" && Date.now() < grant.until && P.isQuietAt(this.#rule);
  }

  async #consume(grant: Grant, target: string) {
    if (!this.#live(grant) || grant.consumed ||
        !await this.host.harness.commit(tx => this.#valid(tx, grant, true, target), BG)) return false;
    grant.consumed = true;
    this.sync();
    if (!this.#live(grant)) return false;
    grant.sent?.();
    return true;
  }

  /** Local clients and remote transports compete for one final delivery. */
  async claim(eventId: string, topicId: string, principal: string) {
    const denied = { allowed: false, revision: -1, expiresAt: 0 };
    const grant = this.#permits.get(eventId);
    if (!grant || grant.topicId !== topicId || !principal || grant.device && grant.device !== principal ||
        !await this.#consume(grant, "local:" + principal)) return denied;
    this.#permits.delete(eventId);
    return { allowed: true, revision: grant.input.rule.revision, expiresAt: Math.min(grant.until, Date.now() + 3_000) };
  }
  async prepareDeviceAlert(alert: DeviceAlertInput): Promise<DeviceAlertPermit | undefined> {
    try {
      const rule = await this.#current(), now = Date.now();
      const valid = () => !this.#blocked() && this.#rule?.revision === rule.revision && Date.now() < alert.expiresAt && (alert.current?.() ?? true);
      if (!valid() || !alert.target || !alert.eventId || alert.createdAt < this.#changedAt) return;
      if (!P.isQuietAt(rule, now)) {
        if (P.isQuietAt(rule, alert.createdAt)) return;
        const isCurrent = () => valid() && this.allowsLocal();
        return { isCurrent, recheck: async () => (await this.#current()).revision === rule.revision && isCurrent() };
      }
      if (rule.mode !== "smart") return;
      const android = alert.kind === "android_notify";
      const situationId = alert.kind === "ha_announce" && alert.eventId.startsWith("situation:")
        ? alert.eventId.slice("situation:".length) : undefined;
      const sit = situationId ? (await this.host.harness.snapshot(AssistantDoc, BG))?.situations[situationId] : undefined;
      const topicId = sit?.linkedTopicId ?? "root";
      const input = situationId
        ? await buildQuietUrgencyInput(this.host, {
          situationId, topicId, eventIds: sit?.eventIds ?? [], rule, recipientId: this.#owner().recipientId,
          target: "owner-device", now,
        })
        : await prepareQuietEvent(this.host, {
          rule, now, key: canonicalFingerprint([alert.kind, alert.target, alert.eventId]), version: alert.createdAt,
          topicId, target: alert.target, source: alert.kind, expiresAt: alert.expiresAt,
          facts: [notificationFact(alert.kind, false, alert.text)],
          current: async () => valid() ? canonicalFingerprint([alert.target, alert.text]) : undefined,
        });
      if (!input || !valid()) return;
      const grant = await this.#grant(input, topicId, { situationId, device: android ? alert.target : undefined });
      if (!grant || grant.consumed || !valid()) return;
      if (!android && !await this.#consume(grant, "ha:" + alert.target)) return;
      const isCurrent = () => valid() && this.#live(grant) && (!android || !grant.consumed);
      return {
        eventId: input.eventId, isCurrent, recheck: async () => isCurrent() &&
          await this.host.harness.commit(tx => input.isCurrent(tx), BG) && isCurrent(),
      };
    } catch (e) { issue(e); return; }
  }

  readonly authorizeQuiet: AuthorizePushQuiet = async (event, target, consume) => {
    const deny = { allowed: false, version: -1 };
    try {
      const rule = await this.#current(), now = Date.now(), version = rule.revision;
      if (this.#blocked() || now >= (event.expiresAt ?? Infinity)) return deny;
      const offer = event.eventId.startsWith(urgent);
      if (!P.isQuietAt(rule, now)) {
        if (offer || event.eventId.startsWith(digest) && !await this.#digestCurrent(event.eventId)) return deny;
        return { allowed: this.allowsLocal(), version, expiresAt: this.#change(rule, now) };
      }
      if (event.eventId.startsWith(digest) || offer && event.test || consume && target === "push") return deny;
      const grant = offer ? this.#permits.get(event.eventId) : await this.#pushGrant(event, rule, now);
      if (!grant || grant.device || !this.#live(grant) || grant.consumed ||
          grant.sensitive && target !== "push" && !target.startsWith("apns:")) return deny;
      if (consume) {
        if (!await this.#consume(grant, target)) return deny;
        if (event.notificationId && target.startsWith("apns:")) {
          grant.notificationId = event.notificationId;
          this.presentation.track(event.notificationId, target.slice(5), grant.topicId, grant.until, version,
            async () => this.#live(grant) && await this.host.harness.commit(tx => grant.input.isCurrent(tx), BG) && this.#live(grant));
        }
      } else if (!await this.host.harness.commit(tx => this.#valid(tx, grant, false), BG) || !this.#live(grant)) return deny;
      return { allowed: true, version, expiresAt: grant.until, singleUse: true };
    } catch (e) { issue(e); return deny; }
  };

  async #pushGrant(event: PushQuietEvent, rule: Rule, now: number) {
    const dest = event.destination;
    const ticket = !event.test && dest?.kind === "task" ? dest.ticketId : undefined;
    const business = ticket ? await this.#keepTicket(event, ticket, rule) : undefined;
    if (ticket && !business || rule.mode !== "smart" || event.createdAt < this.#changedAt) return;
    const topicId = dest?.kind === "topic" ? dest.topicId : "root";
    const at = event.messageAt ?? event.createdAt;
    const input = await prepareQuietEvent(this.host, {
      rule, now, key: "push:" + event.eventId, version: business?.eventVersion ?? at, source: event.category,
      topicId, expiresAt: Math.min(event.createdAt + PUSH_TTL, event.expiresAt ?? Infinity),
      readThrough: dest?.kind === "topic" ? at : undefined,
      facts: [event.test ? "用户发起的测试通知" : notificationFact(event.category, event.privateContext, event.summary, event.title)],
      current: async tx => {
        if (!ticket) return canonicalFingerprint([event.eventId, event.category, at]);
        const t = (await tx.doc(KuloStateDoc)).tickets?.[ticket];
        if (t && t.updatedAt === business?.eventVersion && ["ready", "failed", "blocked", "waiting"].includes(t.status)) {
          return canonicalFingerprint([ticket, t.status, t.updatedAt]);
        }
      },
    });
    if (!input) return;
    const grant = await this.#grant(input, topicId, { business, sensitive: !!event.privateContext });
    if (!grant || grant.consumed) return;
    this.#permits.set(event.eventId, grant);
    if (ticket && !event.eventId.startsWith("completed.") && !grant.offered) {
      grant.offered = true;
      this.host.emitLocalUrgent?.({
        id: input.eventId, topicId, kind: "assistant_alert", urgency: "critical", createdAt: now,
        summary: "有一件需要尽快处理的事。", privateContext: true,
      });
    }
    return grant;
  }

  readonly onQuietOutcome: OnQuietOutcome = async (event, outcome, deliveryExpiresAt) => {
    const grant = this.#permits.get(event.eventId);
    if (!grant?.consumed) return;
    if (grant.notificationId && outcome === "failed") this.presentation.revoke(grant.notificationId);
    await this.host.harness.commit(tx => recordOutcomeInTx(tx, {
      ...this.#owner(), ...businessOf(grant), now: Date.now(), outcome, deliveryExpiresAt,
    }), BG);
    this.#permits.delete(event.eventId);
    this.#permits.delete(grant.input.eventId);
    this.sync();
  };

  async #keepTicket(event: PushQuietEvent, ticketId: string, rule: Rule) {
    const business = await this.host.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).tickets?.[ticketId];
      if (!t) return;
      // Validate the producer's original revision before recording a digest or requesting a decision.
      if (event.category === "reply_completed") {
        if (t.status !== "ready" || t.completedAt !== event.createdAt) return;
      } else if (t.updatedAt !== event.createdAt ||
          (event.category === "ticket_failed" ? t.status !== "failed" :
            event.category !== "ticket_attention" || (t.status !== "blocked" && t.status !== "waiting"))) return;
      const key = { eventId: `ticket.${ticketId}`, eventVersion: t.updatedAt };
      await enqueueInTx(tx, {
        ...this.#owner(), ...key, ticketId, scope: key.eventId,
        kind: t.status === "ready" ? "result" : "decision", policyRevision: rule.revision, now: Date.now(),
      });
      return key;
    }, BG);
    this.sync();
    return business;
  }

  async #eligible(tx: Tx, member: QuietDigestMember) {
    const state = await tx.doc(KuloStateDoc);
    if (member.hubId !== this.host.hubId()) return false;
    if (member.ticketId) {
      const ticket = state.tickets?.[member.ticketId];
      return !!ticket && ticket.updatedAt === member.eventVersion && ["ready", "blocked", "waiting", "failed"].includes(ticket.status);
    }
    const topic = member.topicId && state.topics?.[member.topicId];
    if (!topic || topic.deletedAt || topic.archived) return false;
    const reads = await tx.doc(TopicReadsDoc);
    const readAt = reads.hubId === member.hubId ? reads.topicReadAt[topic.id] ?? 0 : 0;
    if (member.scope === "assistant") {
      const asst = await tx.doc(AssistantDoc);
      const sit = asst.situations?.[String(member.entryId)];
      return !!sit && sit.status === "open" && !sit.readAt && !sit.repliedAt &&
        !sit.completedAt && isAssistantAppActive(asst, sit.sourceApp) && readAt < member.createdAt;
    }
    if (scope(topic) !== member.scope || readAt >= Number(member.eventVersion)) return false;
    if (typeof member.entryId === "string") {
      const card = (await tx.doc(UiCardsDoc)).cards[member.entryId];
      return card?.status === "ready" && card.actions.length > 0;
    }
    const entry = member.entryId && await tx.entry(member.entryId as EntryId);
    return !!entry && entry.conversationId === topic.conversationId;
  }
  async #digestCurrent(id: string) {
    return this.host.harness.commit(async tx => {
      const ledger = await tx.doc(QuietDigestDoc), d = ledger.digests[id];
      if (!d || !d.keys.length || d.hubId !== this.host.hubId()) return false;
      for (const key of d.keys) {
        const member = ledger.members[key];
        if (member && (!member.closedReason || member.closedReason === "digest") &&
            !member.readAt && !member.displayedAt && !member.resolvedAt && !member.revokedAt &&
            (!member.expiresAt || member.expiresAt > Date.now()) && await this.#eligible(tx, member)) return true;
      }
      return false;
    }, BG);
  }

  sync() {
    if (this.#closed) return;
    if (this.#busy) { this.#dirty = true; return; }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.flush().catch(issue); }, 100);
    this.#timer.unref?.();
  }
  async flush() {
    if (this.#blocked() || !this.host.hasListener()) return;
    if (this.#busy) { this.#dirty = true; return; }
    this.#busy = true;
    clearTimeout(this.#timer);
    let next: number | null = Date.now() + 60_000;
    try {
      const h = this.host.harness;
      const rule = await this.#current(), now = Date.now();
      next = await h.commit(tx => nextDigestDueInTx(tx, { ...this.#owner(), now }), BG);
      if (next === null || next > now) return;
      if (P.isQuietAt(rule, now)) { next = this.#change(rule, now) ?? now + 60_000; return; }
      for (let i = 0; i < 12 && !this.#blocked() && this.host.hasListener(); i++) {
        const claim = await h.commit(async tx => {
          if (P.isQuietAt(effectiveQuietHours((await tx.doc(AssistantDoc)).quietHours))) return;
          return claimDigestInTx(tx, { ...this.#owner(), now: Date.now(), eligible: m => this.#eligible(tx, m) });
        }, BG);
        if (!claim) break;
        const lease = { digestId: claim.digestId, leaseId: claim.leaseId };
        const final = await h.commit(async tx => {
          const current = effectiveQuietHours((await tx.doc(AssistantDoc)).quietHours);
          const now = Date.now();
          if (P.isQuietAt(current, now)) {
            await settleDigestInTx(tx, { ...lease, now, outcome: "deferred", dueAt: this.#change(current, now) });
            return;
          }
          return validateDigestInTx(tx, { ...lease, now, eligible: m => this.#eligible(tx, m) });
        }, BG);
        if (!final) break;
        let outcome: "unknown" | "deferred" = "deferred";
        try {
          if (!this.allowsLocal() || !this.host.hasListener()) break;
          const first = final.members[0]!;
          outcome = "unknown"; // An observer is not a display receipt.
          this.host.emit({
            id: final.digestId, dedupeKey: final.digestId, kind: "assistant_alert", topicId: first.topicId ?? "root",
            summary: `有 ${final.members.length} 件事待查看。`, createdAt: Date.now(),
          });
        } finally {
          await h.commit(tx => settleDigestInTx(tx, { ...lease, now: Date.now(), outcome }), BG);
        }
      }
      next = await h.commit(tx => nextDigestDueInTx(tx, { ...this.#owner(), now: Date.now() }), BG);
    } catch (e) {
      next = Date.now() + 60_000;
      throw e;
    } finally {
      this.#busy = false;
      if (this.#dirty) { this.#dirty = false; this.sync(); }
      else if (next !== null && !this.#closed) {
        const delay = Math.min(60_000, Math.max(200, next - Date.now()));
        this.#timer = setTimeout(() => { void this.flush().catch(issue); }, delay);
        this.#timer.unref?.();
      }
    }
  }
}
