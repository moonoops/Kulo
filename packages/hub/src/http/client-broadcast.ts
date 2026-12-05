import type { HubToClientMessage, TicketBoardDelta } from "@kulo/protocol";
import type { WebSocket } from "ws";
import type { ClientEventStream } from "./client-event-stream.js";

type Message<T extends HubToClientMessage["type"]> = Extract<HubToClientMessage, { type: T }>;

export function createClientBroadcast(
  topics: ReadonlyMap<WebSocket, string>, incrementalTickets: WeakSet<WebSocket>, stream: ClientEventStream,
) {
  return {
    all(message: HubToClientMessage): void {
      const hasSse = stream.hasChannels;
      if (topics.size === 0 && !hasSse) return;
      let encoded: string | undefined;
      for (const ws of topics.keys()) if (ws.readyState === ws.OPEN) ws.send(encoded ??= JSON.stringify(message));
      if (hasSse) stream.broadcast(message, encoded ?? JSON.stringify(message));
    },
    topic(topicId: string, messages: Message<"hub.messages"> | null, live: Message<"hub.live">): void {
      const hasSse = stream.hasTopicChannel(topicId);
      let encodedMessages: string | null | undefined = messages ? undefined : null;
      let encodedLive: string | undefined;
      for (const [ws, subscribed] of topics) if (ws.readyState === ws.OPEN && subscribed === topicId) {
        if (messages) ws.send(encodedMessages ??= JSON.stringify(messages));
        ws.send(encodedLive ??= JSON.stringify(live));
      }
      if (!hasSse) return;
      if (messages) stream.broadcast(messages, encodedMessages ??= JSON.stringify(messages));
      stream.broadcast(live, encodedLive ?? JSON.stringify(live));
    },
    tickets(delta: TicketBoardDelta, snapshot: () => Omit<Message<"hub.tickets">, "type">): void {
      if (topics.size === 0 && !stream.hasChannels) return;
      let incremental: string | undefined, full: string | undefined;
      const encode = (deltas: boolean) => {
        if (deltas) return incremental ??= JSON.stringify({ type: "hub.ticket_delta", ...delta });
        if (full === undefined) {
          const { tickets, slots } = snapshot();
          full = JSON.stringify({ type: "hub.tickets", tickets, slots });
        }
        return full;
      };
      for (const ws of topics.keys()) if (ws.readyState === ws.OPEN) ws.send(encode(incrementalTickets.has(ws)));
      stream.broadcastTickets(encode);
    },
  };
}
