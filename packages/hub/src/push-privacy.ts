import path from "node:path";
import type { EntryId, Tx } from "@earendil-works/pi-durable";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS,
  APPLE_HEALTH_DAILY_METRIC_KEYS_V2, type ChatDisplayItem, type LiveStreamState, type TicketCardView, type TopicSummary,
  isSensitiveNotificationPayload, type LiveTaskProjection, type TicketRecord,
} from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import { isNonNegInt, readPushJson, writePushJson } from "./push-vault-store.js";
import { KuloStateDoc } from "./state.js";
import { extractUserEntryPlainText, isNaturalForegroundUserTurnEntries } from "./work-handoff-parse.js";

export interface PushPrivacyPort {
  isTopicPrivate(id: string): boolean; isTicketPrivate(id: string): boolean; mentionsHealth(...values: (string | undefined)[]): boolean;
  observeRootTicket?(ticketId: string, entryId: number): void;
}

const healthKeys = [...new Set([
  ...APPLE_HEALTH_DAILY_METRIC_KEYS, ...APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  ...APPLE_HEALTH_BODY_METRICS, ...APPLE_HEALTH_BODY_METRICS_V2,
])].filter((n) => n !== "steps");
const healthPatterns = [
  /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|kulo_health_write|HK(?:Quantity|Category|Workout)|\b(?:health|bpm|hrv|spo2|kcal|vo2|workouts?|sleep|blood pressure|blood glucose|heart rate|body fat)\b|健康|步数|心率|血氧|血压|血糖|睡眠|体脂|体重|呼吸频率|千卡|卡路里|大卡|(?:\d[\d,.]*\s*(?:步|次[／/]分|公斤|千克|斤))/i,
  /\bstep[ _-]?count|\d[\d,.\s]*k?\s*(?:daily |walking )?steps\b|\bsteps\s*[:=]?\s*\d|["']metric["']\s*:\s*["']steps["']/i,
  /\b(?:body weight|(?:my|your) weight|weigh(?:ed|ing)? in|pulse|body mass|oxygen saturation|blood oxygen|respiratory rate|breathing rate|breaths per minute|beats per minute|resting heart|heart[ -]?rate variability|slept|calories|active energy|basal energy|exercise minutes|stand(?:ing)? minutes|flights climbed|walk(?:ed|ing) distance)\b|SpO₂|VO₂|运动时长|锻炼分钟|站立分钟|静息脉搏|脉搏|呼吸率|耗氧量|步行距离|爬楼|基础代谢|活动能量/i,
  /\d[\d,.]*\s*(?:bpm|kcal|kg|kilograms?|lbs?|pounds?|mmHg|beats?\s*\/\s*min|breaths?\s*\/\s*min|ml\s*\/\s*kg\s*\/\s*min)\b/i,
  new RegExp(healthKeys.map((n) => (n === "bmi" ? "\\bbmi\\b" : n)).join("|"), "i"),
];

export const mentionsHealth = (...vals: (string | undefined)[]) => vals.some((v) => Boolean(v) && healthPatterns.some((re) => re.test(v!)));

export function hasHealthSource(val: unknown): boolean {
  if (!val || typeof val !== "object") return false;
  const tag = (v: unknown) => !!v && typeof v === "object" && "dataSource" in v && v.dataSource === "apple-health";
  const r = val as Record<string, unknown>;
  return tag(val) || [r.details, r.args, r.arguments, r.output, r.payload].some(tag);
}

type ToolView = Partial<NonNullable<ChatDisplayItem["toolCalls"]>[number] & LiveStreamState["activeTools"][number]>;
export function isPrivateTopicView(
  msgs: readonly ChatDisplayItem[], live?: Pick<LiveStreamState, "activeTools">, isRoot = false, check = mentionsHealth,
): boolean {
  const privTool = (c: ToolView) => c.name === "kulo_batch_read" || hasHealthSource(c) || hasHealthSource(c.result) || check(c.name, c.id, c.callId, c.argsSummary, c.actionSummary, c.result?.text, c.outputTail);
  const lastUser = msgs.findLastIndex((m) => m.role === "user"), scope = isRoot ? msgs.slice(Math.max(0, lastUser)) : msgs;
  return Boolean(live?.activeTools.some(privTool)) || scope.some((m) => m.meta?.privateContext || m.meta?.privateHealth || hasHealthSource(m.meta) || hasHealthSource(m) || Boolean(m.toolCalls?.some(privTool))) ||
    (isRoot ? scope.some((m) => check(m.text)) : check(msgs[lastUser]?.text));
}

type StoredIds = { privateTopicIds: string[]; privateTicketIds: string[] };
const DEF_LIMIT = 2_000;
const rootTurnKey = (id: number) => "root:entry:" + id;
const validIds = (v: unknown): v is string[] => Array.isArray(v) && v.every((id) => typeof id === "string" && id.length > 0) && new Set(v).size === v.length;
const sameIds = (a: readonly string[], b: Set<string>) => a.length === b.size && a.every((id) => b.has(id));
const touch = (s: Set<string>, id: string) => (s.delete(id) ? (s.add(id), true) : false);

function readIds(file: string): StoredIds | undefined {
  const err = () => new Error("Invalid push privacy state");
  const raw = readPushJson(file, err);
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || raw.version !== 1 || !isNonNegInt(raw.updatedAt) || !validIds(raw.privateTopicIds) || !validIds(raw.privateTicketIds)) throw err();
  return { privateTopicIds: raw.privateTopicIds, privateTicketIds: raw.privateTicketIds };
}

