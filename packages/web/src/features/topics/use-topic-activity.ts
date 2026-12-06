import { useEffect, useMemo, useRef, useState } from "react";
import type * as P from "@kulo/protocol";
import { taskIsRecovering } from "../tasks/task-model";

export type TopicActivityState = { running: boolean; queued: boolean; unread: boolean };
export type SeenTopicActivity = { assistant: number | null; settled: number | null; tasks: Record<string, string>; unread?: boolean; proactiveSeq?: number };
export type SeenTopicActivities = Record<string, SeenTopicActivity>;
export type TopicNotificationCounts = { failureCount: number; attentionCount: number };
export const EMPTY_TOPIC_NOTIFICATIONS: TopicNotificationCounts = { failureCount: 0, attentionCount: 0 };

const SEEN_KEY = "kulo:topics:seen-activity";
const EMPTY_TICKETS: readonly P.TicketCardView[] = [];
const PROGRESS_STATUSES = new Set(["ready", "failed", "blocked", "waiting", "stopped"]);
const INFLIGHT_STATUSES = new Set(["queued", "running", "pausing"]);

const isTicketFailure = (tk: P.TicketCardView) => tk.status === "failed" && !taskIsRecovering(tk);
const isTicketAttention = (tk: P.TicketCardView) => Boolean(
  tk.cleanupPending || tk.status === "blocked" || (tk.status === "waiting" && (tk.waiting?.reason === "user" || tk.waiting?.reason === "quota")),
);

export function indexTopicNotifications(tickets: readonly P.TicketCardView[]): Map<string, TopicNotificationCounts> {
  const counts = new Map<string, TopicNotificationCounts>();
  for (const tk of tickets) {
    const failure = isTicketFailure(tk);
    const attention = isTicketAttention(tk);
    if (!failure && !attention) continue;
    const key = tk.originTopicId ?? "root";
    const entry = counts.get(key) ?? { failureCount: 0, attentionCount: 0 };
    if (failure) entry.failureCount++;
    if (attention) entry.attentionCount++;
    counts.set(key, entry);
  }
  return counts;
}

export const topicNotifications = (tickets: readonly P.TicketCardView[], topicId: string): TopicNotificationCounts =>
  indexTopicNotifications(tickets).get(topicId) ?? { failureCount: 0, attentionCount: 0 };

const isNonNegInt = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;

export function parseSeenTopicActivities(value: string | null): SeenTopicActivities {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, SeenTopicActivity] => {
      const item = entry[1];
      return Boolean(
        item && typeof item === "object" && !Array.isArray(item)
        && (item.assistant === null || isNonNegInt(item.assistant))
        && (item.settled === null || isNonNegInt(item.settled))
        && (item.unread === undefined || typeof item.unread === "boolean")
        && (item.proactiveSeq === undefined || isNonNegInt(item.proactiveSeq))
        && item.tasks && typeof item.tasks === "object" && !Array.isArray(item.tasks)
        && Object.values(item.tasks).every((token) => typeof token === "string"),
      );
    }));
  } catch {
    return {};
  }
}

const taskToken = (tk: P.TicketCardView) => JSON.stringify([tk.status, tk.latestReport?.at ?? null, tk.waiting?.reason ?? null, Boolean(tk.cleanupPending)]);

