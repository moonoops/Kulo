import type { IncomingMessage, ServerResponse } from "node:http";
import type { HubToClientMessage } from "@kulo/protocol";
import type { KuloHub } from "../hub.js";
import { unavailableClientTopic, type PublishClientSnapshot } from "./client-snapshot.js";

const REPLAY_FRAMES = 128;
const REPLAY_BYTES = 2 * 1024 * 1024;
const IDLE_STREAMS = 32;
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;

const GLOBAL_EVENTS = [
  "hub.topics", "hub.notification", "hub.voice", "hub.push_config_updated", "hub.cloud_p2p_updated",
] as const satisfies readonly HubToClientMessage["type"][];
const GLOBAL_EVENT_SET: ReadonlySet<HubToClientMessage["type"]> = new Set(GLOBAL_EVENTS);
type GlobalEventName = (typeof GLOBAL_EVENTS)[number];
type EventName = GlobalEventName | "hub.messages" | "hub.live" | "hub.tickets" | "hub.ticket_delta" | "hub.read_cursors";
type Payload = { name: EventName; data: string; bytes: number };
type Entry = { id: number; payload?: Payload };
type Channel = {
  principalId: string; topicId: string; deltas: boolean; conversationId?: number; ready: boolean;
  clients: Set<Client>; entries: Entry[]; bytes: number;
};
type Client = {
  res: ServerResponse; principalId: string; dispose(): void; channel?: Channel; heartbeat?: NodeJS.Timeout;
};

function isGlobalEvent(name: HubToClientMessage["type"]): name is GlobalEventName {
  return GLOBAL_EVENT_SET.has(name);
}

function payload(name: EventName, data: string): Payload {
  return { name, data, bytes: Buffer.byteLength(data) };
}

