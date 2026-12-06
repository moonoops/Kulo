import path from "node:path";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS,
  APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  type ChatDisplayItem, type LiveStreamState, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import { isNonNegInt, readPushJson, writePushJson } from "./push-vault-store.js";

export interface PushPrivacyPort {
  isTopicPrivate(id: string): boolean;
  isTicketPrivate(id: string): boolean;
  mentionsHealth(...values: (string | undefined)[]): boolean;
}

const healthKeys = [...new Set([
  ...APPLE_HEALTH_DAILY_METRIC_KEYS, ...APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  ...APPLE_HEALTH_BODY_METRICS, ...APPLE_HEALTH_BODY_METRICS_V2,
])].filter((n) => n !== "steps");
const healthKeyRe = new RegExp(healthKeys.map((n) => (n === "bmi" ? "\\bbmi\\b" : n)).join("|"), "i");
const healthPatterns = [
  /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|kulo_health_write|HK(?:Quantity|Category|Workout)|\b(?:health|bpm|hrv|spo2|kcal|vo2|workouts?|sleep|blood pressure|blood glucose|heart rate|body fat)\b|健康|步数|心率|血氧|血压|血糖|睡眠|体脂|体重|呼吸频率|千卡|卡路里|大卡|(?:\d[\d,.]*\s*(?:步|次[／/]分|公斤|千克|斤))/i,
  /\bstep[ _-]?count|\d[\d,.\s]*k?\s*(?:daily |walking )?steps\b|\bsteps\s*[:=]?\s*\d|["']metric["']\s*:\s*["']steps["']/i,
  /\b(?:body weight|(?:my|your) weight|weigh(?:ed|ing)? in|pulse|body mass|oxygen saturation|blood oxygen|respiratory rate|breathing rate|breaths per minute|beats per minute|resting heart|heart[ -]?rate variability|slept|calories|active energy|basal energy|exercise minutes|stand(?:ing)? minutes|flights climbed|walk(?:ed|ing) distance)\b|SpO₂|VO₂|运动时长|锻炼分钟|站立分钟|静息脉搏|脉搏|呼吸率|耗氧量|步行距离|爬楼|基础代谢|活动能量/i,
  /\d[\d,.]*\s*(?:bpm|kcal|kg|kilograms?|lbs?|pounds?|mmHg|beats?\s*\/\s*min|breaths?\s*\/\s*min|ml\s*\/\s*kg\s*\/\s*min)\b/i,
  healthKeyRe,
];

export const mentionsHealth = (...values: (string | undefined)[]): boolean =>
  values.some((v) => Boolean(v) && healthPatterns.some((re) => re.test(v!)));

export function hasHealthSource(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const tag = (v: unknown) => !!v && typeof v === "object" && "dataSource" in v && v.dataSource === "apple-health";
  const r = value as Record<string, unknown>;
  return tag(value) || [r.details, r.args, r.arguments, r.output, r.payload].some(tag);
}

type ToolView = Partial<NonNullable<ChatDisplayItem["toolCalls"]>[number] & LiveStreamState["activeTools"][number]>;

export function isPrivateTopicView(
  messages: readonly ChatDisplayItem[],
  live?: Pick<LiveStreamState, "activeTools">,
  isRoot = false,
  checkText: (...values: (string | undefined)[]) => boolean = mentionsHealth,
): boolean {
  const privTool = (c: ToolView) =>
    hasHealthSource(c) || hasHealthSource(c.result) ||
    checkText(c.name, c.id, c.callId, c.argsSummary, c.actionSummary, c.result?.text, c.outputTail);
  const lastUser = messages.findLastIndex((m) => m.role === "user");
  const scope = isRoot ? messages.slice(Math.max(0, lastUser)) : messages;
  return Boolean(live?.activeTools.some(privTool)) ||
    scope.some((m) => hasHealthSource(m.meta) || hasHealthSource(m) || Boolean(m.toolCalls?.some(privTool))) ||
    (isRoot ? scope.some((m) => checkText(m.text)) : checkText(messages[lastUser]?.text));
}

type StoredIds = { privateTopicIds: string[]; privateTicketIds: string[] };
const DEFAULT_LIMIT = 2_000;
const validIds = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((id) => typeof id === "string" && id.length > 0) && new Set(v).size === v.length;
const sameIds = (a: readonly string[], b: Set<string>) => a.length === b.size && a.every((id) => b.has(id));
const touch = (s: Set<string>, id: string) => s.delete(id) ? (s.add(id), true) : false;

function readIds(file: string): StoredIds | undefined {
  const err = () => new Error("Invalid push privacy state");
  const raw = readPushJson(file, err);
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || raw.version !== 1 || !isNonNegInt(raw.updatedAt) ||
      !validIds(raw.privateTopicIds) || !validIds(raw.privateTicketIds)) throw err();
  return { privateTopicIds: raw.privateTopicIds, privateTicketIds: raw.privateTicketIds };
}

function writeIds(file: string, ids: StoredIds, updatedAt: number): void {
  try {
    if (!isNonNegInt(updatedAt)) throw new Error();
    writePushJson(file, { version: 1, ...ids, updatedAt });
  } catch { throw new Error("Could not persist push privacy state"); }
}

