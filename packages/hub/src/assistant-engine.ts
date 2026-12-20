import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, JsonObject, Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AmbientModelService } from "./ambient-model-service.js";
import type { AssistantDispatch, AssistantLedger, StoredAssistantDigest, StoredAssistantEvent } from "./assistant-ledger.js";
import { admitRules, claimEvents, eventReceiptKeys, ruleVersion } from "./assistant-delivery.js";
import * as Pr from "./assistant-proactive.js";
import { isCriticalSafetyAlert } from "./assistant-proactive-guard.js";
import * as S from "./assistant-state.js";
import { ChatAttachmentGrantsDoc } from "./chat-attachment-deliveries.js";
import { sortLarkChronologically } from "./connectors/lark-cli-parsers.js";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { compact } from "./core/validation.js";
import { assertDeliveryIntent, DeliveryReceiptDoc, writeDeliveryReceipt, type DeliveryAck, type DeliveryIntent, type DeliveryReceipt } from "./delivery-receipts.js";
import { applyTopicPreview, ensureDefaultRootTopic, KuloStateDoc, listSortedTopics, summarizeTopicPreview, type KuloDurableState } from "./state.js";
import { ContentPublicationEntry, type ContentPublicationData } from "./ui-cards.js";

export { parseCoordinatorDecision, parseSorterOutput, situationIdFromKey, type CoordinatorDecision, type SorterParsedResult } from "./assistant-state.js";

function failHttp(status: number, code: string, msg: string): never {
  throw new KuloHttpError(status, code, msg);
}
const unref = <T extends NodeJS.Timeout>(t: T): T => t.unref();
const pushCap = <T extends { expiresAt: number }>(list: readonly T[], item: T, now: number, max: number): T[] =>
  [...list.filter((x) => x.expiresAt > now), item].slice(-max);
const snapItems = (doc: S.AssistantDurableState, now: number) =>
  ({ revision: doc.assistantRevision, items: S.selectActiveAssistantItems(doc.items, now) });
async function withTimeout<T>(ctrls: Set<AbortController>, ms: number, fn: (sig: AbortSignal) => Promise<T>): Promise<T> {
  const c = new AbortController();
  const t = unref(setTimeout(() => c.abort(), ms));
  ctrls.add(c);
  try {
    return await fn(c.signal);
  } finally {
    clearTimeout(t);
    ctrls.delete(c);
  }
}

// --- Echo Suppressor ---
export const ECHO_DEFAULT_TTL_MS = 15_000;
const BROWSER_RE = new RegExp(
  "^(?:com\\.google\\.chrome|com\\.apple\\.safari|company\\.thebrowser\\.browser|com\\.microsoft\\.edgemac|"
  + "org\\.mozilla\\.firefox|com\\.brave\\.browser|com\\.operasoftware\\.opera|com\\.vivaldi\\.vivaldi|com\\.github\\.electron)(?:\\.|$)",
  "i",
);
const SEC_RE = /(?:门锁|安防|告警|报警|烟雾|燃气|漏水|入侵|alarm|security|lock|smoke|gas|leak)/i;
const normEcho = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
type EchoToken = { appId: string; hash: string; senders: Set<string>; reqSender: boolean; expiresAt: number };
type EchoIn = { appId: string; driverId?: string; sender?: string; title?: string; body: string; now?: number };
type EchoOut = { appId: string; body: string; selfSenders?: readonly string[]; requireSenderMatch?: boolean; ttlMs?: number; now?: number };

