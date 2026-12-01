import type { HubToClientMessage, TicketBoardDelta } from "@kulo/protocol";
import type { WebSocket } from "ws";
import type { ClientEventStream } from "./client-event-stream.js";

type Message<T extends HubToClientMessage["type"]> = Extract<HubToClientMessage, { type: T }>;

export function createClientBroadcast(
  topics: ReadonlyMap<WebSocket, string>, incrementalTickets: WeakSet<WebSocket>, stream: ClientEventStream,
) {
  return {
    all(message: HubToClientMessage): void {
      const encoded = JSON.stringify(message);
      for (const ws of topics.keys()) if (ws.readyState === ws.OPEN) ws.send(encoded);
      stream.broadcast(message, encoded);
    },
    topic(topicId: string, messages: Message<"hub.messages">, live: Message<"hub.live">): void {
      const encodedMessages = JSON.stringify(messages), encodedLive = JSON.stringify(live);
      for (const [ws, subscribed] of topics) if (ws.readyState === ws.OPEN && subscribed === topicId) {
        ws.send(encodedMessages);
        ws.send(encodedLive);
      }
      stream.broadcast(messages, encodedMessages);
      stream.broadcast(live, encodedLive);
    },
    tickets(delta: TicketBoardDelta, snapshot: () => Omit<Message<"hub.tickets">, "type">): void {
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
