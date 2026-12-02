import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_DAILY_METRIC_KEYS,
  type ChatDisplayItem, type LiveStreamState, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";

export interface PushPrivacyPort {
  isTopicPrivate(id: string): boolean;
  isTicketPrivate(id: string): boolean;
  mentionsHealth(...values: (string | undefined)[]): boolean;
}

const healthNames = [...APPLE_HEALTH_DAILY_METRIC_KEYS, ...APPLE_HEALTH_BODY_METRICS].filter(name => name !== "steps");
const healthReference = /apple[ _-]?health|health[ _-]?kit|kulo_apple_health|HK(?:Quantity|Category|Workout)|\b(?:health|bpm|hrv|spo2|kcal|vo2|workouts?|sleep|blood pressure|heart rate|body fat)\b|健康|步数|心率|血氧|血压|睡眠|体脂|体重|呼吸频率|千卡|卡路里|大卡|(?:\d[\d,.]*\s*(?:步|次[／/]分|公斤|千克|斤))/i;
const stepMeasurement = /\bstep[ _-]?count|\d[\d,.\s]*k?\s*(?:daily |walking )?steps\b|\bsteps\s*[:=]?\s*\d|["']metric["']\s*:\s*["']steps["']/i;
const vitalMeasurement = /\b(?:body weight|(?:my|your) weight|weigh(?:ed|ing)? in|pulse|body mass|oxygen saturation|blood oxygen|respiratory rate|breathing rate|breaths per minute|beats per minute|resting heart|heart[ -]?rate variability|slept|calories|active energy|basal energy|exercise minutes|stand(?:ing)? minutes|flights climbed|walk(?:ed|ing) distance)\b|SpO₂|VO₂|运动时长|锻炼分钟|站立分钟|静息脉搏|脉搏|呼吸率|耗氧量|步行距离|爬楼|基础代谢|活动能量/i;
const measurementUnit = /\d[\d,.]*\s*(?:kg|kilograms?|lbs?|pounds?|mmHg|beats?\s*\/\s*min|breaths?\s*\/\s*min|ml\s*\/\s*kg\s*\/\s*min)\b/i;

export function mentionsHealth(...values: (string | undefined)[]): boolean {
  return values.some(value => value && (healthReference.test(value) || stepMeasurement.test(value) ||
    vitalMeasurement.test(value) || measurementUnit.test(value) || healthNames.some(key => value.includes(key))));
}

function tagged(value: unknown): boolean {
  return !!value && typeof value === "object" && "dataSource" in value && value.dataSource === "apple-health";
}

function hasHealthSource(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const { details, args, arguments: parameters, output } = value as Record<string, unknown>;
  return tagged(value) || tagged(details) || tagged(args) || tagged(parameters) || tagged(output);
}

type ToolView = Partial<NonNullable<ChatDisplayItem["toolCalls"]>[number] & LiveStreamState["activeTools"][number]>;

function privateTool(call: ToolView): boolean {
  return hasHealthSource(call) || hasHealthSource(call.result) ||
    mentionsHealth(call.name, call.id, call.callId, call.argsSummary, call.actionSummary, call.result?.text, call.outputTail);
}

function privateView(messages: readonly ChatDisplayItem[], live?: Pick<LiveStreamState, "activeTools">): boolean {
  return mentionsHealth(messages.findLast(message => message.role === "user")?.text)
    || messages.some(message => hasHealthSource(message.meta) || hasHealthSource(message) || message.toolCalls?.some(privateTool))
    || !!live?.activeTools.some(privateTool);
}

type StoredIds = { privateTopicIds: string[]; privateTicketIds: string[] };
interface TrackerOptions {
  stateDir: string;
  maxEntries?: number;
  now?: () => number;
  onPersist?: () => void;
}

const defaultLimit = 2_000;
const emptyIds = (): StoredIds => ({ privateTopicIds: [], privateTicketIds: [] });
const validIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0) && new Set(value).size === value.length;
const sameIds = (saved: readonly string[], current: Set<string>): boolean =>
  saved.length === current.size && saved.every(id => current.has(id));

function readIds(filename: string): StoredIds | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error("Invalid push privacy state");
    const value = JSON.parse(fs.readFileSync(fd, "utf8")) as Partial<Record<keyof StoredIds | "version" | "updatedAt", unknown>> | null;
    if (value?.version !== 1 || typeof value.updatedAt !== "number" || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0 ||
      !validIds(value.privateTopicIds) || !validIds(value.privateTicketIds)) throw new Error("Invalid push privacy state");
    return { privateTopicIds: value.privateTopicIds, privateTicketIds: value.privateTicketIds };
  } finally { fs.closeSync(fd); }
}

function writeIds(filename: string, ids: StoredIds, updatedAt: number): void {
  try {
    if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) throw new Error("Invalid push privacy timestamp");
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const temp = `${filename}.${randomUUID()}.tmp`;
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify({ version: 1, ...ids, updatedAt }) + "\n");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temp, filename);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  } catch { throw new Error("Could not persist push privacy state"); }
}

function refresh(ids: Set<string>, id: string): boolean {
  if (!ids.delete(id)) return false;
  ids.add(id);
  return true;
}

export class PushPrivacyTracker implements PushPrivacyPort {
  readonly #file: string;
  readonly #limit: number;
  readonly #now: () => number;
  readonly #onPersist?: () => void;
  #topics = new Set<string>();
  #tickets = new Set<string>();
  readonly #origins = new Map<string, string>();
  #saved: StoredIds = emptyIds();
  #dirty = false;
  #unreadable = false;