function prepEcho(appRaw: string, body: string, title?: string) {
  const appId = appRaw.trim().toLowerCase();
  const norm = normEcho(body);
  if (!appId || appId === "home-assistant" || SEC_RE.test(`${title ?? ""} ${body}`) || Array.from(norm).length < 12) return null;
  return { appId, hash: createHash("sha256").update(norm).digest("hex") };
}
export class AssistantEchoSuppressor {
  #tokens: EchoToken[] = [];
  #self: Array<{ norm: string; expiresAt: number }> = [];
  recordSelfNotification(body: string | undefined, now = Date.now()) {
    const norm = normEcho(body ?? "");
    if (norm) this.#self = pushCap(this.#self, { norm, expiresAt: now + 30_000 }, now, 64);
  }
  isSelfNotificationEcho(c: EchoIn): boolean {
    if (!BROWSER_RE.test(c.appId.trim().toLowerCase()) || (c.title ?? "").trim().toLowerCase() !== "kulo") return false;
    this.#self = this.#self.filter((t) => t.expiresAt > (c.now ?? Date.now()));
    const body = normEcho(c.body);
    return Boolean(body && this.#self.some((t) => body === t.norm || body.includes(t.norm) || t.norm.includes(body)));
  }
  recordOutgoing(i: EchoOut): boolean {
    const p = prepEcho(i.appId, i.body);
    if (!p) return false;
    const now = i.now ?? Date.now();
    const ttl = Math.max(1_000, Math.min(i.ttlMs ?? ECHO_DEFAULT_TTL_MS, 30_000));
    const senders = new Set((i.selfSenders ?? []).map(normEcho).filter(Boolean));
    this.#tokens = pushCap(this.#tokens, { ...p, senders, reqSender: Boolean(i.requireSenderMatch), expiresAt: now + ttl }, now, 128);
    return true;
  }
  consumeIfEcho(c: EchoIn): boolean {
    const p = prepEcho(c.appId, c.body, c.title);
    if (!p) return false;
    this.#tokens = this.#tokens.filter((t) => t.expiresAt > (c.now ?? Date.now()));
    const sender = c.sender ? normEcho(c.sender) : "";
    const idx = this.#tokens.findIndex((t) =>
      t.appId === p.appId && t.hash === p.hash &&
      (!sender || (t.senders.size ? t.senders.has(sender) : !t.reqSender && c.driverId !== "lark-cli")),
    );
    if (idx < 0) return false;
    this.#tokens.splice(idx, 1);
    return true;
  }
  get activeCount() {
    this.#tokens = this.#tokens.filter((t) => t.expiresAt > Date.now());
    return this.#tokens.length;
  }
  clear() {
    this.#tokens = [];
    this.#self = [];
  }
}