function writeIds(file: string, ids: StoredIds, updatedAt: number) {
  try { if (!isNonNegInt(updatedAt)) throw new Error(); writePushJson(file, { version: 1, ...ids, updatedAt }); }
  catch { throw new Error("Could not persist push privacy state"); }
}

export class PushPrivacyTracker implements PushPrivacyPort {
  readonly #file: string;
  readonly #limit: number;
  readonly #now: () => number;
  readonly #onPersist?: () => void;
  #topics = new Set<string>(); #tickets = new Set<string>();
  readonly #origins = new Map<string, string>();
  #saved: StoredIds = { privateTopicIds: [], privateTicketIds: [] };
  #dirty = false; #unreadable = false;
  #rootEntry?: number;
  #unboundRoot = false;
  readonly mentionsHealth = mentionsHealth;

  constructor(opts: { stateDir: string; maxEntries?: number; now?: () => number; onPersist?: () => void }) {
    const lim = opts.maxEntries ?? DEF_LIMIT;
    if (!Number.isSafeInteger(lim) || lim < 1) throw new Error("Invalid push privacy entry limit");
    this.#limit = Math.min(lim, DEF_LIMIT); this.#file = path.join(opts.stateDir, "push-privacy-state.json");
    this.#now = opts.now ?? Date.now; this.#onPersist = opts.onPersist;
    this.reloadFromDisk();
  }