export class PushPrivacyTracker implements PushPrivacyPort {
  readonly #file: string;
  readonly #limit: number;
  readonly #now: () => number;
  readonly #onPersist?: () => void;
  #topics = new Set<string>();
  #tickets = new Set<string>();
  readonly #origins = new Map<string, string>();
  #saved: StoredIds = { privateTopicIds: [], privateTicketIds: [] };
  #dirty = false;
  #unreadable = false;
  readonly mentionsHealth = mentionsHealth;

  constructor(options: { stateDir: string; maxEntries?: number; now?: () => number; onPersist?: () => void }) {
    const limit = options.maxEntries ?? DEFAULT_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid push privacy entry limit");
    this.#limit = Math.min(limit, DEFAULT_LIMIT);
    this.#file = path.join(options.stateDir, "push-privacy-state.json");
    this.#now = options.now ?? Date.now;
    this.#onPersist = options.onPersist;
    this.reloadFromDisk();
  }

  isTopicPrivate(id: string): boolean { return this.#unreadable || touch(this.#topics, id); }
  isTicketPrivate(id: string): boolean {
    return this.#unreadable || touch(this.#tickets, id) || this.isTopicPrivate(this.#origins.get(id) ?? "root");
  }

  #mark(ids: Set<string>, id: string): boolean {
    if (!id || touch(ids, id)) return false;
    ids.add(id);
    if (ids.size > this.#limit) ids.delete(ids.values().next().value!);
    this.#dirty = true;
    return true;
  }

  #inherit(newTopics: Set<string>): void {
    if (!newTopics.size) return;
    for (const [id, origin] of this.#origins) if (newTopics.has(origin)) this.#mark(this.#tickets, id);
  }

  #save(): boolean {
    if (this.#unreadable || !this.#dirty) return false;
    if (sameIds(this.#saved.privateTopicIds, this.#topics) && sameIds(this.#saved.privateTicketIds, this.#tickets)) {
      this.#dirty = false; return false;
    }
    const ids = { privateTopicIds: [...this.#topics], privateTicketIds: [...this.#tickets] };
    writeIds(this.#file, ids, this.#now());
    this.#saved = ids; this.#dirty = false;
    this.#onPersist?.();
    return true;
  }

  markTopicPrivate(id: string): boolean { if (this.#mark(this.#topics, id)) this.#inherit(new Set([id])); return this.#save(); }
  markTicketPrivate(id: string): boolean { this.#mark(this.#tickets, id); return this.#save(); }

  observeTopicView(id: string, messages: readonly ChatDisplayItem[], live?: Pick<LiveStreamState, "activeTools">): boolean {
    if (!touch(this.#topics, id) && ((this.#unreadable && this.#saved.privateTopicIds.includes(id)) || isPrivateTopicView(messages, live))) {
      return this.markTopicPrivate(id);
    }
    return this.#save();
  }

  observeTopics(topics: readonly TopicSummary[]): boolean {
    const added = new Set<string>();
    for (const t of topics) {
      if (touch(this.#topics, t.id)) continue;
      if (((this.#unreadable && this.#saved.privateTopicIds.includes(t.id)) || mentionsHealth(t.title, t.lastMessagePreview)) &&
          this.#mark(this.#topics, t.id)) added.add(t.id);
    }
    this.#inherit(added);
    return this.#save();
  }

  observeTicket(card: TicketCardView): boolean {
    const origin = card.originTopicId ?? "root";
    this.#origins.set(card.id, origin);
    const sensitive = touch(this.#topics, origin) ||
      (this.#unreadable && (this.#saved.privateTopicIds.includes(origin) || this.#saved.privateTicketIds.includes(card.id))) ||
      mentionsHealth(card.title, card.userSummary, card.latestReport?.summary, card.latestReport?.question, card.waiting?.detail);
    if (sensitive) this.#mark(this.#tickets, card.id); else touch(this.#tickets, card.id);
    return this.#save();
  }

  #replace(ids: StoredIds): void {
    this.#saved = ids; this.#topics = new Set(ids.privateTopicIds); this.#tickets = new Set(ids.privateTicketIds);
    this.#dirty = false; this.#unreadable = false;
  }

  reset(): void {
    const changed = this.#unreadable || this.#topics.size > 0 || this.#tickets.size > 0;
    const ids: StoredIds = { privateTopicIds: [], privateTicketIds: [] };
    if (changed) writeIds(this.#file, ids, this.#now());
    this.#replace(ids); this.#origins.clear();
    if (changed) this.#onPersist?.();
  }

  reloadFromDisk(): void {
    const keepPending = () => {
      if (this.#unreadable) return;
      for (const id of this.#saved.privateTopicIds) this.#topics.delete(id);
      for (const id of this.#saved.privateTicketIds) this.#tickets.delete(id);
    };
    let ids: StoredIds | undefined;
    try { ids = readIds(this.#file); }
    catch { keepPending(); this.#unreadable = true; return; }
    if (!ids) { this.#replace({ privateTopicIds: [], privateTicketIds: [] }); this.#origins.clear(); return; }
    keepPending();
    const pendingTopics = this.#topics, pendingTickets = this.#tickets, prevTopics = new Set(this.#saved.privateTopicIds);
    this.#replace({ privateTopicIds: ids.privateTopicIds.slice(-this.#limit), privateTicketIds: ids.privateTicketIds.slice(-this.#limit) });
    const origins = new Set([...this.#topics].filter((id) => !prevTopics.has(id)));
    for (const id of pendingTopics) { this.#mark(this.#topics, id); origins.add(id); }
    this.#inherit(origins);
    for (const id of pendingTickets) this.#mark(this.#tickets, id);
    this.#save();
  }
}