function requestedCursor(req: IncomingMessage, url: URL): number | undefined {
  const value = req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? url.searchParams.get("Last-Event-ID");
  if (typeof value !== "string" || !/^\d{1,16}$/u.test(value)) return;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export class ClientEventStream {
  readonly #channels = new Set<Channel>();
  readonly #clients = new Set<Client>();
  #sequence = Date.now() * 1000;
  #revision: number;
  #closed = false;

  constructor(
    private readonly publishSnapshot: PublishClientSnapshot,
    private readonly hub: Pick<KuloHub, "publishCurrentTopicView">,
    private readonly privacyRevision: () => number,
  ) {
    this.#revision = privacyRevision();
  }

  #checkPrivacy(): void {
    const revision = this.privacyRevision();
    if (this.#revision === revision) return;
    this.#revision = revision;
    // An old projection may contain text that has since been identified as a credential.
    for (const channel of this.#channels) {
      channel.entries = [];
      channel.bytes = 0;
      if (!channel.clients.size) this.#channels.delete(channel);
    }
  }

  #append(channel: Channel, value?: Payload): number {
    const id = ++this.#sequence;
    if (value && value.bytes > REPLAY_BYTES) {
      // Peers which received this whole frame can resume after it. Peers preceding it need a snapshot.
      channel.entries = [{ id }];
      channel.bytes = 0;
      return id;
    }
    channel.entries.push({ id, payload: value });
    channel.bytes += value?.bytes ?? 0;
    while (channel.entries.length > REPLAY_FRAMES || channel.bytes > REPLAY_BYTES) {
      channel.bytes -= channel.entries.shift()!.payload?.bytes ?? 0;
    }
    return id;
  }

  #write(client: Client, text: string): void {
    const { res } = client;
    if (!res.destroyed && !res.writableEnded && res.writableLength <= MAX_QUEUED_BYTES) {
      try { res.write(text); return; }
      catch (error) { res.destroy(error instanceof Error ? error : undefined); }
    } else if (!res.destroyed) {
      res.destroy();
    }
    client.dispose();
  }

  #publish(channel: Channel, value: Payload): void {
    // Topic views and ticket revisions are read synchronously at initial snapshot publication.
    // Global events can arrive while the asynchronous snapshot is being built.
    if (!channel.ready && !isGlobalEvent(value.name)) return;
    const id = this.#append(channel, value);
    if (!channel.ready) return;
    const frame = `id: ${id}\nevent: ${value.name}\ndata: ${value.data}\n\n`;
    for (const client of channel.clients) this.#write(client, frame);
  }

  get hasChannels(): boolean {
    return this.#channels.size > 0;
  }

  hasTopicChannel(topicId: string): boolean {
    for (const channel of this.#channels) {
      if (channel.ready && channel.topicId === topicId) return true;
    }
    return false;
  }

  broadcast(message: HubToClientMessage, data: string): void {
    if (!this.#channels.size) return;
    const { type } = message;
    if (type !== "hub.messages" && type !== "hub.live" && !isGlobalEvent(type)) return;
    this.#checkPrivacy();
    let value: Payload | undefined;
    for (const channel of this.#channels) {
      if ((type === "hub.messages" || type === "hub.live") && message.topicId !== channel.topicId) continue;
      this.#publish(channel, value ??= payload(type, data));
    }
  }

  broadcastTickets(encode: (deltas: boolean) => string): void {
    if (!this.#channels.size) return;
    this.#checkPrivacy();
    let delta: Payload | undefined, full: Payload | undefined;
    for (const channel of this.#channels) {
      if (!channel.ready) continue;
      if (channel.deltas) this.#publish(channel, delta ??= payload("hub.ticket_delta", encode(true)));
      else this.#publish(channel, full ??= payload("hub.tickets", encode(false)));
    }
  }

  publishReadCursors(principalId: string, topicReadAt: Record<string, number>): void {
    if (!this.#channels.size) return;
    this.#checkPrivacy();
    const message = { type: "hub.read_cursors", topicReadAt } as const satisfies HubToClientMessage;
    let value: Payload | undefined;
    for (const channel of this.#channels) {
      if (channel.principalId === principalId) this.#publish(channel, value ??= payload(message.type, JSON.stringify(message)));
    }
  }

  #trimIdle(): void {
    const idle = [...this.#channels].filter(channel => !channel.clients.size);
    for (const channel of idle.slice(0, Math.max(0, idle.length - IDLE_STREAMS))) this.#channels.delete(channel);
  }

  #start(client: Client): void {
    client.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store, must-revalidate",
      "x-accel-buffering": "no", connection: "keep-alive",
    });
    client.res.flushHeaders();
    client.heartbeat = setInterval(() => this.#write(client, ": keepalive\n\n"), 20_000).unref();
  }

  async open(req: IncomingMessage, res: ServerResponse, url: URL, principalId: string, registerPresence?: () => () => void): Promise<void> {
    if (this.#closed || res.destroyed || res.writableEnded) { res.end(); return; }
    const topicId = url.searchParams.get("topic")?.trim() || "root";
    const deltas = url.searchParams.get("ticketDeltas") === "1";
    const id = requestedCursor(req, url);
    const release = registerPresence?.();
    const client: Client = {
      res, principalId, dispose: () => {
        if (!this.#clients.delete(client)) return;
        res.off("close", client.dispose);
        clearInterval(client.heartbeat);
        const channel = client.channel;
        if (channel) {
          channel.clients.delete(client);
          if (!channel.clients.size) {
            if (!channel.ready || !channel.entries.length || this.#closed) this.#channels.delete(channel);
            this.#trimIdle();
          }
        }
        release?.();
      },
    };
    this.#clients.add(client);
    res.once("close", client.dispose);
    const isCurrent = () => this.#clients.has(client) && !res.destroyed && !res.writableEnded;
    try {
      this.#checkPrivacy();
      const previous = id && [...this.#channels].find(channel => channel.ready && channel.principalId === principalId &&
        channel.topicId === topicId && channel.deltas === deltas && channel.entries.some(entry => entry.id === id));
      if (previous) {
        try {
          await this.hub.publishCurrentTopicView(topicId, view => {
            this.#checkPrivacy();
            const index = previous.entries.findIndex(entry => entry.id === id);
            if (!isCurrent() || !this.#channels.has(previous) || index < 0 || previous.conversationId !== view.conversationId) return;
            client.channel = previous;
            previous.clients.add(client);
            this.#start(client);
            for (const entry of previous.entries.slice(index + 1)) {
              if (entry.payload) this.#write(client, `id: ${entry.id}\nevent: ${entry.payload.name}\ndata: ${entry.payload.data}\n\n`);
            }
          });
        } catch (error) { if (!unavailableClientTopic(error)) throw error; }
        if (client.channel || !isCurrent()) return;
      }
      const channel: Channel = { topicId, principalId, deltas, ready: false, entries: [], bytes: 0, clients: new Set([client]) };
      client.channel = channel;
      this.#channels.add(channel);
      await this.publishSnapshot(topicId, principalId, 0, snapshot => {
        this.#checkPrivacy();
        const pending = channel.entries;
        channel.entries = [];
        channel.bytes = 0;
        channel.topicId = snapshot.activeTopicId;
        channel.conversationId = snapshot.activeConversationId;
        channel.ready = true;
        this.#start(client);
        const anchor = this.#append(channel);
        this.#write(client, `id: ${anchor}\nevent: hub.snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        for (const entry of pending) if (entry.payload) this.#publish(channel, entry.payload);
      }, { fallbackToRoot: true, isCurrent });
    } catch (error) {
      const sendError = isCurrent() && !res.headersSent;
      client.dispose();
      if (sendError) throw error;
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
  }

  disconnect(matches: (principalId: string) => boolean = () => true): void {
    for (const client of this.#clients) if (matches(client.principalId)) {
      client.dispose();
      client.res.end();
    }
  }

  revoke(matches: (principalId: string) => boolean): void {
    this.disconnect(matches);
    for (const channel of this.#channels) if (matches(channel.principalId)) this.#channels.delete(channel);
  }

  close(): void {
    this.#closed = true;
    this.disconnect();
    this.#channels.clear();
  }
}
