import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import {
  isAssistantDecisionItem, isAssistantItemExpired, safeJsonForXmlTag,
  type AssistantDismissTarget, type AssistantItemAction, type AssistantItemKind,
  type AssistantItemView, type AssistantPendingAction, type AssistantQuietHours,
  type AssistantWatchRule, type ChatAttachment, type MessagePart, type TopicSummary,
} from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantLedger, StoredAssistantDigest, StoredAssistantEvent } from "./assistant-ledger.js";
import {
  evaluateWatchRulesForEvents, formatWatchRulesForPrompt, isWatchRuleActiveAt, isWithinQuietHours,
  type ExecuteProactiveWakeInput, type ExecuteProactiveWakeOutcome,
} from "./assistant-proactive.js";
import { isCriticalSafetyAlert } from "./assistant-proactive-guard.js";
import {
  AssistantDoc, buildCoordinatorPromptPayload, claimPendingActionInDoc, COORDINATOR_SYSTEM_PROMPT,
  dismissAssistantItemInDoc, dismissAssistantItemsInDoc, ensureAssistantState, fallbackCoordinatorDecision,
  finalizePendingActionInDoc, findSituationByKey, isAssistantAppActive, isSameAssistantAppFamily,
  normalizeSorterDisposition, parseCoordinatorDecision, parseSorterOutput, plainJson, pruneExpiredAssistantItemsInDoc,
  reconcileDispatchedActionsInDoc, resolveAssistantItemInDoc, selectActiveAssistantItems, situationIdFromKey,
  SORTER_SYSTEM_PROMPT, updatePendingActionFailureInDoc, upsertAssistantCardInDoc,
  type AssistantDurableState, type CoordinatorDecision, type SorterParsedResult,
} from "./assistant-state.js";
import { ChatAttachmentGrantsDoc } from "./chat-attachment-deliveries.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import {
  assertDeliveryIntent, DeliveryReceiptDoc, writeDeliveryReceipt, type DeliveryAck, type DeliveryIntent,
} from "./delivery-receipts.js";
import { applyTopicPreview, ensureDefaultRootTopic, KuloStateDoc, listSortedTopics, summarizeTopicPreview } from "./state.js";
import { ContentPublicationEntry, type ContentPublicationData } from "./ui-cards.js";

export { parseCoordinatorDecision, parseSorterOutput, situationIdFromKey, type CoordinatorDecision, type SorterParsedResult };

const snapItems = (doc: AssistantDurableState, now: number) =>
  ({ revision: doc.assistantRevision, items: selectActiveAssistantItems(doc.items, now) });

async function withTimeout<T>(ctrls: Set<AbortController>, ms: number, fn: (sig: AbortSignal) => Promise<T>): Promise<T> {
  const c = new AbortController(), t = setTimeout(() => c.abort(), ms);
  ctrls.add(c); t.unref();
  try { return await fn(c.signal); }
  finally { clearTimeout(t); ctrls.delete(c); }
}

// --- Echo Suppressor ---

export const ECHO_DEFAULT_TTL_MS = 15_000;
const ECHO_MIN = 12, ECHO_MAX = 128, SELF_TTL = 30_000, SELF_MAX = 64;
const BROWSER_RE = /^(?:com\.google\.chrome|com\.apple\.safari|company\.thebrowser\.browser|com\.microsoft\.edgemac|org\.mozilla\.firefox|com\.brave\.browser|com\.operasoftware\.opera|com\.vivaldi\.vivaldi|com\.github\.electron)(?:\.|$)/i;
const SEC_RE = /(?:门锁|安防|告警|报警|烟雾|燃气|漏水|入侵|alarm|security|lock|smoke|gas|leak)/i;
const normEcho = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const hashEcho = (s: string) => createHash("sha256").update(s).digest("hex");

type EchoToken = { appId: string; hash: string; senders: Set<string>; reqSender: boolean; expiresAt: number };
type EchoIn = { appId: string; driverId?: string; sender?: string; title?: string; body: string; now?: number };
type EchoOut = { appId: string; body: string; selfSenders?: readonly string[]; requireSenderMatch?: boolean; ttlMs?: number; now?: number };

const pruneExp = (list: Array<{ expiresAt: number }>, now: number) => {
  for (let i = list.length - 1; i >= 0; i--) if (list[i]!.expiresAt <= now) list.splice(i, 1);
};
const pushCap = <T extends { expiresAt: number }>(list: T[], item: T, now: number, max: number) => {
  pruneExp(list, now); list.push(item); if (list.length > max) list.splice(0, list.length - max);
};
function prepEcho(appRaw: string, body: string, title?: string) {
  const appId = appRaw.trim().toLowerCase(), norm = normEcho(body);
  if (!appId || appId === "home-assistant" || SEC_RE.test(`${title ?? ""} ${body}`) || Array.from(norm).length < ECHO_MIN) return null;
  return { appId, hash: hashEcho(norm) };
}

export class AssistantEchoSuppressor {
  readonly #tokens: EchoToken[] = [];
  readonly #self: Array<{ norm: string; expiresAt: number }> = [];

