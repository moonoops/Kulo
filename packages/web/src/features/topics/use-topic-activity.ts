import { useEffect, useMemo, useRef, useState } from "react";
import type { TicketCardView, TopicActivity, TopicSummary } from "@kulo/protocol";
import { parseSeenTopicActivities, reconcileTopicActivity, type SeenTopicActivities, type TopicActivityState } from "./topic-activity";

const seenKey = "kulo:topics:seen-activity";

function conversationVisible(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}

function seenActivitiesEqual(a: SeenTopicActivities, b: SeenTopicActivities): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    const left = a[key];
    const right = b[key];
    if (
      !left || !right
      || left.assistant !== right.assistant
      || left.settled !== right.settled
      || left.unread !== right.unread
      || left.proactiveSeq !== right.proactiveSeq
    ) {
      return false;
    }
    const leftTasks = Object.keys(left.tasks);
    if (leftTasks.length !== Object.keys(right.tasks).length) return false;
    for (const taskId of leftTasks) {
      if (left.tasks[taskId] !== right.tasks[taskId]) return false;
    }
  }
  return true;
}

export function useTopicActivity({ topics, tickets, topicActivities, activeTopicId, viewingConversation }: {
  topics: readonly TopicSummary[];
  tickets: readonly TicketCardView[];
  topicActivities: Readonly<Record<string, TopicActivity>>;
  activeTopicId: string;
  viewingConversation: boolean;
}) {
  const [seen, setSeen] = useState(() => {
    try { return parseSeenTopicActivities(localStorage.getItem(seenKey)); }
    catch { return {}; }
  });
  const [visible, setVisible] = useState(conversationVisible);
  const prevStatesRef = useRef<Record<string, TopicActivityState>>({});
  useEffect(() => {
    const update = () => setVisible(conversationVisible());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  const result = useMemo(() => reconcileTopicActivity({ topics, tickets, topicActivities, seen,
    readableTopicId: visible && viewingConversation ? activeTopicId : undefined,
  }), [topics, tickets, topicActivities, seen, visible, viewingConversation, activeTopicId]);
  useEffect(() => {
    if (seenActivitiesEqual(result.seen, seen)) return;
    setSeen(result.seen);
    try { localStorage.setItem(seenKey, JSON.stringify(result.seen)); }
    catch { /* Indicators remain available for this session when browser storage is unavailable. */ }
  }, [result.seen, seen]);
  return useMemo(() => {
    const prev = prevStatesRef.current;
    const next = result.states;
    const nextKeys = Object.keys(next);
    let changed = nextKeys.length !== Object.keys(prev).length;
    const stabilized: Record<string, TopicActivityState> = {};
    for (const id of nextKeys) {
      const prevItem = prev[id];
      const nextItem = next[id]!;
      if (
        prevItem
        && prevItem.running === nextItem.running
        && prevItem.queued === nextItem.queued
        && prevItem.unread === nextItem.unread
      ) {
        stabilized[id] = prevItem;
      } else {
        stabilized[id] = nextItem;
        changed = true;
      }
    }
    if (!changed) return prev;
    prevStatesRef.current = stabilized;
    return stabilized;
  }, [result.states]);
}