export function reconcileTopicActivity({ topics, tickets, topicActivities, seen, readableTopicId }: {
  topics: readonly P.TopicSummary[]; tickets: readonly P.TicketCardView[];
  topicActivities: Readonly<Record<string, P.TopicActivity>>; seen: SeenTopicActivities; readableTopicId?: string;
}): { seen: SeenTopicActivities; states: Record<string, TopicActivityState> } {
  if (!topics.length) return { seen, states: {} };
  const byTopic = new Map<string, P.TicketCardView[]>();
  for (const tk of tickets) {
    const key = tk.originTopicId ?? "root";
    const list = byTopic.get(key);
    if (list) list.push(tk);
    else byTopic.set(key, [tk]);
  }
  const nextSeen: SeenTopicActivities = {};
  const states: Record<string, TopicActivityState> = {};
  for (const topic of topics) {
    if (topic.deletedAt) continue;
    const activity = topicActivities[topic.id];
    const assoc = byTopic.get(topic.id) ?? EMPTY_TICKETS;
    const tasks = Object.fromEntries(assoc.map((tk) => [tk.id, taskToken(tk)]));
    const prev = seen[topic.id];
    const assistant = activity ? (activity.lastAssistantMessageId ?? 0) : (prev?.assistant ?? null);
    const settled = activity && !activity.busy ? assistant : (prev?.settled ?? (activity ? assistant : null));
    const proactiveSeq = topic.origin === "proactive" ? (topic.proactiveSeq ?? 1) : undefined;
    const baseline: SeenTopicActivity = { assistant, settled, tasks, unread: false, ...(proactiveSeq !== undefined ? { proactiveSeq } : {}) };
    let unread = false;
    if (prev) {
      const newAsst = activity && prev.assistant !== null && assistant !== null && assistant > prev.assistant;
      const doneReply = activity && !activity.busy && prev.settled !== null && settled !== null && settled > prev.settled;
      const taskProg = assoc.some((tk) => (prev.tasks[tk.id] !== undefined ? prev.tasks[tk.id] !== tasks[tk.id] : Boolean(tk.latestReport || PROGRESS_STATUSES.has(tk.status))));
      const proactiveBump = proactiveSeq !== undefined && proactiveSeq > (prev.proactiveSeq ?? 0);
      unread = Boolean(prev.unread || newAsst || doneReply || taskProg || proactiveBump);
      const tracked = { ...prev.tasks };
      for (const tk of assoc) if (!(tk.id in tracked) && !tk.latestReport && INFLIGHT_STATUSES.has(tk.status)) tracked[tk.id] = tasks[tk.id]!;
      const nextPro = prev.proactiveSeq !== undefined ? { proactiveSeq: prev.proactiveSeq } : proactiveSeq !== undefined ? { proactiveSeq: 0 } : {};
      nextSeen[topic.id] = readableTopicId === topic.id
        ? baseline
        : { assistant: prev.assistant === null ? assistant : prev.assistant, settled: prev.settled === null ? settled : prev.settled, tasks: tracked, unread, ...nextPro };
    } else if (proactiveSeq !== undefined && readableTopicId !== topic.id) {
      unread = true;
      nextSeen[topic.id] = { assistant, settled, tasks, unread: true, proactiveSeq: 0 };
    } else {
      nextSeen[topic.id] = baseline;
    }
    states[topic.id] = {
      running: Boolean(activity?.busy || assoc.some((tk) => tk.status === "running" || tk.status === "pausing" || taskIsRecovering(tk))),
      queued: Boolean(activity?.queuedCount || assoc.some((tk) => tk.status === "queued")),
      unread: readableTopicId === topic.id ? false : unread,
    };
  }
  return { seen: nextSeen, states };
}

const isVisible = () => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();

function seenActivitiesEqual(a: SeenTopicActivities, b: SeenTopicActivities): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => {
    const l = a[k];
    const r = b[k];
    if (!l || !r || l.assistant !== r.assistant || l.settled !== r.settled || l.unread !== r.unread || l.proactiveSeq !== r.proactiveSeq) return false;
    const tks = Object.keys(l.tasks);
    return tks.length === Object.keys(r.tasks).length && tks.every((tk) => l.tasks[tk] === r.tasks[tk]);
  });
}

export function useTopicActivity({ topics, tickets, topicActivities, activeTopicId, viewingConversation }: {
  topics: readonly P.TopicSummary[]; tickets: readonly P.TicketCardView[];
  topicActivities: Readonly<Record<string, P.TopicActivity>>; activeTopicId: string; viewingConversation: boolean;
}) {
  const [seen, setSeen] = useState(() => {
    try { return parseSeenTopicActivities(localStorage.getItem(SEEN_KEY)); } catch { return {}; }
  });
  const [visible, setVisible] = useState(isVisible);
  const prevRef = useRef<Record<string, TopicActivityState>>({});

  useEffect(() => {
    const update = () => setVisible(isVisible());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);

  const result = useMemo(
    () => reconcileTopicActivity({ topics, tickets, topicActivities, seen, readableTopicId: visible && viewingConversation ? activeTopicId : undefined }),
    [topics, tickets, topicActivities, seen, visible, viewingConversation, activeTopicId],
  );

  useEffect(() => {
    if (seenActivitiesEqual(result.seen, seen)) return;
    setSeen(result.seen);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(result.seen)); } catch { /* ignore */ }
  }, [result.seen, seen]);

  return useMemo(() => {
    const prev = prevRef.current;
    const next = result.states;
    const keys = Object.keys(next);
    let changed = keys.length !== Object.keys(prev).length;
    const stable: Record<string, TopicActivityState> = {};
    for (const id of keys) {
      const p = prev[id];
      const n = next[id]!;
      if (p && p.running === n.running && p.queued === n.queued && p.unread === n.unread) stable[id] = p;
      else {
        stable[id] = n;
        changed = true;
      }
    }
    if (!changed) return prev;
    prevRef.current = stable;
    return stable;
  }, [result.states]);
}
