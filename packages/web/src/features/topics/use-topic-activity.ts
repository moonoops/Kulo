import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as P from "@kulo/protocol";
import { useConversationFocus } from "../chat/use-conversation-focus";
import { visibleSpeechIds } from "../chat/speech-segments";
import type { HubConnection } from "../shell/use-workbench-state";
import { conversationTaskOwner, isConversationUpdate, isTicketRunHealthStuck, taskIsRecovering, taskNeedsAttention, visibleTaskCards } from "../tasks/task-model";
import { topicMessageTime, visibleTopicRead } from "./topic-read-cursors";

export type TopicActivityState = Readonly<{ running: boolean; queued: boolean; unread: boolean }>;
export type SeenTopicActivity = {
  assistant: number | null; settled: number | null; tasks: Record<string, string>; unread?: boolean;
  proactiveSeq?: number; readAt?: number; unreadAt?: number;
};
export type SeenTopicActivities = Record<string, SeenTopicActivity>;
export type TopicNotificationCounts = { failureCount: number; attentionCount: number };
type ActivityInput = { topics: readonly P.TopicSummary[]; tickets: readonly P.TicketCardView[]; topicActivities: Readonly<Record<string, P.TopicActivity>>; topicReadAt?: Readonly<Record<string, number>> };
const SEEN_KEY = "kulo:topics:seen-activity";
const PROG = new Set(["ready", "failed", "blocked", "waiting", "stopped"]);
const INFLIGHT = new Set(["queued", "running", "pausing"]);
export const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const focusEl = (el?: (Element & { focus?: (o?: FocusOptions) => void }) | HTMLElement | null, onlyBody?: boolean) => {
  if (!onlyBody || document.activeElement === document.body) el?.focus?.({ preventScroll: true });
};
export const isRunningTask = (tk: P.TicketCardView) => tk.status === "running" || tk.status === "pausing" || taskIsRecovering(tk);
const isInt = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const tkTok = (tk: P.TicketCardView) => JSON.stringify([tk.status, tk.latestReport?.at ?? null, tk.waiting?.reason ?? null, !!tk.cleanupPending]);
export function raf(fn: () => void) {
  if (typeof requestAnimationFrame !== "function") return () => {};
  const id = requestAnimationFrame(fn);
  return () => { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id); };
}
// Three flags give eight immutable row values. Unchanged rows keep their identity across renders.
const activityRows = Array.from({ length: 8 }, (_, flags) => Object.freeze({
  running: !!(flags & 4), queued: !!(flags & 2), unread: !!(flags & 1),
}));

export function indexTopicTasks(tickets: ActivityInput["tickets"]) {
  const byTopic = new Map<string, { list: P.TicketCardView[]; tasks: Record<string, string>; running: boolean; queued: boolean }>();
  for (const tk of tickets) {
    const id = conversationTaskOwner(tk);
    let group = byTopic.get(id);
    if (!group) {
      group = { list: [], tasks: Object.create(null), running: false, queued: false };
      byTopic.set(id, group);
    }
    group.list.push(tk);
    group.tasks[tk.id] = tkTok(tk);
    group.running ||= isRunningTask(tk);
    group.queued ||= tk.status === "queued";
  }
  return { tickets, byTopic };
}

function sameTasks(a: SeenTopicActivity["tasks"], b: SeenTopicActivity["tasks"]) {
  if (a === b) return true;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => a[k] === b[k]);
}
export function readStorage(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
}
export function writeStorage(key: string, val: unknown) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* unavailable */ }
}
export function indexTopicNotifications(tickets: readonly P.TicketCardView[]) {
  const m = new Map<string, TopicNotificationCounts>();
  for (const tk of visibleTaskCards(tickets, 0, null)) {
    if (!isConversationUpdate(tk)) continue;
    const fail = tk.status === "failed" && !taskIsRecovering(tk);
    const attn = !fail && (taskNeedsAttention(tk) || isTicketRunHealthStuck(tk));
    if (!fail && !attn) continue;
    const k = conversationTaskOwner(tk);
    const c = m.get(k) ?? { failureCount: 0, attentionCount: 0 };
    if (fail) c.failureCount++;
    if (attn) c.attentionCount++;
    m.set(k, c);
  }
  return m;
}
export const topicNotifications = (tickets: readonly P.TicketCardView[], topicId: string) =>
  indexTopicNotifications(tickets).get(topicId) ?? { failureCount: 0, attentionCount: 0 };
