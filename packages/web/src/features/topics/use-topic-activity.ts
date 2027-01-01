import { useEffect, useMemo, useState, type RefObject } from "react";
import * as P from "@kulo/protocol";
import { useConversationFocus } from "../chat/use-conversation-focus";
import { visibleReplyIds } from "../chat/speech-segments";
import type { HubConnection } from "../shell/use-workbench-state";
import { conversationTaskOwner, isConversationUpdate, isTicketRunHealthStuck, taskIsRecovering, taskNeedsAttention, visibleTaskCards } from "../tasks/task-model";
import { mergeReadCursors, visibleTopicRead } from "./topic-read-cursors";
import { useTopicReadSync } from "./use-topic-read-sync";

export type TopicActivityState = Readonly<{ running: boolean; queued: boolean; unread: boolean; unreadCount?: number; working?: boolean }>;
export type SeenTopicActivity = {
  assistant: number | null; settled: number | null; tasks: Record<string, string>; unread?: boolean;
  conversationId?: number; proactiveSeq?: number; readAt?: number; unreadAt?: number; seenAt?: number;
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
// Three flags give eight base immutable row values; unread counts > 1 reuse per-count frozen rows.
const activityRows = Array.from({ length: 8 }, (_, flags) => Object.freeze({
  running: !!(flags & 4), queued: !!(flags & 2), unread: !!(flags & 1), unreadCount: flags & 1 ? 1 : 0,
}));

function activityStateRow(running: boolean, queued: boolean, unread: boolean, unreadCount: number): TopicActivityState {
  const count = unread ? Math.max(1, unreadCount) : 0;
  if (count <= 1) return activityRows[(running ? 4 : 0) | (queued ? 2 : 0) | (unread ? 1 : 0)]!;
  return Object.freeze({ running, queued, unread: true, unreadCount: count });
}

function fresherMessageAts(act?: readonly number[], topic?: readonly number[]): readonly number[] | undefined {
  if (!act?.length) return topic?.length ? topic : undefined;
  if (!topic?.length) return act;
  const actTail = act.at(-1) ?? 0;
  const topicTail = topic.at(-1) ?? 0;
  if (actTail !== topicTail) return actTail > topicTail ? act : topic;
  return act.length >= topic.length ? act : topic;
}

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
      && (e[1].conversationId === undefined || isInt(e[1].conversationId))
      && (e[1].readAt === undefined || isInt(e[1].readAt)) && (e[1].unreadAt === undefined || isInt(e[1].unreadAt))
      && (e[1].seenAt === undefined || isInt(e[1].seenAt))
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
    const saved = seen[tp.id];
    const prev = saved?.conversationId === undefined || saved.conversationId === tp.conversationId ? saved : undefined;
    const asst = act ? (act.lastAssistantMessageId ?? 0) : (prev?.assistant ?? null);
    const setl = act && !act.busy ? asst : (prev?.settled ?? (act ? asst : null));
    const pro = tp.origin === "proactive" ? (tp.proactiveSeq ?? 1) : undefined;
    const readAt = topicReadAt?.[tp.id];
    // Do not use an old cursor to acknowledge a later ticket transition or a new reply.
    // A reply may arrive after its acknowledgement on a different subscription.
    const replyAt = Math.max(tp.lastAssistantMessageAt ?? 0, act?.lastAssistantMessageAt ?? 0);
    // Before conversationId was stored, unreadAt could point at an outgoing
    // message. It must not hold a confirmed read behind the user's own send.
    const known = prev?.conversationId === undefined && tp.lastAssistantMessageAt !== undefined ? 0 : prev?.unreadAt ?? 0;
    const messageAt = Math.max(replyAt, known);
    const covered = !!readAt && readAt >= messageAt &&
      (readAt > (prev?.readAt ?? 0) || (!!act?.lastAssistantMessageAt && asst !== null && asst > (prev?.assistant ?? 0)));
    const read = readId === tp.id || covered;
    // Old snapshots without a cursor or a reply position establish a baseline.
    // The first subsequent live reply still counts, even for a never-opened topic.
    const firstActivity = !!prev && prev.assistant === null && !!act?.lastAssistantMessageAt;
    const newerReply = !!topicReadAt && replyAt > (readAt ?? 0) && (tp.lastAssistantMessageAt !== undefined || !!readAt || firstActivity);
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
    const seenAt = read ? (replyAt || Math.max(acknowledged ?? 0, prev?.seenAt ?? 0) || undefined) : prev?.seenAt;
    const assistant = b?.assistant ?? asst;
    const settled = covered || (read && topicReadAt && replyAt) ? asst : b?.settled ?? setl;
    const unreadAt = unread && topicReadAt && messageAt ? messageAt : undefined;
    if (prev && prev.conversationId === tp.conversationId && prev.assistant === assistant && prev.settled === settled && prev.unread === unread && prev.proactiveSeq === pSeq
      && prev.readAt === acknowledged && prev.unreadAt === unreadAt && prev.seenAt === seenAt && sameTasks(prev.tasks, tracked)) {
      next[tp.id] = prev;
    } else {
      next[tp.id] = {
        conversationId: tp.conversationId, assistant, settled, tasks: b ? tracked : { ...tracked }, unread,
        ...(pSeq !== undefined ? { proactiveSeq: pSeq } : {}), ...(acknowledged !== undefined ? { readAt: acknowledged } : {}),
        ...(unreadAt !== undefined ? { unreadAt } : {}), ...(seenAt !== undefined ? { seenAt } : {}),
      };
    }
    let unreadCount = 0;
    if (unread) {
      const times = fresherMessageAts(act?.assistantMessageAts, tp.assistantMessageAts);
      const floor = Math.max(readAt ?? 0, acknowledged ?? 0, seenAt ?? 0);
      if (times?.length) {
        let count = 0;
        for (let i = times.length - 1; i >= 0 && times[i]! > floor; i--) count++;
        unreadCount = Math.max(1, count);
      } else {
        unreadCount = 1;
      }
    }
    states[tp.id] = activityStateRow(Boolean(act?.busy || group?.running), Boolean(act?.queuedCount || group?.queued), unread, unreadCount);
  }
  // Compare the final records, not the number of rows received. Repeated IDs must settle, too.
  const ids = Object.keys(seen);
  const unchanged = ids.length === Object.keys(next).length && ids.every(id => next[id] === seen[id]);
  return { seen: unchanged ? seen : next, states };
}
export function useTopicActivity(hub: HubConnection, topics: readonly P.TopicSummary[], activeTopicId: string, viewingConversation: boolean, scrollRef?: RefObject<HTMLElement | null>) {
  const { tickets, topicActivities, topicReadAt, topicReadHubId, messages } = hub;
  const key = topicReadHubId ? `${SEEN_KEY}:${topicReadHubId}` : SEEN_KEY;
  const initial = useMemo(() => { try { return parseSeenTopicActivities(localStorage.getItem(key)); } catch { return {}; } }, [key]);
  const [saved, setSaved] = useState({ key, seen: initial });
  const seen = saved.key === key ? saved.seen : initial;
  const focused = useConversationFocus();
  const ready = hub.connected && hub.subscriptionsReady;
  const visible = ready && focused && viewingConversation && hub.conversationLoaded && hub.activeTopicId === activeTopicId;
  const activity = topicActivities[activeTopicId];
  const reply = useMemo(() => visible ? P.latestAssistantReply(messages) : undefined, [visible, messages]);
  const current = topics.find(t => t.id === activeTopicId);
  // An arriving reply may have been committed but still be below the scroll port.
  const [rendered, setRendered] = useState<{ rows: typeof messages; id?: number }>();
  useEffect(() => {
    const node = scrollRef?.current;
    if (!node) { setRendered(undefined); return; }
    // Keep covered rows known but unread. On refocus only a new batch needs
    // the temporary badge deferral while we measure the viewport.
    const index = reply ? messages.lastIndexOf(reply) : -1;
    const measure = () => {
      const id = index >= 0 ? visibleReplyIds(messages, node, index).at(-1) : undefined;
      setRendered(prev => prev?.rows === messages && prev.id === id ? prev : { rows: messages, id });
    };
    measure();
    if (!reply) return;
    node.addEventListener("scroll", measure);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(node);
    if (node.firstElementChild) observer?.observe(node.firstElementChild);
    return () => { node.removeEventListener("scroll", measure); observer?.disconnect(); };
  }, [reply, messages, scrollRef]);
  const displayed = useMemo(() => {
    if (!reply || !current || current.deletedAt != null || current.draft || current.archived) return;
    if (scrollRef && (rendered?.rows !== messages || !rendered.id)) return;
    if (!reply.speech) return visibleTopicRead(current, activity, messages);
    const segment = messages.findLast(row => row.id === rendered?.id);
    if (segment?.createdAt && !segment.delivery && P.isUserFacingAssistantMessage(segment)) return { topicId: current.id, readAt: segment.createdAt };
  }, [reply, current, activity, messages, scrollRef, rendered]);
  const previous = seen[activeTopicId];
  const latest = displayed && displayed.readAt >= Math.max(previous?.conversationId === current?.conversationId ? previous?.unreadAt ?? 0 : 0,
    activity?.lastAssistantMessageAt ?? 0, current?.lastAssistantMessageAt ?? 0) ? displayed : undefined;
  const localReadAt = useTopicReadSync(hub, reply?.speech ? displayed : latest);
  const reads = useMemo(() => topicReadAt && mergeReadCursors(topicReadAt, localReadAt), [topicReadAt, localReadAt]);
  const readableTopicId = topicReadAt ? latest?.topicId : visible ? activeTopicId : undefined;
  const taskIndex = useMemo(() => indexTopicTasks(tickets), [tickets]);
  const res = useMemo(
    () => reconcileTopicActivity({ topics, tickets, topicActivities, topicReadAt: reads, seen, readableTopicId }, taskIndex),
    [topics, tickets, topicActivities, reads, seen, readableTopicId, taskIndex],
  );
  useEffect(() => {
    if (res.seen === seen) return;
    setSaved({ key, seen: res.seen });
    writeStorage(key, res.seen);
  }, [res.seen, seen, key]);
  // Activity can arrive one frame before its message. Defer only the badge while
  // following the chat. Leaving before delivery must still reveal the unread reply.
  const row = res.states[activeTopicId];
  const replyId = activity?.lastAssistantMessageId;
  const measuring = !!scrollRef && !!reply && rendered?.rows !== messages;
  if (visible && !latest && row?.unread && (measuring || (replyId && replyId > (reply?.id ?? 0)))) {
    return { states: { ...res.states, [activeTopicId]: { ...row, unread: false, unreadCount: 0 } }, localReadAt, deferredTopicId: activeTopicId };
  }
  return { states: res.states, localReadAt, deferredTopicId: undefined };
}