  isTopicPrivate(id: string) {
    return this.#unreadable || touch(this.#topics, id) ||
      (id === "root" && (this.#unboundRoot || (!!this.#rootEntry && touch(this.#topics, rootTurnKey(this.#rootEntry)))));
  }
  observeRootTicket(ticketId: string, entryId: number) {
    this.#origins.set(ticketId, rootTurnKey(entryId));
  }
  isTicketPrivate(id: string) {
    const origin = this.#origins.get(id) ?? "root";
    return this.#unreadable || touch(this.#tickets, id) || touch(this.#topics, origin) ||
      (origin.startsWith("root:entry:") && (this.#unboundRoot || touch(this.#topics, "root")));
  }

  #mark(s: Set<string>, id: string) {
    if (!id || touch(s, id)) return false;
    s.add(id); if (s.size > this.#limit) s.delete(s.values().next().value!);
    this.#dirty = true; return true;
  }
  #inherit(topics: Set<string>) {
    if (topics.size) for (const [id, o] of this.#origins) {
      if (topics.has(o) || (o.startsWith("root:entry:") && topics.has("root"))) this.#mark(this.#tickets, id);
    }
  }

  #save(): boolean {
    if (this.#unreadable || !this.#dirty) return false;
    if (sameIds(this.#saved.privateTopicIds, this.#topics) && sameIds(this.#saved.privateTicketIds, this.#tickets)) { this.#dirty = false; return false; }
    const ids = { privateTopicIds: [...this.#topics], privateTicketIds: [...this.#tickets] };
    writeIds(this.#file, ids, this.#now());
    this.#saved = ids; this.#dirty = false; this.#onPersist?.(); return true;
  }

  markTopicPrivate(id: string) { if (this.#mark(this.#topics, id)) this.#inherit(new Set([id])); return this.#save(); }
  markTicketPrivate(id: string) { this.#mark(this.#tickets, id); return this.#save(); }

  // Root is a sequence of independent requests. Keep its taint bound to the actual
  // input entry, including after the user starts a different foreground turn.
  markTurnPrivate(topicId: string, inputs: readonly number[] = []) {
    if (topicId !== "root") return this.markTopicPrivate(topicId);
    const ids = inputs.filter(id => Number.isSafeInteger(id) && id > 0);
    if (!ids.length && this.#rootEntry) ids.push(this.#rootEntry);
    if (!ids.length) this.#unboundRoot = true;
    const added = new Set<string>();
    for (const id of ids) {
      if (id > (this.#rootEntry ?? 0)) this.#rootEntry = id;
      if (this.#mark(this.#topics, rootTurnKey(id))) added.add(rootTurnKey(id));
    }
    this.#inherit(added);
    return this.#save();
  }

  observeRootTurn(msgs: readonly ChatDisplayItem[], live: Pick<LiveStreamState, "activeTools">) {
    const id = msgs.findLast(m => m.role === "user" && m.id > 0 && !m.delivery)?.id;
    const pending = this.#unboundRoot;
    if (id && id > (this.#rootEntry ?? 0)) {
      this.#rootEntry = id;
      this.#unboundRoot = false;
    }
    if (id && (pending || isPrivateTopicView(msgs, live, true))) this.markTurnPrivate("root", [id]);
  }

  observeTopicView(id: string, msgs: readonly ChatDisplayItem[], live?: Pick<LiveStreamState, "activeTools">) {
    if (!touch(this.#topics, id) && ((this.#unreadable && this.#saved.privateTopicIds.includes(id)) || isPrivateTopicView(msgs, live))) return this.markTopicPrivate(id);
    return this.#save();
  }

  observeTopics(topics: readonly TopicSummary[]) {
    const added = new Set<string>();
    for (const t of topics) {
      if (touch(this.#topics, t.id)) continue;
      if (((this.#unreadable && this.#saved.privateTopicIds.includes(t.id)) || mentionsHealth(t.title, t.lastMessagePreview)) && this.#mark(this.#topics, t.id)) added.add(t.id);
    }
    this.#inherit(added); return this.#save();
  }

  observeTicket(c: TicketCardView) {
    const o = c.originTopicId ?? "root", first = !this.#origins.has(c.id);
    if (o !== "root" || !this.#origins.get(c.id)?.startsWith("root:entry:")) this.#origins.set(c.id, o);
    const priv = (first && o === "root" && !this.#unreadable && this.isTopicPrivate(o)) ||
      touch(this.#topics, o) || (this.#unreadable && (this.#saved.privateTopicIds.includes(o) || this.#saved.privateTicketIds.includes(c.id))) ||
      mentionsHealth(c.title, c.userSummary, c.latestReport?.summary, c.latestReport?.question, c.waiting?.detail, c.pendingExternalPermission?.title);
    if (priv) this.#mark(this.#tickets, c.id); else touch(this.#tickets, c.id);
    return this.#save();
  }

  #replace(ids: StoredIds) {
    this.#saved = ids; this.#topics = new Set(ids.privateTopicIds); this.#tickets = new Set(ids.privateTicketIds);
    this.#dirty = false; this.#unreadable = false;
  }

  reset() {
    this.#rootEntry = undefined; this.#unboundRoot = false;
    const changed = this.#unreadable || this.#topics.size > 0 || this.#tickets.size > 0;
    const ids: StoredIds = { privateTopicIds: [], privateTicketIds: [] };
    if (changed) writeIds(this.#file, ids, this.#now());
    this.#replace(ids); this.#origins.clear();
    if (changed) this.#onPersist?.();
  }

  reloadFromDisk() {
    const keepPending = () => {
      if (this.#unreadable) return;
      for (const id of this.#saved.privateTopicIds) this.#topics.delete(id);
      for (const id of this.#saved.privateTicketIds) this.#tickets.delete(id);
    };
    let ids: StoredIds | undefined;
    try { ids = readIds(this.#file); } catch { keepPending(); this.#unreadable = true; return; }
    if (!ids) { this.#replace({ privateTopicIds: [], privateTicketIds: [] }); this.#origins.clear(); return; }
    keepPending();
    const pendT = this.#topics, pendK = this.#tickets, prevT = new Set(this.#saved.privateTopicIds);
    this.#replace({ privateTopicIds: ids.privateTopicIds.slice(-this.#limit), privateTicketIds: ids.privateTicketIds.slice(-this.#limit) });
    const origins = new Set([...this.#topics].filter((id) => !prevT.has(id)));
    for (const id of pendT) { this.#mark(this.#topics, id); origins.add(id); }
    this.#inherit(origins);
    for (const id of pendK) this.#mark(this.#tickets, id);
    this.#save();
  }
}

// The Hub may run tools before the HTTP server starts. Scope the pending marks
// by durable harness, never by a process-global current topic.
type PendingPrivacy = { tracker?: PushPrivacyTracker; pending: Map<string, readonly number[]> };
const privacyByHarness = new WeakMap<object, PendingPrivacy>();
export function markPushTopicPrivate(harness: object, topicId: string, inputs: readonly number[] = []) {
  const state: PendingPrivacy = privacyByHarness.get(harness) ?? { pending: new Map() };
  if (state.tracker) {
    try { state.tracker.markTurnPrivate(topicId, inputs); }
    catch { console.warn("Could not persist push privacy markers."); } // In-memory mark remains active.
    return;
  }
  const key = topicId === "root" ? rootTurnKey(inputs.at(-1) ?? 0) : topicId;
  state.pending.set(key, inputs);
  if (state.pending.size > DEF_LIMIT) state.pending.delete(state.pending.keys().next().value!);
  privacyByHarness.set(harness, state);
}

export function bindPushPrivacy(harness: object, tracker: PushPrivacyTracker) {
  const state = privacyByHarness.get(harness);
  privacyByHarness.set(harness, { tracker, pending: new Map() });
  for (const [key, inputs] of state?.pending ?? []) markPushTopicPrivate(harness, key.startsWith("root:entry:") ? "root" : key, inputs);
  return () => { if (privacyByHarness.get(harness)?.tracker === tracker) privacyByHarness.delete(harness); };
}

export const LIVE_TASK_MIN_MS = 15_000;

// A card, model-provided title or pending permission alone is never evidence
// of a foreground user request. The same check runs in the approval transaction.
export async function liveTaskPrivacy(
  tx: Tx, t: Readonly<TicketRecord>, privacy: PushPrivacyPort, now = Date.now(),
): Promise<LiveTaskProjection["privacy"] | undefined> {
  const id = t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId;
  if (!t.originTopicId || !t.originConversationId || !id || !Number.isSafeInteger(id) || id <= 0 ||
      t.schedule || t.parentTicketId || t.recovery || !Number.isSafeInteger(t.runEpoch) || t.runEpoch <= 0) return;
  if (t.status === "running" && (!t.startedRunningAt || !Number.isSafeInteger(t.startedRunningAt) ||
      now - t.startedRunningAt < LIVE_TASK_MIN_MS)) return;
  const state = await tx.doc(KuloStateDoc), topic = state.topics?.[t.originTopicId];
  if (!topic || topic.origin === "proactive" || topic.draft || topic.archived || topic.archivedFromRoot ||
      topic.deletedAt !== undefined || state.conversationToTopic?.[String(t.originConversationId)] !== topic.id ||
      topic.id !== t.originTopicId || topic.conversationId !== t.originConversationId) return;
  const entry = await tx.entry(id as EntryId);
  if (!entry || entry.id !== id || entry.conversationId !== t.originConversationId || !isNaturalForegroundUserTurnEntries([entry])) return;
  const data = isRecord(entry.data) ? entry.data : undefined;
  const text = extractUserEntryPlainText(entry);
  const c = topic.collaboration;
  // The default Kulo root is also represented as a one-member direct chat
  // after an effort edit. Its privacy follows the input, not the display shape.
  const root = topic.id === "root" && (!c || (c.kind === "direct" && c.members.length === 1 && c.members[0] === "kulo"));
  // The final synchronous check immediately before challenge consumption sees
  // a privacy change even if it occurred while the transaction was awaiting I/O.
  if (root) privacy.observeRootTicket?.(t.id, id);
  const sensitive = !text || !data || data.privateContext || data.privateHealth || data.excludeFromMemory || data.privateIds ||
    data.relayRequestIds || hasHealthSource(data) ||
    (!root && (c?.kind === "direct" || t.memberExecution?.scope === "private")) || privacy.isTicketPrivate(t.id) ||
    (!(root && privacy.observeRootTicket) && privacy.isTopicPrivate(topic.id)) ||
    t.memberExecution?.prerequisites?.some(p => privacy.isTicketPrivate(p.ticketId)) ||
    t.externalExecution?.pendingPermissions?.some(p => privacy.mentionsHealth(p.title, p.command, p.verifiedReadPath) ||
      p.locations?.some(path => privacy.mentionsHealth(path)) || p.choices?.some(choice => privacy.mentionsHealth(choice.label))) ||
    privacy.mentionsHealth(text, topic.title, topic.lastMessagePreview, t.title, t.userSummary, t.scope, t.goal,
      t.latestReport?.summary, t.latestReport?.question, t.waiting?.detail, t.contextSummary) ||
    isSensitiveNotificationPayload({ appId: "kulo", title: topic.title, subtitle: t.title, body: text });
  return sensitive ? "restricted" : "public_status";
}