export function parseSeenTopicActivities(value: string | null): SeenTopicActivities {
  if (!value) return {};
  try {
    const raw: unknown = JSON.parse(value);
    if (!isObj(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, SeenTopicActivity] =>
      isObj(e[1]) && (e[1].assistant === null || isInt(e[1].assistant)) && (e[1].settled === null || isInt(e[1].settled))
      && (e[1].unread === undefined || typeof e[1].unread === "boolean") && (e[1].proactiveSeq === undefined || isInt(e[1].proactiveSeq))
      && (e[1].readAt === undefined || isInt(e[1].readAt)) && (e[1].unreadAt === undefined || isInt(e[1].unreadAt))
      && isObj(e[1].tasks) && Object.values(e[1].tasks).every((s) => typeof s === "string"),
    ));
  } catch { return {}; }
}
export function reconcileTopicActivity(
  { topics, tickets, topicActivities: acts, topicReadAt, seen, readableTopicId: readId }: ActivityInput & { seen: SeenTopicActivities; readableTopicId?: string },
  index?: ReturnType<typeof indexTopicTasks>,
) {
  if (!topics.length) return { seen, states: {} as Record<string, TopicActivityState> };
  const { byTopic } = index?.tickets === tickets ? index : indexTopicTasks(tickets);
  const next: SeenTopicActivities = {};
  const states: Record<string, TopicActivityState> = {};
  for (const tp of topics) {
    if (tp.deletedAt != null) continue;
    const act = acts[tp.id];
    const group = byTopic.get(tp.id);
    const list = group?.list ?? [];
    const tasks = group?.tasks ?? {};
    const prev = seen[tp.id];
    const asst = act ? (act.lastAssistantMessageId ?? 0) : (prev?.assistant ?? null);
    const setl = act && !act.busy ? asst : (prev?.settled ?? (act ? asst : null));
    const pro = tp.origin === "proactive" ? (tp.proactiveSeq ?? 1) : undefined;
    const readAt = topicReadAt?.[tp.id];
    // Do not use an old cursor to acknowledge a later ticket transition or a new reply.
    // A reply may arrive after its acknowledgement on a different subscription.
    const messageAt = topicMessageTime(tp, act, prev?.unreadAt);
    const covered = !!readAt && readAt >= messageAt &&
      (readAt > (prev?.readAt ?? 0) || (!!act?.lastAssistantMessageAt && asst !== null && asst > (prev?.assistant ?? 0)));
    const read = readId === tp.id || covered;
    // After a Hub restart, inactive conversations can have a summary but no cached activity.
    const newerReply = !!readAt && prev?.assistant == null && (act?.lastAssistantMessageAt ?? tp.lastMessageAt ?? 0) > readAt;
    const unread = read ? false : newerReply || (prev
      ? !!(prev.unread || (act && prev.assistant !== null && asst !== null && asst > prev.assistant)
        || (act && !act.busy && prev.settled !== null && setl !== null && setl > prev.settled)
        || list.some((tk) => (Object.hasOwn(prev.tasks, tk.id) ? prev.tasks[tk.id] !== tasks[tk.id] : !!(tk.latestReport || PROG.has(tk.status))))
        || (pro !== undefined && pro > (prev.proactiveSeq ?? 0)))
      : pro !== undefined);
    const b = read ? undefined : prev;
    let tracked = b?.tasks ?? tasks;
    if (b) for (const tk of list) {
      if (Object.hasOwn(tracked, tk.id) || tk.latestReport || !INFLIGHT.has(tk.status)) continue;
      if (tracked === b.tasks) tracked = { ...tracked };
      Object.defineProperty(tracked, tk.id, { value: tasks[tk.id]!, enumerable: true, writable: true, configurable: true });
    }
    const pSeq = b?.proactiveSeq ?? (pro !== undefined ? (b || unread ? 0 : pro) : undefined);
    const acknowledged = covered ? readAt : prev?.readAt;
    const assistant = b?.assistant ?? asst, settled = covered ? asst : b?.settled ?? setl;
    const unreadAt = unread && topicReadAt && (tp.lastMessageAt || act?.lastAssistantMessageAt || prev?.unreadAt) ? messageAt : undefined;
    if (prev && prev.assistant === assistant && prev.settled === settled && prev.unread === unread && prev.proactiveSeq === pSeq
      && prev.readAt === acknowledged && prev.unreadAt === unreadAt && sameTasks(prev.tasks, tracked)) {
      next[tp.id] = prev;
    } else {
      next[tp.id] = {
        assistant, settled, tasks: b ? tracked : { ...tracked }, unread,
        ...(pSeq !== undefined ? { proactiveSeq: pSeq } : {}), ...(acknowledged !== undefined ? { readAt: acknowledged } : {}),
        ...(unreadAt !== undefined ? { unreadAt } : {}),
      };
    }
    const flags = (act?.busy || group?.running ? 4 : 0) | (act?.queuedCount || group?.queued ? 2 : 0) | (unread ? 1 : 0);
    states[tp.id] = activityRows[flags]!;
  }
  // Compare the final records, not the number of rows received. Repeated IDs must settle, too.
  const ids = Object.keys(seen);
  const unchanged = ids.length === Object.keys(next).length && ids.every(id => next[id] === seen[id]);
  return { seen: unchanged ? seen : next, states };
}
export function useTopicActivity(hub: HubConnection, topics: readonly P.TopicSummary[], activeTopicId: string, viewingConversation: boolean, scrollRef?: RefObject<HTMLElement | null>) {
  const { tickets, topicActivities, topicReadAt, topicReadHubId, messages, sendWs } = hub;
  const key = topicReadHubId ? `${SEEN_KEY}:${topicReadHubId}` : SEEN_KEY;
  const initial = useMemo(() => { try { return parseSeenTopicActivities(localStorage.getItem(key)); } catch { return {}; } }, [key]);
  const [saved, setSaved] = useState({ key, seen: initial });
  const seen = saved.key === key ? saved.seen : initial;
  const focused = useConversationFocus();
  const ready = hub.connected && hub.subscriptionsReady;
  const visible = ready && focused && viewingConversation && hub.conversationLoaded && hub.activeTopicId === activeTopicId;
  const activity = topicActivities[activeTopicId];
  const speech = visible && messages.at(-1)?.speech ? messages : undefined;
  // An arriving segment may have been committed but still be below the scroll port.
  const [rendered, setRendered] = useState<{ rows: typeof messages; at: number }>();
  useEffect(() => {
    const node = scrollRef?.current;
    if (!speech || !node) { setRendered(undefined); return; }
    const measure = () => {
      const id = visibleSpeechIds(speech, node).at(-1);
      const at = id ? speech.findLast(row => row.id === id)?.createdAt ?? 0 : 0;
      setRendered(prev => prev?.rows === speech && prev.at === at ? prev : { rows: speech, at });
    };
    measure();
    node.addEventListener("scroll", measure);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    return () => { node.removeEventListener("scroll", measure); observer?.disconnect(); };
  }, [speech, scrollRef]);
  const displayed = useMemo(() => {
    if (!visible) return;
    const topic = topics.find((t) => t.id === activeTopicId);
    if (!speech) return visibleTopicRead(topic, activity, messages);
    if (!topic || topic.deletedAt || topic.draft || rendered?.rows !== speech || !rendered.at) return;
    return { topicId: topic.id, readAt: rendered.at };
  }, [visible, topics, activeTopicId, activity, messages, speech, rendered]);
  const latest = displayed && displayed.readAt >= Math.max(seen[activeTopicId]?.unreadAt ?? 0,
    speech ? activity?.lastAssistantMessageAt ?? 0 : 0) ? displayed : undefined;
  const readableTopicId = topicReadAt ? latest?.topicId : visible ? activeTopicId : undefined;
  const taskIndex = useMemo(() => indexTopicTasks(tickets), [tickets]);
  const res = useMemo(
    () => reconcileTopicActivity({ topics, tickets, topicActivities, topicReadAt, seen, readableTopicId }, taskIndex),
    [topics, tickets, topicActivities, topicReadAt, seen, readableTopicId, taskIndex],
  );
  useEffect(() => {
    if (res.seen === seen) return;
    setSaved({ key, seen: res.seen });
    writeStorage(key, res.seen);
  }, [res.seen, seen, key]);
  // Keep unacknowledged reads through a reconnect even if the user has switched topics.
  const pending = useRef({ key, reads: new Map<string, number>(), connected: false });
  useEffect(() => {
    if (pending.current.key !== key || !topicReadAt) pending.current = { key, reads: new Map(), connected: false };
    const state = pending.current;
    if (!ready || !topicReadAt) {
      state.connected = false;
      return;
    }
    for (const [id, at] of state.reads) {
      if ((topicReadAt[id] ?? 0) >= at) state.reads.delete(id);
      else if (!state.connected) sendWs({ type: "topic.read", topicId: id, readAt: at });
    }
    state.connected = true;
    const cursor = speech ? displayed : latest;
    if (!cursor || (activity?.busy && !speech) || cursor.readAt <= Math.max(topicReadAt[activeTopicId] ?? 0, state.reads.get(activeTopicId) ?? 0)) return;
    state.reads.set(activeTopicId, cursor.readAt);
    sendWs({ type: "topic.read", ...cursor });
  }, [ready, key, topicReadAt, activeTopicId, latest, speech, displayed, activity, sendWs]);
  // Activity can arrive one frame before its message. Defer only the badge while
  // following the chat. Leaving before delivery must still reveal the unread reply.
  const row = res.states[activeTopicId];
  const replyId = activity?.lastAssistantMessageId;
  if (visible && !latest && row?.unread && replyId && !messages.some(m => m.id === replyId && P.isUserFacingAssistantMessage(m))) {
    return { ...res.states, [activeTopicId]: { ...row, unread: false } };
  }
  return res.states;
}