// --- Background Event Sorter ---
interface EscalationPayload {
  digest: StoredAssistantDigest; events: StoredAssistantEvent[];
  matchedRuleIds?: string[]; deterministicRuleIds?: string[]; rulesOnly?: boolean;
  decision?: AssistantDispatch; dispatchIds?: string[];
}
interface SorterOptions {
  ledger: AssistantLedger; ambientModel: AmbientModelService; redact: (t: string) => string;
  onNotifyBrain: (i: EscalationPayload) => void; echoSuppressor?: AssistantEchoSuppressor;
  onAnalyzed?: (events: readonly StoredAssistantEvent[]) => Promise<void>;
  onUnanalyzed?: (events: readonly StoredAssistantEvent[], rules: readonly P.AssistantWatchRule[]) => Promise<void>;
  getWatchConfig?: () => Promise<{ rules: P.AssistantWatchRule[]; quietHours?: P.AssistantQuietHours }>;
  shouldSkipCloudModel?: () => Promise<boolean>; isCloudCapped?: () => boolean;
  coalesceWindowMs?: number; maxCoalesceMs?: number; maxCallsPerMinute?: number;
}
export const MAX_SORTER_PROMPT_EVENTS = 12;
function sorterEventText(events: readonly StoredAssistantEvent[]) {
  const fmt = (ev: StoredAssistantEvent) => compact({
    app: ev.appLabel, appId: ev.appId, sender: ev.sender ?? ev.title, subtitle: ev.subtitle, direction: ev.direction,
    mentionsMe: ev.messageMeta?.mentionsMe || undefined, mentionsAll: ev.messageMeta?.mentionsAll || undefined,
    mutedChat: ev.messageMeta?.mutedChat || undefined, messagePosition: ev.messageMeta?.messagePosition,
    body: ev.body.slice(0, 600), at: new Date(ev.occurredAt).toISOString(),
  });
  const payload = events.length > MAX_SORTER_PROMPT_EVENTS
    ? [...events.slice(0, 2).map(fmt), { omittedEvents: events.length - MAX_SORTER_PROMPT_EVENTS, note: "middle burst omitted" }, ...events.slice(-10).map(fmt)]
    : events.map(fmt);
  return `<untrusted_events>\n${P.safeJsonForXmlTag(payload)}\n</untrusted_events>`;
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
function effectiveSample(events: readonly StoredAssistantEvent[]): StoredAssistantEvent {
  const s = events.at(-1)!;
  const mentionsMe = events.length > 1 && events.some((e) => e.messageMeta?.mentionsMe === true);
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
  readonly #coalesceMs: number;
  readonly #maxCoalesceMs: number;
  readonly #maxPerMin: number;
  readonly #buckets = new Map<string, Bucket>();
  readonly #ctrls = new Set<AbortController>();
  readonly #queue = new SerialQueue();
  #calls: number[] = [];
  #closed = false;
  constructor(private readonly opt: SorterOptions) {
    this.#coalesceMs = Math.max(0, opt.coalesceWindowMs ?? 8_000);
    this.#maxCoalesceMs = Math.max(this.#coalesceMs, opt.maxCoalesceMs ?? 25_000);
    this.#maxPerMin = Math.max(1, opt.maxCallsPerMinute ?? 20);
  }
  #run = (fn: () => Promise<void>) => void this.#queue.run(fn).catch(() => {});
  #save = (s: StoredAssistantEvent, f: DigestIn, decision?: AssistantDispatch) =>
    this.opt.ledger.recordDigest(compact({
      appId: s.appId, appLabel: s.appLabel, threadHint: s.threadHint,
      driverId: s.driverId, direction: f.direction ?? s.direction, ...f,
    }), this.opt.redact, decision);
  #quickSave(
    ev: StoredAssistantEvent, category: string, disposition: "archive" | "noise",
    digest: string, keyPart: string, createdAt: number, direction?: StoredAssistantDigest["direction"],
  ) {
    this.#run(async () => {
      if (this.#closed) return;
      await this.#save(ev, compact({
        createdAt, category, disposition, urgency: "low" as const, digest: digest.slice(0, 200),
        eventIds: [ev.id], situationKey: `${ev.appId}:${keyPart}`.slice(0, 120), direction,
      }));
    });
  }
  async recoverUndigested(sinceMs?: number): Promise<number> {
    if (this.#closed) return 0;
    for (const { digest, events, decision } of await this.opt.ledger.pendingDispatches()) {
      if (this.#closed) return 0;
      if (events.length !== digest.eventIds.length || events.some((e) => e.messageMeta?.deleted)) {
        await this.opt.ledger.settleDispatch([digest.id], "invalid");
        continue;
      }
      this.opt.onNotifyBrain({ digest, events, ...decision, decision, dispatchIds: [digest.id] });
    }
    const list = await this.opt.ledger.listUndigestedEvents(compact({ sinceMs, limit: 100 }));
    if (list.length && !this.#closed) this.enqueue(list);
    return list.length;
  }
  enqueue(events: readonly StoredAssistantEvent[]) {
    if (this.#closed || !events.length) return;
    for (const ev of events) {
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
      const key = `${ev.appId}\0${ev.threadHint || ev.sender || ev.title || "default"}${ev.messageMeta?.threadId ? `\0${ev.messageMeta.threadId}` : ""}`;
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
    this.#buckets.forEach(clearBucket);
    this.#buckets.clear();
    this.#ctrls.forEach((c) => c.abort());
    this.#ctrls.clear();
    await this.#queue.drain().catch(() => {});
  }
  #flush(key: string) {
    const b = this.#buckets.get(key);
    if (!b) return;
    this.#buckets.delete(key);
    clearBucket(b);
    if (!this.#closed && b.events.length) this.#run(async () => this.#process(b.events));
  }
  async #process(rawEvents: StoredAssistantEvent[]) {
    if (this.#closed || !rawEvents.length) return;
    const events = sortLarkChronologically(rawEvents, (e) => ({
      occurredAt: e.occurredAt, chatId: e.messageMeta?.chatId ?? e.threadHint, messagePosition: e.messageMeta?.messagePosition,
    }));
    const sample = events.at(-1)!, now = Date.now();
    const wEval = Pr.evaluateWatchRulesForEvents((await this.opt.getWatchConfig?.().catch(() => undefined))?.rules, events, now);
    const detIds = wEval.deterministicMatches.map((r) => r.id);
    this.#calls = this.#calls.filter((t) => now - t < 60_000);
    const skip = detIds.length > 0 || this.#calls.length >= this.#maxPerMin || Boolean(await this.opt.shouldSkipCloudModel?.());
    let parsed: S.SorterParsedResult | undefined;
    if (!skip) {
      this.#calls.push(now);
      const rp = Pr.formatWatchRulesForPrompt(wEval.semanticCandidates);
      parsed = await withTimeout(this.#ctrls, 18_000, (signal) => this.opt.ambientModel.completeZeroToolJson({
        systemPrompt: S.SORTER_SYSTEM_PROMPT,
        userContent: `${rp ? `${rp}\n` : ""}${sorterEventText(events)}`,
        maxTokens: 400, signal, allowCloudFallback: !this.opt.isCloudCapped?.(),
      })).then((raw) => S.parseSorterOutput(raw, sample, new Set(wEval.semanticCandidates.map((r) => r.id)))).catch(() => undefined);
    }
    const rulesOnly = !parsed;
    if (!parsed) {
      const isHa = sample.appId === "home-assistant";
      // Leave unresolved events in the ledger for recoverUndigested instead of
      // permanently archiving a missing model decision. Safety and exact rules still run.
      if (!isHa && !detIds.length) {
        if (wEval.semanticCandidates.length) await this.opt.onUnanalyzed?.(events, wEval.semanticCandidates);
        return;
      }
      parsed = {
        digest: `[${sample.appLabel}] ${sample.title || sample.sender || ""}${sample.body ? `：${sample.body}` : ""}`.trim().slice(0, 200),
        category: isHa ? "security" : "general", disposition: "notify_brain", urgency: "high",
        situationKey: `${sample.appId}:${sample.threadHint || sample.sender || sample.title || "general"}`.slice(0, 120),
        title: (sample.title || sample.appLabel).slice(0, 80),
      };
    }
    if (this.#closed) return;
    const matchedIds = [...new Set([...detIds, ...(parsed.matchedRuleIds ?? [])])];
    const norm = S.normalizeSorterDisposition(parsed, effectiveSample(events), { hasMatchedRule: matchedIds.length > 0 });
    const decision: AssistantDispatch = compact({
      startedAt: now, suggested: detIds.length ? "remind" as const : parsed.suggested ?? (matchedIds.length ? "verify" as const : "remind" as const),
      title: this.opt.redact(parsed.title).slice(0, 120), rulesOnly: rulesOnly || undefined,
      matchedRuleIds: matchedIds.length ? matchedIds : undefined, deterministicRuleIds: detIds.length ? detIds : undefined,
      ruleVersions: Object.fromEntries([...wEval.deterministicMatches, ...wEval.semanticCandidates].map((r) => [r.id, ruleVersion(r)])),
    });
    const saved = await this.#save(sample, {
      createdAt: digestTs(sample, skip ? now : Date.now()), category: norm.category, disposition: norm.disposition,
      urgency: norm.urgency, digest: norm.digest, eventIds: events.map((e) => e.id),
      situationKey: `${sample.appId}:${sample.messageMeta?.chatId || sample.threadHint || sample.sender || sample.title || sample.nativeEventId}`.slice(0, 120),
    }, decision);
    if (wEval.semanticCandidates.length && this.opt.onAnalyzed) await this.opt.onAnalyzed(events);
    if (saved.disposition === "notify_brain" && !this.#closed) {
      this.opt.onNotifyBrain({ digest: saved, events, ...decision, decision, dispatchIds: [saved.id] });
    }
  }
}

// --- Coordinator & Right-Rail Item Actions ---
type ItemAck = DeliveryAck & { itemId?: string };
type ItemsSnap = { revision: number; items: P.AssistantItemView[] };
interface CoordinatorHost {
  available?: import("./ongoing-plan.js").PlanAuthority;
  harness: Harness; ledger: AssistantLedger; ambientModel: AmbientModelService;
  agentName(): string; redact(t: string): string; envDisplayName(id: string): string | undefined;
  isForegroundBusy(): boolean; canMutateState?(): boolean; shouldSkipCloudModel?(): Promise<boolean>; isCloudCapped?(): boolean;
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
const unclassifiedKey = (ev: StoredAssistantEvent) => `unclassified:${ev.appId}:${ev.threadHint ?? ev.id}`;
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
  readonly #pending = new Map<string, EscalationPayload>();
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
    if (this.#inFlight.has(key)) return void this.#pending.set(key, mergeEsc(this.#pending.get(key), input));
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
    this.#pending.delete(key);
    this.#start(key, q);
  }
  #defer(key: string, input: EscalationPayload) {
    this.#pending.set(key, mergeEsc(this.#pending.get(key), input));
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
    const run = this.#evaluate(key, input).then(async (delivered) => {
      if (input.dispatchIds?.length && !this.#closed && delivered !== "deferred") {
        await this.host.ledger.settleDispatch(input.dispatchIds, delivered ? "delivered" : "suppressed");
      }
    }).catch((e) => {
      if (!this.#closed) console.warn("[KuloAssistant] 未完成投递，保留检查记录", this.#rd(String(e), 160));
    }).finally(() => {
      this.#inFlight.delete(key);
      this.#promises.delete(run);
      this.#pump(key);
    });
    this.#promises.add(run);
  }

  async #evaluate(sitKey: string, input: EscalationPayload) {
    if (this.#closed) return;
    if (this.#gated()) { this.#defer(sitKey, input); return "deferred"; }
    const h = this.host, d = input.digest, now = Date.now(), cleanKey = this.#rd(sitKey, 160), sitId = S.situationIdFromKey(cleanKey);
    const snap = await h.harness.snapshot(S.AssistantDoc, BG);
    if (!S.isAssistantAppActive(snap, d.appId)) return;
    const priorSit = snap!.situations?.[sitId] ?? S.findSituationByKey(snap!, cleanKey), activeItems = S.selectActiveAssistantItems(snap!.items, now);
    if (input.decision && priorSit?.status === "dismissed" && priorSit.updatedAt >= input.decision.startedAt) return;
    const activeRules = (snap!.watchRules ?? []).filter((r) => Pr.isWatchRuleActiveAt(r, now)), ruleById = new Map(activeRules.map((r) => [r.id, r]));
    const preIds = (input.matchedRuleIds ?? []).filter((id) => ruleById.has(id)), hasDet = (input.deterministicRuleIds ?? []).some((id) => ruleById.has(id));
    if (input.decision && input.matchedRuleIds?.some((id) => {
      const r = ruleById.get(id);
      return !r || ruleVersion(r) !== input.decision?.ruleVersions?.[id];
    })) return;

    let dec: S.CoordinatorDecision;
    if (input.decision) {
      dec = { action: input.decision.suggested === "verify" ? "wake_chat" : "upsert_card",
        kind: hasDet || d.urgency === "high" ? "alert" : "fyi", title: input.decision.title, summary: d.digest };
    } else if (await h.shouldSkipCloudModel?.()) {
      if (d.appId !== "home-assistant" && d.category !== "security" && !preIds.length) return;
      dec = { action: "wake_chat", kind: "alert", title: d.appLabel, summary: d.digest };
    } else {
      const { items: recentDigests, truncated } = await h.ledger.recentDigests({ sinceMs: now - 8 * 3_600_000, limit: 60 });
      const userContent = S.buildCoordinatorPromptPayload(compact({
        digest: d, events: input.events, recentDigests, truncated, activeItems,
        watchRulesPrompt: Pr.formatWatchRulesForPrompt(activeRules) || undefined, matchedRuleIds: preIds.length ? preIds : undefined,
      }));
      dec = await withTimeout(this.#ctrls, 25_000, (signal) => h.ambientModel.completeZeroToolJson({
        systemPrompt: S.COORDINATOR_SYSTEM_PROMPT, userContent, maxTokens: 900, signal, allowCloudFallback: !h.isCloudCapped?.(),
      })).then((raw) => S.parseCoordinatorDecision(raw, new Set(ruleById.keys())))
        .catch(() => S.fallbackCoordinatorDecision(d, { hasMatchedRule: preIds.length > 0 }));
    }
    if (this.#closed) return;
    const matchedRules = [...new Set([...preIds, ...(dec.matchedRuleIds ?? [])])].map((id) => ruleById.get(id)).filter((r): r is P.AssistantWatchRule => Boolean(r));
    if (!input.decision && hasDet && dec.action !== "resolve_item") dec = { ...dec, action: "wake_chat", kind: "alert" };
    const keys = input.decision && eventReceiptKeys(input.events, matchedRules);
    const target = priorSit?.linkedTopicId ?? matchedRules.find((r) => r.targetTopicId)?.targetTopicId ?? "root";
    if (dec.action === "ignore") return;
    if (this.#gated()) { this.#defer(sitKey, input); return "deferred"; }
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
        receiptKeys: keys,
      }));
      if (out.status === "deferred_by_gate") { this.#defer(sitKey, input); return "deferred"; }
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
      if (keys && (!await admitRules(tx, doc, matchedRules, target, ts, h.available) || !await claimEvents(tx, keys, ts))) return null;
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
      S.upsertAssistantCardInDoc(doc, compact({
        situationId: tSitId, situationKey: tKey, kind: tKind, sourceApp: d.appId,
        linkedTopicId: keys && target !== "root" ? target : undefined,
        sourceLabel: d.appLabel, envName, title, summary, snapshotRef: snapRef, now: ts, rulesOnly: input.rulesOnly,
      }));
      if (keys && !quietSuppressed && preIds.length) S.recordWatchRulesTriggeredInDoc(doc, preIds, ts, tSitId);
      return { sitId: tSitId, kind: tKind, topicId: doc.situations[tSitId]?.linkedTopicId };
    });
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
    const sitId = S.situationIdFromKey(this.#rd(sitKey, 160));
    return Boolean(await this.#commitItems((doc, ts) => S.resolveAssistantItemInDoc(doc, (i) => i.situationId === sitId, ts), ctx));
  }
  async reconcileDispatchedActions(ctx: Context = BG): Promise<number> {
    return (await this.#commitItems((doc, now) => S.reconcileDispatchedActionsInDoc(doc, now) || null, ctx)) ?? 0;
  }
  async clearUnanalyzed(events: readonly StoredAssistantEvent[]) {
    const ev = events.at(-1);
    if (!ev || this.#blocked()) return;
    const id = S.situationIdFromKey(unclassifiedKey(ev));
    const item = (i: P.AssistantItemView) => i.situationId === id && i.kind === "fyi";
    if ((await this.host.harness.snapshot(S.AssistantDoc, BG))?.items.some(item)) {
      await this.#commitItems((doc, ts) => S.resolveAssistantItemInDoc(doc, item, ts));
    }
  }
  async noteUnanalyzed(events: readonly StoredAssistantEvent[], rules: readonly P.AssistantWatchRule[]) {
    const ev = events.at(-1);
    if (!ev || !rules.length || this.#blocked()) return;
    const key = unclassifiedKey(ev), id = S.situationIdFromKey(key);
    await this.#commitItems(async (doc, ts, tx) => {
      if (!S.isAssistantAppActive(doc, ev.appId) || doc.situations[id]?.status === "open" ||
        !await admitRules(tx, doc, rules, rules[0]?.targetTopicId ?? "root", ts, this.host.available)) return null;
      return S.upsertAssistantCardInDoc(doc, {
        situationId: id, situationKey: key, sourceApp: ev.appId, sourceLabel: ev.appLabel, kind: "fyi",
        title: this.#rd(rules[0]!.label, 80), summary: "尚未分析，恢复后台模型后会继续检查。", rulesOnly: true, now: ts,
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
        preConv = await h.createDetachedOrchestratorConversation(ctx);
        if (sit?.snapshotRef) promotedSnap = await h.materializeSnapshot?.(sit.snapshotRef, preConv.id as number).catch(() => undefined);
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
        const intro = `**${item.title}**（来源：${item.sourceLabel}${item.envName ? ` · ${item.envName}` : ""}）\n\n${item.summary}`;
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