  constructor(options: TrackerOptions) {
    const limit = options.maxEntries ?? defaultLimit;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid push privacy entry limit");
    this.#limit = Math.min(limit, defaultLimit);
    this.#file = path.join(options.stateDir, "push-privacy-state.json");
    this.#now = options.now ?? Date.now;
    this.#onPersist = options.onPersist;
    this.reloadFromDisk();
  }

  readonly mentionsHealth = mentionsHealth;

  isTopicPrivate(id: string): boolean {
    return this.#unreadable || refresh(this.#topics, id);
  }

  isTicketPrivate(id: string): boolean {
    return this.#unreadable || refresh(this.#tickets, id) || this.isTopicPrivate(this.#origins.get(id) ?? "root");
  }

  #mark(ids: Set<string>, id: string): boolean {
    if (!id || refresh(ids, id)) return false;
    ids.add(id);
    if (ids.size > this.#limit) ids.delete(ids.values().next().value!);
    this.#dirty = true;
    return true;
  }

  #inherit(newTopics: Set<string>): void {
    if (!newTopics.size) return;
    for (const [id, origin] of this.#origins) {
      if (newTopics.has(origin)) this.#mark(this.#tickets, id);
    }
  }

  #save(): boolean {
    if (this.#unreadable || !this.#dirty) return false;
    // A batch can evict and restore the same IDs. LRU order alone never dirties a replica.
    if (sameIds(this.#saved.privateTopicIds, this.#topics) && sameIds(this.#saved.privateTicketIds, this.#tickets)) {
      this.#dirty = false;
      return false;
    }
    const ids = { privateTopicIds: [...this.#topics], privateTicketIds: [...this.#tickets] };
    writeIds(this.#file, ids, this.#now());
    this.#saved = ids;
    this.#dirty = false;
    this.#onPersist?.();
    return true;
  }

  markTopicPrivate(id: string): boolean {
    if (this.#mark(this.#topics, id)) this.#inherit(new Set([id]));
    return this.#save();
  }

  markTicketPrivate(id: string): boolean {
    this.#mark(this.#tickets, id);
    return this.#save();
  }

  observeTopicView(id: string, messages: readonly ChatDisplayItem[], live?: Pick<LiveStreamState, "activeTools">): boolean {
    if (!refresh(this.#topics, id) && (this.#knownDuringOutage(this.#saved.privateTopicIds, id) || privateView(messages, live))) {
      return this.markTopicPrivate(id);
    }
    return this.#save();
  }

  observeTopics(topics: readonly TopicSummary[]): boolean {
    const newlyPrivate = new Set<string>();
    for (const topic of topics) {
      if (refresh(this.#topics, topic.id)) continue;
      const sensitive = this.#knownDuringOutage(this.#saved.privateTopicIds, topic.id) || mentionsHealth(topic.title, topic.lastMessagePreview);
      if (sensitive && this.#mark(this.#topics, topic.id)) newlyPrivate.add(topic.id);
    }
    this.#inherit(newlyPrivate);
    return this.#save();
  }

  observeTicket(card: TicketCardView): boolean {
    const origin = card.originTopicId ?? "root";
    this.#origins.set(card.id, origin);
    const privateOrigin = refresh(this.#topics, origin) || this.#knownDuringOutage(this.#saved.privateTopicIds, origin);
    const sensitive = privateOrigin || this.#knownDuringOutage(this.#saved.privateTicketIds, card.id) || mentionsHealth(
      card.title, card.userSummary, card.latestReport?.summary, card.latestReport?.question, card.waiting?.detail);
    if (sensitive) this.#mark(this.#tickets, card.id);
    else refresh(this.#tickets, card.id);
    return this.#save();
  }

  #replace(ids: StoredIds): void {
    this.#saved = ids;
    this.#topics = new Set(ids.privateTopicIds);
    this.#tickets = new Set(ids.privateTicketIds);
    this.#dirty = false;
    this.#unreadable = false;
  }

  reset(): void {
    const changed = this.#unreadable || this.#topics.size > 0 || this.#tickets.size > 0;
    const ids = emptyIds();
    if (changed) writeIds(this.#file, ids, this.#now());
    this.#replace(ids);
    this.#origins.clear();
    if (changed) this.#onPersist?.();
  }

  #keepUnpersisted(): void {
    if (this.#unreadable) return;
    // Keep only new observations when switching snapshots. During an outage these sets
    // stage incoming provenance while every outward query returns private.
    for (const id of this.#saved.privateTopicIds) this.#topics.delete(id);
    for (const id of this.#saved.privateTicketIds) this.#tickets.delete(id);
  }

  #knownDuringOutage(saved: readonly string[], id: string): boolean {
    return this.#unreadable && saved.includes(id);
  }

  reloadFromDisk(): void {
    let ids: StoredIds | undefined;
    try { ids = readIds(this.#file); }
    catch {
      this.#keepUnpersisted();
      this.#unreadable = true;
      return;
    }
    if (!ids) {
      this.#replace(emptyIds());
      this.#origins.clear();
      return;
    }
    this.#keepUnpersisted();
    const pendingTopics = this.#topics, pendingTickets = this.#tickets;
    const previousTopics = new Set(this.#saved.privateTopicIds);
    this.#replace({ privateTopicIds: ids.privateTopicIds.slice(-this.#limit), privateTicketIds: ids.privateTicketIds.slice(-this.#limit) });
    // Replaying old relationships on every reload would resurrect evicted tickets and
    // could displace a more recent ticket with no other recorded privacy signal.
    const origins = new Set([...this.#topics].filter(id => !previousTopics.has(id)));
    for (const id of pendingTopics) {
      this.#mark(this.#topics, id);
      origins.add(id);
    }
    this.#inherit(origins);
    for (const id of pendingTickets) this.#mark(this.#tickets, id);
    this.#save();
  }
}