  recordSelfNotification(body: string | undefined, now = Date.now()) {
    const norm = normEcho(body ?? "");
    if (norm) pushCap(this.#self, { norm, expiresAt: now + SELF_TTL }, now, SELF_MAX);
  }
  isSelfNotificationEcho(c: EchoIn): boolean {
    if (!BROWSER_RE.test(c.appId.trim().toLowerCase()) || (c.title ?? "").trim().toLowerCase() !== "kulo") return false;
    pruneExp(this.#self, c.now ?? Date.now());
    const body = normEcho(c.body);
    return Boolean(body && this.#self.some((t) => body === t.norm || body.includes(t.norm) || t.norm.includes(body)));
  }
  recordOutgoing(i: EchoOut): boolean {
    const p = prepEcho(i.appId, i.body);
    if (!p) return false;
    const now = i.now ?? Date.now(), ttl = Math.max(1_000, Math.min(i.ttlMs ?? ECHO_DEFAULT_TTL_MS, 30_000));
    pushCap(this.#tokens, {
      ...p, senders: new Set((i.selfSenders ?? []).map(normEcho).filter(Boolean)),
      reqSender: Boolean(i.requireSenderMatch), expiresAt: now + ttl,
    }, now, ECHO_MAX);
    return true;
  }
  consumeIfEcho(c: EchoIn): boolean {
    const p = prepEcho(c.appId, c.body, c.title);
    if (!p) return false;
    pruneExp(this.#tokens, c.now ?? Date.now());
    const sender = c.sender ? normEcho(c.sender) : "";
    for (let i = 0; i < this.#tokens.length; i++) {
      const t = this.#tokens[i]!;
      if (t.appId !== p.appId || t.hash !== p.hash) continue;
      if (sender && (t.senders.size ? !t.senders.has(sender) : (t.reqSender || c.driverId === "lark-cli"))) continue;
      this.#tokens.splice(i, 1);
      return true;
    }
    return false;
  }
  get activeCount() { pruneExp(this.#tokens, Date.now()); return this.#tokens.length; }
  clear() { this.#tokens.length = 0; this.#self.length = 0; }
}

// --- Background Event Sorter ---

interface EscalationPayload {
  digest: StoredAssistantDigest; events: StoredAssistantEvent[];
  matchedRuleIds?: string[]; deterministicRuleIds?: string[];
}
interface SorterOptions {
  ledger: AssistantLedger; ambientModel: AmbientModelService; redact: (t: string) => string;
  onNotifyBrain: (i: EscalationPayload) => void; echoSuppressor?: AssistantEchoSuppressor;
  getWatchConfig?: () => Promise<{ rules: AssistantWatchRule[]; quietHours?: AssistantQuietHours }>;
  shouldSkipCloudModel?: () => Promise<boolean>; isCloudCapped?: () => boolean;
  coalesceWindowMs?: number; maxCoalesceMs?: number; maxCallsPerMinute?: number;
}
export const MAX_SORTER_PROMPT_EVENTS = 12;
const PROMPT_HEAD = 2, PROMPT_TAIL = MAX_SORTER_PROMPT_EVENTS - PROMPT_HEAD;
interface Bucket { events: StoredAssistantEvent[]; slide: NodeJS.Timeout | null; max: NodeJS.Timeout | null; }
type DigestIn = Pick<StoredAssistantDigest, "createdAt" | "category" | "disposition" | "urgency" | "digest" | "eventIds" | "situationKey"> & { direction?: StoredAssistantDigest["direction"] };

const digestTs = (s: StoredAssistantEvent, now: number) =>
  s.driverId === "lark-cli" && s.occurredAt > 0 && s.occurredAt <= now + 60_000 ? s.occurredAt : now;
const clearBucket = (b: Bucket) => { if (b.slide) clearTimeout(b.slide); if (b.max) clearTimeout(b.max); };

function effectiveSample(events: readonly StoredAssistantEvent[]): StoredAssistantEvent {
  const s = events.at(-1)!, mentionsMe = events.length > 1 && events.some((e) => e.messageMeta?.mentionsMe === true);
  if (events.length === 1 || (!s.messageMeta && !mentionsMe)) return s;
  return {
    ...s,
    messageMeta: {
      ...(s.messageMeta ?? {}), ...(mentionsMe ? { mentionsMe: true } : {}),
      backfill: events.every((e) => e.messageMeta?.backfill === true) || undefined,
      deleted: events.every((e) => e.messageMeta?.deleted === true) || undefined,
    },
  };
}

export class AssistantSorter {
  readonly #opt: SorterOptions;
  readonly #coalesceMs: number;
  readonly #maxCoalesceMs: number;
  readonly #maxPerMin: number;
  readonly #buckets = new Map<string, Bucket>();
  readonly #ctrls = new Set<AbortController>();
  readonly #calls: number[] = [];
  readonly #queue = new SerialQueue();
  #closed = false;

  constructor(opt: SorterOptions) {
    this.#opt = opt;
    this.#coalesceMs = Math.max(0, opt.coalesceWindowMs ?? 8_000);
    this.#maxCoalesceMs = Math.max(this.#coalesceMs, opt.maxCoalesceMs ?? 25_000);
    this.#maxPerMin = Math.max(1, opt.maxCallsPerMinute ?? 20);
  }
  #run(fn: () => Promise<void>) { void this.#queue.run(fn).catch(() => {}); }
  #save(s: StoredAssistantEvent, f: DigestIn) {
    return this.#opt.ledger.recordDigest(compact({
      appId: s.appId, appLabel: s.appLabel, threadHint: s.threadHint,
      driverId: s.driverId, direction: f.direction ?? s.direction, ...f,
    }), this.#opt.redact);
  }
  #emit(digest: StoredAssistantDigest, events: StoredAssistantEvent[], matched: string[], det: string[]) {
    this.#opt.onNotifyBrain(compact({
      digest, events, matchedRuleIds: matched.length ? matched : undefined,
      deterministicRuleIds: det.length ? det : undefined,
    }));
  }

  async recoverUndigested(sinceMs?: number): Promise<number> {
    if (this.#closed) return 0;
    const list = await this.#opt.ledger.listUndigestedEvents(compact({ sinceMs, limit: 100 }));
    if (list.length && !this.#closed) this.enqueue(list);
    return list.length;
  }

  enqueue(events: readonly StoredAssistantEvent[]) {
    if (this.#closed || !events.length) return;
    const saveNow = (ev: StoredAssistantEvent, f: DigestIn) =>
      this.#run(async () => { if (!this.#closed) await this.#save(ev, f); });
    for (const ev of events) {
      if (ev.direction === "outgoing") {
        const tgt = ev.title || ev.threadHint || ev.appLabel;
        saveNow(ev, {
          createdAt: digestTs(ev, Date.now()), category: "message", disposition: "archive", urgency: "low",
          digest: (ev.messageMeta?.deleted ? `我在「${tgt}」撤回了一条消息` : `我在「${tgt}」回复：${ev.body.slice(0, 120)}`).slice(0, 200),
          eventIds: [ev.id], situationKey: `${ev.appId}:${ev.threadHint || ev.title || "self"}`.slice(0, 120), direction: "outgoing",
        });
        continue;
      }
      if (this.#opt.echoSuppressor?.isSelfNotificationEcho(ev) || this.#opt.echoSuppressor?.consumeIfEcho(ev)) {
        saveNow(ev, {
          createdAt: Date.now(), category: "noise", disposition: "noise", urgency: "low",
          digest: `[${ev.appLabel}] ${ev.title || ev.sender || "回执"}（已抑制本机外发回声）`.slice(0, 200),
          eventIds: [ev.id], situationKey: `${ev.appId}:${ev.threadHint || ev.sender || ev.title || "echo"}`.slice(0, 120),
        });
        continue;
      }
      const key = `${ev.appId}\0${ev.threadHint || ev.sender || ev.title || "default"}${ev.messageMeta?.threadId ? `\0${ev.messageMeta.threadId}` : ""}`;
      let b = this.#buckets.get(key);
      if (!b) {
        b = { events: [], slide: null, max: null };
        this.#buckets.set(key, b);
        if (this.#maxCoalesceMs > 0) { b.max = setTimeout(() => this.#flush(key), this.#maxCoalesceMs); b.max.unref(); }
      }
      b.events.push(ev);
      if (b.slide) clearTimeout(b.slide);
      if (this.#coalesceMs === 0) this.#flush(key);
      else { b.slide = setTimeout(() => this.#flush(key), this.#coalesceMs); b.slide.unref(); }
    }
  }

  async flushAll() { for (const k of [...this.#buckets.keys()]) this.#flush(k); await this.#queue.drain().catch(() => {}); }
  async close() {
    this.#closed = true;
    for (const b of this.#buckets.values()) clearBucket(b);
    this.#buckets.clear();
    for (const c of this.#ctrls) c.abort();
    this.#ctrls.clear();
    await this.#queue.drain().catch(() => {});
  }
  #flush(key: string) {
    const b = this.#buckets.get(key);
    if (!b) return;
    this.#buckets.delete(key); clearBucket(b);
    if (!this.#closed && b.events.length) this.#run(() => this.#process(b.events));
  }

  async #process(events: StoredAssistantEvent[]) {
    if (this.#closed || !events.length) return;
    const sample = events.at(-1)!, now = Date.now(), eventIds = events.map((e) => e.id);
    const watch = await this.#opt.getWatchConfig?.().catch(() => undefined);
    const wEval = evaluateWatchRulesForEvents(watch?.rules, events, now);
    const detIds = wEval.deterministicMatches.map((r) => r.id), semIds = new Set(wEval.semanticCandidates.map((r) => r.id));

    while (this.#calls.length && now - this.#calls[0]! >= 60_000) this.#calls.shift();
    const fbSum = `[${sample.appLabel}] ${sample.title || sample.sender || ""}${sample.body ? `：${sample.body}` : ""}`.trim().slice(0, 200);
    const fbKey = `${sample.appId}:${sample.threadHint || sample.sender || sample.title || "general"}`.slice(0, 120);
    const mkFb = (isHa: boolean): SorterParsedResult => {
      const force = isHa || detIds.length > 0;
      return {
        digest: fbSum, category: isHa ? "security" : "general", disposition: force ? "notify_brain" : "archive",
        urgency: force ? "high" : "low", situationKey: fbKey, title: (sample.title || sample.appLabel).slice(0, 80),
      };
    };

    const skip = this.#calls.length >= this.#maxPerMin || Boolean(await this.#opt.shouldSkipCloudModel?.());
    let parsed: SorterParsedResult;
    if (skip) parsed = mkFb(sample.appId === "home-assistant");
    else {
      this.#calls.push(now);
      try {
        const fmt = (ev: StoredAssistantEvent) => compact({
          app: ev.appLabel, appId: ev.appId, sender: ev.sender ?? ev.title, subtitle: ev.subtitle, direction: ev.direction,
          mentionsMe: ev.messageMeta?.mentionsMe || undefined, mentionsAll: ev.messageMeta?.mentionsAll || undefined,
          mutedChat: ev.messageMeta?.mutedChat || undefined, body: ev.body.slice(0, 600), at: new Date(ev.occurredAt).toISOString(),
        });
        const payload = events.length > MAX_SORTER_PROMPT_EVENTS
          ? [...events.slice(0, PROMPT_HEAD).map(fmt), { omittedEvents: events.length - MAX_SORTER_PROMPT_EVENTS, note: "middle burst omitted" }, ...events.slice(-PROMPT_TAIL).map(fmt)]
          : events.map(fmt);
        const rp = formatWatchRulesForPrompt(wEval.semanticCandidates);
        const raw = await withTimeout(this.#ctrls, 18_000, (signal) => this.#opt.ambientModel.completeZeroToolJson({
          systemPrompt: SORTER_SYSTEM_PROMPT,
          userContent: `${rp ? `${rp}\n` : ""}<untrusted_events>\n${safeJsonForXmlTag(payload)}\n</untrusted_events>`,
          maxTokens: 400, signal, allowCloudFallback: !this.#opt.isCloudCapped?.(),
        }));
        parsed = parseSorterOutput(raw, sample, semIds);
      } catch { parsed = mkFb(false); }
    }

    if (this.#closed) return;
    const matchedIds = skip ? detIds : [...new Set([...detIds, ...(parsed.matchedRuleIds ?? [])])];
    const norm = skip ? parsed : normalizeSorterDisposition(parsed, effectiveSample(events), { hasMatchedRule: matchedIds.length > 0 });
    const saved = await this.#save(sample, {
      createdAt: digestTs(sample, skip ? now : Date.now()), category: norm.category, disposition: norm.disposition,
      urgency: norm.urgency, digest: norm.digest, eventIds, situationKey: norm.situationKey,
    });
    if (saved.disposition === "notify_brain" && !this.#closed) this.#emit(saved, events, matchedIds, detIds);
  }
}

// --- Coordinator & Right-Rail Item Actions ---

type ItemAck = DeliveryAck & { itemId?: string };
type ItemsSnap = { revision: number; items: AssistantItemView[] };

interface CoordinatorHost {
  harness: Harness; ledger: AssistantLedger; ambientModel: AmbientModelService;
  agentName(): string; redact(t: string): string;
  envDisplayName(id: string): string | undefined; isForegroundBusy(): boolean;
  canMutateState?(): boolean; shouldSkipCloudModel?(): Promise<boolean>;
  createDetachedOrchestratorConversation(ctx: Context): Promise<{ id: ConversationId }>;
  onItemsChanged(rev: number, items: AssistantItemView[]): void;
  onTopicsChanged(topics: TopicSummary[]): void; onTopicContentChanged?(id: string): void;
  onMutedAppsChanged?(apps: string[]): void;
  materializeSnapshot?(ref: string, convId: number): Promise<ChatAttachment | undefined>;
  executePendingAction?(action: AssistantPendingAction): Promise<{ ok: boolean; preDispatch?: boolean; error?: string }>;
  executeProactiveWake?(i: ExecuteProactiveWakeInput): Promise<ExecuteProactiveWakeOutcome>;
  onCardAlertNotification?(i: { situationId: string; topicId?: string; title: string; summary: string; isCritical?: boolean }): void;
  onAlertSurfaced?(e: { situationId: string; kind: AssistantItemKind; sourceApp: string; sourceLabel: string; title: string; summary: string; urgency: "low" | "normal" | "high" }): void;
}

const DIGEST_WIN_MS = 8 * 3_600_000, DEFER_MS = 4_000, SWEEP_MS = 5 * 60_000, DRAIN_MS = 2_000;
const GENERIC_OUT = new Set(["飞书", "飞书私聊", "飞书群聊", "私聊", "群聊", "lark", "feishu"]);
const inFlightErr = () => new KuloHttpError(409, "action_in_flight_or_unknown", "该动作正在执行或结果未决，请先核对目标应用。");

function mergeEsc(prev: EscalationPayload | undefined, next: EscalationPayload): EscalationPayload {
  if (!prev) return next;
  const uniq = (a?: string[], b?: string[]) => { const u = [...new Set([...(a ?? []), ...(b ?? [])])]; return u.length ? u : undefined; };
  const seen = new Set<string>();
  const events = [...prev.events, ...next.events].filter((e) => !seen.has(e.id) && (seen.add(e.id), true)).slice(-16);
  return compact({ digest: next.digest, events, matchedRuleIds: uniq(prev.matchedRuleIds, next.matchedRuleIds), deterministicRuleIds: uniq(prev.deterministicRuleIds, next.deterministicRuleIds) });
}
function matchesOutgoing(item: AssistantItemView, sitKey: string | undefined, sitTitle: string | undefined, ev: StoredAssistantEvent): boolean {
  if (isAssistantDecisionItem(item) || item.sourceApp === "home-assistant" || !isSameAssistantAppFamily(item.sourceApp, ev.appId)) return false;
  if (ev.occurredAt < item.updatedAt - 60_000) return false;
  const m = ev.messageMeta, chat = (m?.chatId || ev.threadHint || "").trim().toLowerCase(), title = ev.title.trim().toLowerCase(), key = (sitKey ?? "").toLowerCase();
  const okTitle = title.length >= 2 && !GENERIC_OUT.has(title) && (item.title.toLowerCase().includes(title) || (sitTitle ?? "").toLowerCase().includes(title) || key.includes(title));
  return (Boolean(chat && key.includes(chat)) || okTitle) && (m?.chatType === "p2p" || Boolean(m?.replyToMessageId || m?.threadId));
}
async function checkReceipt(tx: Tx, intent: DeliveryIntent | undefined, rejectAdmitted: boolean): Promise<ItemAck | undefined> {
  if (!intent) return undefined;
  const r = await tx.doc(DeliveryReceiptDoc, intent.key, { fingerprint: intent.fingerprint, action: intent.action });
  assertDeliveryIntent(r, intent);
  if (r.phase === "complete") return r.ack as ItemAck;
  if (rejectAdmitted && r.phase === "admitted") throw inFlightErr();
  return undefined;
}

export class AssistantCoordinator {
  readonly #host: CoordinatorHost;
  readonly #inFlight = new Set<string>();
  readonly #promises = new Set<Promise<void>>();
  readonly #pending = new Map<string, EscalationPayload>();
  readonly #ctrls = new Set<AbortController>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  #expiryTimer: NodeJS.Timeout | null = null;
  #pruneInFlight: Promise<number> | null = null;
  #closed = false;

  constructor(host: CoordinatorHost) { this.#host = host; }
  #rd(s: string, n: number) { return this.#host.redact(s).slice(0, n); }
  #gated() { return this.#host.canMutateState?.() === false; }
  #blocked(ignoreGate = false) { return this.#closed || (!ignoreGate && this.#gated()); }
  #emitItems(c?: ItemsSnap) { if (c) this.#host.onItemsChanged(c.revision, c.items); }
  #surface(sitId: string, kind: AssistantItemKind, d: StoredAssistantDigest, title: string, summary: string) {
    this.#host.onAlertSurfaced?.({ situationId: sitId, kind, sourceApp: d.appId, sourceLabel: d.appLabel, title, summary, urgency: d.urgency });
  }
  async #commitItems<T>(fn: (doc: AssistantDurableState, now: number, tx: Tx) => T | null | Promise<T | null>, ctx: Context = BACKGROUND_CONTEXT): Promise<T | null> {
    const res = await this.#host.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc), now = Date.now(), val = await fn(doc, now, tx);
      return val === null ? null : { val, changed: snapItems(doc, now) };
    }, ctx);
    if (!res) return null;
    this.#emitItems(res.changed);
    return res.val;
  }

  async start(ctx: Context = BACKGROUND_CONTEXT) {
    if (this.#closed) return;
    await this.reconcileDispatchedActions(ctx);
    await this.pruneExpiredItems(ctx, { ignoreGate: true });
    if (!this.#closed && !this.#expiryTimer) {
      this.#expiryTimer = setInterval(() => { void this.pruneExpiredItems(BACKGROUND_CONTEXT).catch(() => {}); }, SWEEP_MS);
      this.#expiryTimer.unref();
    }
  }
  enqueueEscalation(input: EscalationPayload) {
    if (this.#closed) return;
    const key = input.digest.situationKey;
    if (this.#inFlight.has(key)) { this.#pending.set(key, mergeEsc(this.#pending.get(key), input)); return; }
    const urgent = input.digest.urgency === "high" || Boolean(input.matchedRuleIds?.length);
    if (this.#gated() || (!urgent && this.#host.isForegroundBusy())) return this.#defer(key, input);
    this.#start(key, input);
  }
  async waitIdle() { while (this.#inFlight.size || this.#pending.size || this.#pruneInFlight) await new Promise((r) => setTimeout(r, 25)); }
  async close() {
    this.#closed = true;
    if (this.#expiryTimer) { clearInterval(this.#expiryTimer); this.#expiryTimer = null; }
    this.#pending.clear();
    for (const t of this.#timers.values()) clearTimeout(t);
    for (const c of this.#ctrls) c.abort();
    this.#timers.clear(); this.#ctrls.clear();
    const active: Array<Promise<unknown>> = [...this.#promises, ...(this.#pruneInFlight ? [this.#pruneInFlight] : [])];
    if (active.length) {
      let t: NodeJS.Timeout | undefined;
      await Promise.race([Promise.allSettled(active), new Promise<void>((r) => { t = setTimeout(r, DRAIN_MS); t.unref(); })]);
      if (t) clearTimeout(t);
    }
  }

  #defer(key: string, input: EscalationPayload) { this.#pending.set(key, mergeEsc(this.#pending.get(key), input)); this.#schedDefer(key); }
  #schedDefer(key: string) {
    if (this.#closed || this.#timers.has(key)) return;
    const t = setTimeout(() => {
      this.#timers.delete(key);
      const q = this.#pending.get(key);
      if (!q || this.#closed || this.#inFlight.has(key)) return;
      if (this.#gated()) return this.#schedDefer(key);
      this.#pending.delete(key); this.#start(key, q);
    }, DEFER_MS);
    t.unref(); this.#timers.set(key, t);
  }
  #start(key: string, input: EscalationPayload) {
    if (this.#closed || this.#inFlight.has(key)) return;
    this.#inFlight.add(key);
    const run = this.#evaluate(key, input).catch(() => {}).finally(() => {
      this.#inFlight.delete(key); this.#promises.delete(run);
      const next = this.#pending.get(key);
      if (!next || this.#closed) return;
      if (this.#gated()) this.#schedDefer(key);
      else { this.#pending.delete(key); this.#start(key, next); }
    });
    this.#promises.add(run);
  }

  async #evaluate(sitKey: string, input: EscalationPayload) {
    if (this.#closed) return;
    if (this.#gated()) return this.#defer(sitKey, input);
    const h = this.#host, d = input.digest, now = Date.now(), cleanKey = this.#rd(sitKey, 160), sitId = situationIdFromKey(cleanKey);
    const snap = await h.harness.snapshot(AssistantDoc, BACKGROUND_CONTEXT);
    if (!isAssistantAppActive(snap, d.appId)) return;

    const priorSit = snap!.situations?.[sitId] ?? findSituationByKey(snap!, cleanKey);
    const priorUpd = priorSit?.updatedAt ?? 0, priorStatus = priorSit?.status;
    const activeItems = selectActiveAssistantItems(snap!.items, now), priorById = new Map(activeItems.map((i) => [i.id, i]));
    const activeRules = (snap!.watchRules ?? []).filter((r) => isWatchRuleActiveAt(r, now));
    const ruleById = new Map(activeRules.map((r) => [r.id, r]));
    const preIds = (input.matchedRuleIds ?? []).filter((id) => ruleById.has(id));
    const hasDet = (input.deterministicRuleIds ?? []).some((id) => ruleById.has(id));
    const { items: recentDigests, truncated } = await h.ledger.recentDigests({ sinceMs: now - DIGEST_WIN_MS, limit: 60 });

    let dec: CoordinatorDecision;
    if (await h.shouldSkipCloudModel?.()) {
      if (d.appId !== "home-assistant" && d.category !== "security" && !preIds.length) return;
      dec = { action: "wake_chat", kind: "alert", title: d.appLabel, summary: d.digest };
    } else try {
      const rp = formatWatchRulesForPrompt(activeRules);
      const userContent = buildCoordinatorPromptPayload(compact({
        digest: d, events: input.events, recentDigests, truncated, activeItems,
        watchRulesPrompt: rp || undefined, matchedRuleIds: preIds.length ? preIds : undefined,
      }));
      const raw = await withTimeout(this.#ctrls, 25_000, (signal) => h.ambientModel.completeZeroToolJson({
        systemPrompt: COORDINATOR_SYSTEM_PROMPT, userContent, maxTokens: 900, signal, preferMainModel: true,
      }));
      dec = parseCoordinatorDecision(raw, new Set(ruleById.keys()));
    } catch { dec = fallbackCoordinatorDecision(d, { hasMatchedRule: preIds.length > 0 }); }

    if (this.#closed) return;
    const matchedRules = [...new Set([...preIds, ...(dec.matchedRuleIds ?? [])])]
      .map((id) => ruleById.get(id)).filter((r): r is AssistantWatchRule => Boolean(r));
    if (hasDet && dec.action !== "resolve_item") dec = { ...dec, action: "wake_chat", kind: "alert" };
    if (dec.action === "ignore") return;
    if (this.#gated()) return this.#defer(sitKey, input);

    const sample = input.events.at(-1), snapRef = [...input.events].reverse().find((e) => e.snapshotRef)?.snapshotRef;
    const envName = sample ? h.envDisplayName(sample.envId) : undefined;
    const title = this.#rd(dec.title || d.appLabel, 80), summary = this.#rd(dec.summary || d.digest, 300);
    const isCritical = isCriticalSafetyAlert({ sourceApp: d.appId, title, summary });

    if (dec.action === "resolve_item") {
      const targetId = dec.itemId ?? `asst-${sitId}`;
      await this.#commitItems((doc, ts) => resolveAssistantItemInDoc(
        doc, (i) => (i.id === targetId || i.situationId === sitId) && isSameAssistantAppFamily(i.sourceApp, d.appId), ts,
      ));
      return;
    }

    const quietSuppressed = isWithinQuietHours(snap!.quietHours, now) && !isCritical &&
      !(matchedRules.length > 0 && snap!.quietHours?.allowWatchRules === true);
    if (dec.action === "wake_chat" && !quietSuppressed && h.executeProactiveWake) {
      const out = await h.executeProactiveWake(compact({
        situationId: sitId, situationKey: cleanKey, digest: d, events: input.events,
        title, summary, envName, snapshotRef: snapRef, matchedRules, isCritical, priorStatus, priorUpdatedAt: priorUpd,
      }));
      if (out.status === "deferred_by_gate") return this.#defer(sitKey, input);
      if (out.status === "woken" || out.status === "fallback_notified" || (out.status === "deferred_by_voice" && isCritical)) {
        this.#surface(sitId, "alert", d, title, summary);
      }
      return;
    }

    const kind: AssistantItemKind = dec.action === "wake_chat" ? "alert" : (dec.kind ?? (d.urgency === "high" ? "alert" : "fyi"));
    const prior = dec.itemId ? priorById.get(dec.itemId) : undefined;
    const allowMerge = Boolean(prior && !isAssistantDecisionItem(prior) && d.appId !== "home-assistant" &&
      prior.sourceApp !== "home-assistant" && isSameAssistantAppFamily(prior.sourceApp, d.appId));

    const committed = await this.#commitItems((doc, ts) => {
      ensureAssistantState(doc);
      if (!isAssistantAppActive(doc, d.appId)) return null;
      let tSitId = sitId, tKey = cleanKey, tKind = kind;
      if (allowMerge && prior) {
        const live = doc.items.find((i) => i.id === prior.id);
        if (!live) { if (doc.situations[prior.situationId]?.status === "dismissed") return null; }
        else {
          if (isAssistantDecisionItem(live) || !isSameAssistantAppFamily(live.sourceApp, d.appId)) return null;
          tSitId = live.situationId; tKey = this.#rd(doc.situations[tSitId]?.key ?? cleanKey, 160);
          tKind = live.kind === "alert" ? "alert" : kind;
        }
      }
      if (tSitId === sitId) {
        const cur = doc.situations[sitId];
        if ((cur?.status === "dismissed" && (priorStatus !== "dismissed" || cur.updatedAt > priorUpd)) ||
            doc.items.some((i) => i.situationId === sitId && isAssistantDecisionItem(i))) return null;
      }
      upsertAssistantCardInDoc(doc, compact({
        situationId: tSitId, situationKey: tKey, kind: tKind, sourceApp: d.appId,
        sourceLabel: d.appLabel, envName, title, summary, snapshotRef: snapRef, now: ts,
      }));
      return { sitId: tSitId, kind: tKind, topicId: doc.situations[tSitId]?.linkedTopicId };
    });

    if (committed && !quietSuppressed) {
      if (committed.kind === "alert") {
        h.onCardAlertNotification?.(compact({ situationId: committed.sitId, topicId: committed.topicId, title, summary, isCritical }));
      }
      this.#surface(committed.sitId, committed.kind, d, title, summary);
    }
  }

  async proposeDecisionCard(
    i: {
      situationKey: string; sourceApp: string; sourceLabel: string; envName?: string;
      title: string; summary: string; pendingAction: AssistantPendingAction; suppressAlertNotification?: boolean;
    },
    ctx: Context = BACKGROUND_CONTEXT,
  ): Promise<AssistantItemView> {
    const key = this.#rd(i.situationKey, 160), sitId = situationIdFromKey(key);
    const card = (await this.#commitItems((doc, ts) => plainJson(upsertAssistantCardInDoc(doc, compact({
      situationId: sitId, situationKey: key, kind: "decision" as const, sourceApp: i.sourceApp,
      sourceLabel: i.sourceLabel, envName: i.envName, title: this.#rd(i.title, 80),
      summary: this.#rd(i.summary, 300), primaryActionLabel: i.pendingAction.label.slice(0, 40),
      pendingAction: { ...i.pendingAction, previewText: this.#rd(i.pendingAction.previewText, 400) }, now: ts,
    }))), ctx))!;
    if (!i.suppressAlertNotification) {
      this.#host.onCardAlertNotification?.({ situationId: sitId, title: card.title, summary: card.summary, isCritical: false });
    }
    return card;
  }

  async resolveSituationByKey(sitKey: string, ctx: Context = BACKGROUND_CONTEXT): Promise<boolean> {
    if (this.#closed) return false;
    const sitId = situationIdFromKey(this.#rd(sitKey, 160));
    return Boolean(await this.#commitItems((doc, ts) => resolveAssistantItemInDoc(doc, (i) => i.situationId === sitId, ts), ctx));
  }
  async reconcileDispatchedActions(ctx: Context = BACKGROUND_CONTEXT): Promise<number> {
    return (await this.#commitItems((doc, now) => reconcileDispatchedActionsInDoc(doc, now) || null, ctx)) ?? 0;
  }

  async resolvePassiveCardsForOutgoingReply(events: readonly StoredAssistantEvent[], ctx: Context = BACKGROUND_CONTEXT): Promise<number> {
    if (this.#blocked()) return 0;
    const out = events.filter((e) => e.direction === "outgoing" && e.driverId === "lark-cli" && !e.messageMeta?.deleted);
    if (!out.length) return 0;
    const matchDoc = (i: AssistantItemView, sits?: AssistantDurableState["situations"]) =>
      out.some((e) => matchesOutgoing(i, sits?.[i.situationId]?.key, sits?.[i.situationId]?.title, e));
    const snap = await this.#host.harness.snapshot(AssistantDoc, ctx);
    const ids = new Set((snap?.items ?? []).filter((i) => matchDoc(i, snap?.situations)).map((i) => i.id));
    if (!ids.size || this.#blocked()) return 0;
    return (await this.#commitItems((doc, ts) => {
      let n = 0;
      for (const id of ids) {
        const live = doc.items.find((i) => i.id === id);
        if (live && matchDoc(live, doc.situations) && resolveAssistantItemInDoc(doc, (i) => i.id === id, ts)) n++;
      }
      return n || null;
    }, ctx)) ?? 0;
  }

  async pruneExpiredItems(ctx: Context = BACKGROUND_CONTEXT, opts: { ignoreGate?: boolean } = {}): Promise<number> {
    if (this.#blocked(opts.ignoreGate)) return 0;
    if (this.#pruneInFlight) return this.#pruneInFlight;
    const run = (async () => {
      const snap = await this.#host.harness.snapshot(AssistantDoc, ctx);
      if (!(snap?.items ?? []).some((i) => isAssistantItemExpired(i, Date.now())) || this.#blocked(opts.ignoreGate)) return 0;
      return (await this.#commitItems((doc, ts) => pruneExpiredAssistantItemsInDoc(doc, ts) || null, ctx)) ?? 0;
    })().finally(() => { if (this.#pruneInFlight === run) this.#pruneInFlight = null; });
    this.#pruneInFlight = run;
    return run;
  }

  async dismissItems(targets: readonly AssistantDismissTarget[], ctx: Context = BACKGROUND_CONTEXT) {
    const { changed, ...res } = await this.#host.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc), ts = Date.now(), r = dismissAssistantItemsInDoc(doc, targets, ts);
      return { dismissedIds: r.dismissedIds, skippedIds: r.skippedIds, changed: r.changed, assistantRevision: doc.assistantRevision, items: selectActiveAssistantItems(doc.items, ts) };
    }, ctx);
    if (changed) this.#host.onItemsChanged(res.assistantRevision, res.items);
    return res;
  }

  async performItemAction(input: {
    itemId: string; expectedRevision: number; action: AssistantItemAction; intent?: DeliveryIntent; context?: Context;
  }): Promise<{ ack: ItemAck; deduplicated?: boolean }> {
    const ctx = input.context ?? BACKGROUND_CONTEXT, h = this.#host;
    if (input.intent) {
      const prior = await h.harness.snapshot(DeliveryReceiptDoc, input.intent.key, ctx);
      if (prior?.phase === "complete") { assertDeliveryIntent(prior, input.intent); return { ack: prior.ack as ItemAck, deduplicated: true }; }
      if (prior?.phase === "admitted" && input.action === "confirm_action") { assertDeliveryIntent(prior, input.intent); throw inFlightErr(); }
    }

    if (input.action === "confirm_action") {
      if (!h.executePendingAction) throw new KuloHttpError(501, "assistant_action_unavailable", "未注册待确认动作执行器。");
      const ack: ItemAck = { itemId: input.itemId, delivery: "accepted" };
      const claimed = await h.harness.commit(async (tx) => {
        const dup = await checkReceipt(tx, input.intent, true);
        if (dup) return { dup: true as const, ack: dup };
        const doc = await tx.doc(AssistantDoc), now = Date.now();
        const pa = claimPendingActionInDoc(doc, input.itemId, input.expectedRevision, now);
        await writeDeliveryReceipt(tx, input.intent, ack, "admitted");
        return { dup: false as const, pa, changed: snapItems(doc, now) };
      }, ctx);
      if (claimed.dup) return { ack: claimed.ack, deduplicated: true };
      this.#emitItems(claimed.changed);

      let res: { ok: boolean; preDispatch?: boolean; error?: string };
      try { res = await h.executePendingAction(claimed.pa); }
      catch (err) { res = { ok: false, preDispatch: false, error: err instanceof Error ? err.message : "执行异常" }; }

      const pre = res.preDispatch === true, err = !res.ok ? this.#rd(res.error || "执行失败，请核对目标应用。", 300) : "";
      await this.#commitItems(async (doc, now, tx) => {
        if (res.ok) {
          finalizePendingActionInDoc(doc, input.itemId, now);
          await writeDeliveryReceipt(tx, input.intent, ack, "complete");
        } else {
          updatePendingActionFailureInDoc(doc, input.itemId, pre ? "none" : "unknown", err, now);
          await writeDeliveryReceipt(tx, input.intent, pre ? {} : ack, pre ? "empty" : "complete", pre ? undefined : { outcome: "unknown" });
        }
        return true;
      }, ctx);
      if (!res.ok) throw new KuloHttpError(502, pre ? "assistant_action_failed" : "assistant_action_unknown", pre ? err : `操作已发出但未确认结果：${err}。请核对后收起。`);
      return { ack };
    }

    let preConv: { id: ConversationId } | undefined, promotedSnap: ChatAttachment | undefined;
    if (input.action === "promote_to_topic") {
      const [snap, st] = await Promise.all([h.harness.snapshot(AssistantDoc, ctx), h.harness.snapshot(KuloStateDoc, ctx)]);
      const item = snap?.items?.find((c) => c.id === input.itemId), sit = item ? snap?.situations?.[item.situationId] : undefined;
      const linked = item?.linkedTopicId ?? sit?.linkedTopicId;
      if (item && (!linked || !st?.topics?.[linked] || st.topics[linked]!.deletedAt)) {
        preConv = await h.createDetachedOrchestratorConversation(ctx);
        if (sit?.snapshotRef) promotedSnap = await h.materializeSnapshot?.(sit.snapshotRef, preConv.id as number).catch(() => undefined);
      }
    }

    const out = await h.harness.commit(async (tx) => {
      const dup = await checkReceipt(tx, input.intent, false);
      if (dup) return { ack: dup, deduplicated: true };
      const doc = await tx.doc(AssistantDoc), state = await tx.doc(KuloStateDoc), now = Date.now();
      ensureAssistantState(doc); ensureDefaultRootTopic(state, h.agentName());

      if (input.action === "acknowledge" || input.action === "mute_app") {
        const res = dismissAssistantItemInDoc(doc, input.itemId, input.expectedRevision, { muteApp: input.action === "mute_app", now });
        if ("conflict" in res) throw new KuloHttpError(409, "assistant_item_conflict", "提醒卡片已更新，请刷新重试。");
        const ack: ItemAck = { itemId: input.itemId, delivery: "accepted" };
        await writeDeliveryReceipt(tx, input.intent, ack, "complete");
        return { ack, itemsChanged: snapItems(doc, now), mutedApps: "mutedApp" in res && res.mutedApp ? [...doc.mutedApps] : undefined };
      }

      const idx = doc.items.findIndex((i) => i.id === input.itemId);
      if (idx < 0) throw new KuloHttpError(404, "assistant_item_not_found", "提醒事项已不存在。");
      const item = doc.items[idx]!;
      if (item.revision !== input.expectedRevision) throw new KuloHttpError(409, "assistant_item_conflict", "提醒卡片已更新，请刷新重试。");

      const sit = doc.situations[item.situationId];
      let topicId = item.linkedTopicId ?? sit?.linkedTopicId, topicsChanged: TopicSummary[] | undefined;
      if (!topicId || !state.topics?.[topicId] || state.topics[topicId]!.deletedAt) {
        if (!preConv) throw new KuloHttpError(409, "topic_init_required", "未能初始化议题会话。");
        const convId = preConv.id as number;
        topicId = `topic-${convId}`;
        const rec: TopicSummary = { id: topicId, conversationId: convId, title: item.title, origin: "proactive", situationId: item.situationId, proactiveSeq: 1, createdAt: now, updatedAt: now };
        state.topics![topicId] = rec; state.conversationToTopic![String(convId)] = topicId;
        const intro = `**${item.title}**（来源：${item.sourceLabel}${item.envName ? ` · ${item.envName}` : ""}）\n\n${item.summary}`;
        const parts: MessagePart[] = [{ partId: `promote:${item.id}:${now}`, type: "markdown", text: intro }];
        if (promotedSnap) {
          const grants = await tx.doc(ChatAttachmentGrantsDoc), scope = `conversation:${convId}`, scopes = grants.byAsset[promotedSnap.id] ?? [];
          if (!scopes.includes(scope)) grants.byAsset[promotedSnap.id] = [...scopes, scope];
          parts.push({ partId: `promote-img:${item.id}:${now}`, type: "image", assetId: promotedSnap.id, asset: plainJson(promotedSnap) });
        }
        await tx.appendEntry(ContentPublicationEntry, convId as ConversationId, { data: { parts, fallbackText: intro, createdAt: now } as unknown as ContentPublicationData & JsonObject });
        applyTopicPreview(rec, summarizeTopicPreview([{ role: "assistant", text: intro, createdAt: now }]), now);
        topicsChanged = listSortedTopics(state);
      }

      if (sit) { sit.linkedTopicId = topicId; sit.updatedAt = now; }
      doc.items.splice(idx, 1); doc.assistantRevision++;
      const ack: ItemAck = { itemId: item.id, topicId, delivery: "accepted" };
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
