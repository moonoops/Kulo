import { createHash } from "node:crypto";
import { MOBILE_TOPIC_READ_LIMIT, type ApnsPushCategory, type ApnsPushDestination } from "@kulo/protocol";
import { isRecord } from "./core/validation.js";
import { isNonNegInt } from "./push-vault-store.js";

// The disposable APNs cache must not contain topic identifiers, event IDs or notification text.
// A reservation's revision also identifies it if the relay rejects it after a read or foreground reset.
type BadgeEntry = { revision: number; topic?: string; at?: number };
export interface ApnsBadgeState {
  pendingBadgeCount: number;
  badgeRevision?: number;
  badgeEntries?: readonly BadgeEntry[];
  readPositions?: true;
}
type Position = { topicId: string; at: number; messageAt?: number };
type Alert = { category: ApnsPushCategory; destination: ApnsPushDestination; createdAt: number; messageAt?: number; test?: boolean };

const MAX_BADGE = 99;
// Keep enough positions for the visible count after either concurrent dispatch is vetoed.
const MAX_PER_TOPIC = MAX_BADGE + 2;
const MAX_ENTRIES = (MOBILE_TOPIC_READ_LIMIT + 1) * MAX_PER_TOPIC;
const positive = (v: unknown): v is number => isNonNegInt(v) && v > 0;
const topicKey = (id: string, topicId: string) => createHash("sha256").update(id + "\0" + topicId).digest("hex");

export function badgePosition(alert: Alert): Position | undefined {
  const { destination, category, messageAt } = alert;
  if (destination.kind !== "topic" || alert.test) return;
  if (category !== "reply_completed" && category !== "proactive_topic" && category !== "assistant_alert") return;
  if (positive(messageAt)) return { topicId: destination.topicId, at: messageAt, messageAt };
  // Legacy replies can still be suppressed by their delivery time. Never advertise it as a message cursor.
  if (category !== "assistant_alert" && positive(alert.createdAt)) return { topicId: destination.topicId, at: alert.createdAt };
}

export function parseBadgeState(v: Record<string, unknown>): ApnsBadgeState | undefined {
  const { pendingBadgeCount, badgeRevision, badgeEntries, readPositions } = v;
  if (!isNonNegInt(pendingBadgeCount) || pendingBadgeCount > MAX_BADGE ||
      (readPositions !== undefined && readPositions !== true) ||
      (badgeRevision !== undefined && !positive(badgeRevision))) return;
  const state: ApnsBadgeState = { pendingBadgeCount, badgeRevision, readPositions };
  if (badgeEntries === undefined) return state;
  if (!badgeRevision || !Array.isArray(badgeEntries) || badgeEntries.length > MAX_ENTRIES ||
      Math.min(MAX_BADGE, badgeEntries.length) !== pendingBadgeCount) return;
  const entries: BadgeEntry[] = [];
  for (const entry of badgeEntries) {
    if (!isRecord(entry) || !isNonNegInt(entry.revision) || entry.revision > badgeRevision) return;
    const { revision, topic, at } = entry;
    if (topic === undefined && at === undefined) entries.push({ revision });
    else if (typeof topic === "string" && /^[0-9a-f]{64}$/.test(topic) && positive(at)) entries.push({ revision, topic, at });
    else return;
  }
  return { ...state, badgeEntries: entries };
}

function nextRevision(state: ApnsBadgeState, now: number) {
  const revision = Math.max(now, (state.badgeRevision ?? 0) + 1);
  if (!positive(revision)) throw new RangeError("Invalid APNs badge revision.");
  return revision;
}

export function changeBadges(state: ApnsBadgeState, now: number, entries: readonly BadgeEntry[]) {
  return { badgeRevision: nextRevision(state, now), badgeEntries: entries.length ? entries : undefined, pendingBadgeCount: Math.min(MAX_BADGE, entries.length) };
}

export function reserveBadge(id: string, state: ApnsBadgeState, now: number, position?: Position) {
  // Counts written by older Hubs have no attributable topic. Only the device opening its inbox can clear them.
  let entries: BadgeEntry[] = state.badgeEntries?.slice() ?? Array.from({ length: state.pendingBadgeCount }, () => ({ revision: 0 }));
  const topic = position && topicKey(id, position.topicId);
  if (position?.messageAt && entries.some(e => e.topic === topic && e.at === position.messageAt)) return;
  entries.push({ revision: nextRevision(state, now), topic, at: position?.at });
  const same = entries.filter(e => e.topic === topic);
  if (same.length > MAX_PER_TOPIC) {
    const oldest = same.reduce((a, b) => (a.at ?? 0) <= (b.at ?? 0) ? a : b);
    entries.splice(entries.indexOf(oldest), 1);
  }
  // The cursor bound is per topic. Never evict an unrelated action just because one conversation is busy.
  if (topic && same.length === 1 && entries.length > MOBILE_TOPIC_READ_LIMIT) {
    const topics = new Set(entries.map(e => e.topic));
    topics.delete(undefined);
    if (topics.size > MOBILE_TOPIC_READ_LIMIT) {
      const oldest = topics.values().next().value;
      entries = entries.filter(e => e.topic !== oldest);
    }
  }
  return changeBadges(state, now, entries);
}

export function readBadges(id: string, state: ApnsBadgeState, now: number, reads: ReadonlyMap<string, number>) {
  if (!state.badgeEntries?.length || !reads.size) return;
  const through = new Map([...reads.keys()].map(topic => [topicKey(id, topic), topic]));
  const cleared = new Set<string>();
  const remaining = state.badgeEntries.filter(e => {
    const topic = e.topic && through.get(e.topic);
    if (!topic || !e.at || (reads.get(topic) ?? 0) < e.at) return true;
    cleared.add(topic);
    return false;
  });
  if (cleared.size) return { cleared, patch: changeBadges(state, now, remaining) };
}
