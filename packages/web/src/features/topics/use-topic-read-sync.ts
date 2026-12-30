import { useEffect, useMemo, useRef, useState } from "react";
import { KuloApiError } from "../../kulo-api-rest";
import type { HubConnection } from "../shell/use-workbench-state";

type Position = { conversationId: number; readAt: number };
type Queue = { scope?: string; reads: Map<string, Position> };
type Flight = { position: Position; timer?: ReturnType<typeof setTimeout> };

/** Keep one high-water mark per conversation until the Hub acknowledges it.
 * Both the list and notifications consume this same optimistic position. */
export function useTopicReadSync(hub: HubConnection, displayed?: { topicId: string; readAt: number }) {
  const { topicReadAt, topics, sendWsWithAck, readChatRoutes, deliveryScope } = hub;
  const scope = deliveryScope ?? hub.topicReadHubId;
  const ready = hub.connected && hub.subscriptionsReady && !!topicReadAt;
  const [saved, setSaved] = useState<Queue>(() => ({ scope, reads: new Map() }));
  const pending = useMemo(() => {
    const current = saved.scope === scope ? saved : { scope, reads: new Map<string, Position>() };
    if (!ready) return current;
    const reads = new Map(current.reads);
    for (const [id, position] of reads) {
      const t = topics.find(topic => topic.id === id);
      if (!t || t.deletedAt != null || t.archived || t.conversationId !== position.conversationId ||
          (topicReadAt[id] ?? 0) >= position.readAt) reads.delete(id);
    }
    if (displayed) {
      const { topicId, readAt } = displayed;
      const topic = topics.find(t => t.id === topicId);
      if (topic && !topic.archived && !topic.draft && topic.deletedAt == null &&
          readAt > Math.max(topicReadAt[topicId] ?? 0, reads.get(topicId)?.readAt ?? 0)) {
        reads.set(topicId, { conversationId: topic.conversationId, readAt });
      }
    }
    return reads.size === current.reads.size && [...reads].every(([id, p]) => current.reads.get(id) === p)
      ? current : { scope, reads };
  }, [saved, ready, scope, topics, topicReadAt, displayed]);
  useEffect(() => { if (saved !== pending) setSaved(pending); }, [saved, pending]);

  const flights = useRef(new Map<string, Flight>());
  useEffect(() => {
    const active = flights.current;
    return () => {
      for (const f of active.values()) clearTimeout(f.timer);
      active.clear();
    };
  }, [scope, ready]);
  useEffect(() => {
    if (!ready) return;
    const active = flights.current;
    for (const [id, f] of active) {
      if (pending.reads.get(id) === f.position) continue;
      clearTimeout(f.timer);
      active.delete(id);
    }
    for (const [topicId, position] of pending.reads) {
      if (active.has(topicId)) continue;
      const flight: Flight = { position };
      active.set(topicId, flight);
      let delay = 1_000;
      const send = () => {
        const route = readChatRoutes();
        if (active.get(topicId) !== flight || !route.connected || !route.subscriptionsReady ||
            route.deliveryScope !== deliveryScope || !route.topicReadAt ||
            (route.topicReadAt[topicId] ?? 0) >= position.readAt ||
            !route.topics.some(t => t.id === topicId && t.conversationId === position.conversationId && !t.archived && !t.deletedAt)) return;
        void sendWsWithAck({ type: "topic.read", topicId, readAt: position.readAt }).catch((error: unknown) => {
          if (active.get(topicId) !== flight) return;
          if (error instanceof KuloApiError && (error.status === 403 || error.code === "invalid_topic_read" || error.code === "unsupported_action")) {
            console.warn("[Kulo] Topic read rejected", error.code);
            return;
          }
          flight.timer = setTimeout(send, delay);
          delay = Math.min(delay * 2, 30_000);
        });
      };
      send();
    }
  }, [ready, pending, sendWsWithAck, readChatRoutes, deliveryScope]);
  return useMemo(() => Object.fromEntries([...pending.reads].map(([id, p]) => [id, p.readAt])), [pending]);
}
