import type { IncomingMessage, ServerResponse } from "node:http";
import { MOBILE_HUB_CAPABILITIES, type ClusterClientSummary, type HubToClientMessage } from "@kulo/protocol";
import { compact } from "../core/validation.js";
import type { KuloHub } from "../hub.js";
import { ProjectError } from "../projects.js";
import { topicActivity } from "../topic-activity.js";
import { SSE_HEADERS, sseEventFrame, writeSseChunk } from "./context.js";

const REPLAY_FRAMES = 128;
const REPLAY_BYTES = 2 * 1024 * 1024;
const IDLE_STREAMS = 32;
const MAX_QUEUED = 8 * 1024 * 1024;
const UNAVAILABLE = new Set(["topic_not_found", "topic_deleted", "project_not_found", "project_binding_pending"]);
const GLOBAL = new Set<string>(["hub.topics", "hub.notification", "hub.voice", "hub.push_config_updated", "hub.cloud_p2p_updated"]);

type EventName =
  | "hub.topics" | "hub.notification" | "hub.voice" | "hub.push_config_updated" | "hub.cloud_p2p_updated"
  | "hub.messages" | "hub.live" | "hub.tickets" | "hub.ticket_delta" | "hub.read_cursors" | "computer_surfaces";
interface Payload { name: EventName; data: string; bytes: number }
interface Channel {
  principalId: string; topicId: string; deltas: boolean; conversationId?: number;
  streamEpoch?: string; privacyRevision?: number;
  ready: boolean; clients: Set<Client>; entries: { id: number; payload?: Payload }[]; bytes: number;
}
interface Client { res: ServerResponse; principalId: string; dispose(): void; channel?: Channel; heartbeat?: NodeJS.Timeout }

export type ClientSnapshot = Extract<HubToClientMessage, { type: "hub.snapshot" }>;
export type PublishClientSnapshot = (
  topicId: string, principalId: string, selectionVersion: number, emit: (frame: ClientSnapshot) => void,
  options?: { fallbackToRoot?: boolean; isCurrent?: () => boolean },
) => Promise<void>;
export const unavailableClientTopic = (error: unknown): boolean => error instanceof ProjectError && UNAVAILABLE.has(error.code);
const clearEntries = (c: Channel) => {
  c.entries = [];
  c.bytes = 0;
};

export function createClientSnapshotPublisher(
  hub: Pick<KuloHub, "getFullClientSnapshot" | "publishCurrentTopicView" | "getCurrentTicketBoard" | "dataProtection">,
  getHubId: () => string, getCluster: () => ClusterClientSummary | undefined,
  getReadCursors: (principalId: string) => Record<string, number> | undefined,
): PublishClientSnapshot {
  return async (topicId, principalId, selectionVersion, emit, { fallbackToRoot, isCurrent = () => true } = {}) => {
    const publish = async (id: string) => {
      const snapshot = await hub.getFullClientSnapshot(id);
      if (!isCurrent()) return;
      await hub.publishCurrentTopicView(snapshot.activeTopicId, (view) => {
        if (!isCurrent()) return;
        const { topicId, conversationId, ...projection } = view;
        emit(compact({
          ...snapshot, ...hub.getCurrentTicketBoard(), type: "hub.snapshot" as const,
          activeTopicId: topicId, activeConversationId: conversationId, ...projection,
          topicActivities: { ...snapshot.topicActivities, [view.topicId]: topicActivity(view.messages, view.live) },
          selectionVersion, supportsPing: true, supportsPresence: true, capabilities: [...MOBILE_HUB_CAPABILITIES],
          deliveryIdentity: compact({ hubId: getHubId(), principalId, generation: hub.dataProtection?.generation }), cluster: getCluster(), topicReadAt: getReadCursors(principalId),
        }));
      });
    };
    try {
      await publish(topicId);
    } catch (error) {
      if (!isCurrent()) return;
      if (!fallbackToRoot || topicId === "root" || !unavailableClientTopic(error)) throw error;
      await publish("root");
    }
  };
}

export class ClientEventStream {
  readonly #channels = new Set<Channel>();
  readonly #clients = new Set<Client>();
  #seq = Date.now() * 1000;
  #rev: number;
  #closed = false;

  constructor(
    private readonly publishSnapshot: PublishClientSnapshot,
    private readonly hub: Pick<KuloHub, "publishCurrentTopicView">,
    private readonly privacyRevision: () => number,
  ) {
    this.#rev = privacyRevision();
  }

  #checkPrivacy(): void {
    const rev = this.privacyRevision();
    if (this.#rev === rev) return;
    this.#rev = rev;
    for (const c of this.#channels) {
      clearEntries(c);
      if (!c.clients.size) this.#channels.delete(c);
    }
  }
  #append(ch: Channel, value?: Payload): number {
    const id = ++this.#seq;
    if (value && value.bytes > REPLAY_BYTES) {
      clearEntries(ch);
      ch.entries.push({ id });
      return id;
    }
    ch.entries.push({ id, payload: value });
    ch.bytes += value?.bytes ?? 0;
    while (ch.entries.length > REPLAY_FRAMES || ch.bytes > REPLAY_BYTES) ch.bytes -= ch.entries.shift()!.payload?.bytes ?? 0;
    return id;
  }
  #write(client: Client, text: string): void {
    if (!writeSseChunk(client.res, text, MAX_QUEUED)) client.dispose();
  }
  #publish(ch: Channel, value: Payload): void {
    if (!ch.ready && !GLOBAL.has(value.name)) return;
    const id = this.#append(ch, value);
    if (!ch.ready) return;
    const frame = sseEventFrame(value.name, value.data, id);
    for (const client of ch.clients) this.#write(client, frame);
  }
  #publishMatching(name: EventName, encode: () => string, matches: (c: Channel) => boolean): void {
    if (!this.#channels.size) return;
    this.#checkPrivacy();
    let value: Payload | undefined;
    for (const c of this.#channels) {
      if (!matches(c)) continue;
      if (!value) {
        const data = encode();
        value = { name, data, bytes: Buffer.byteLength(data) };
      }
      this.#publish(c, value);
    }
  }
  #start(client: Client): void {
    client.res.writeHead(200, SSE_HEADERS);
    client.res.flushHeaders();
    client.heartbeat = setInterval(() => this.#write(client, ": keepalive\n\n"), 20_000).unref();
  }

  get hasChannels(): boolean { return this.#channels.size > 0; }
  hasTopicChannel = (topicId: string): boolean => [...this.#channels].some((c) => c.ready && c.topicId === topicId);
  broadcast(message: HubToClientMessage, data: string): void {
    const { type } = message;
    if (type !== "hub.messages" && type !== "hub.live" && !GLOBAL.has(type)) return;
    this.#publishMatching(type as EventName, () => data, (c) => {
      if (type !== "hub.messages" && type !== "hub.live") return true;
      if (message.topicId !== c.topicId) return false;
      if (message.privacyRevision !== undefined && message.privacyRevision !== c.privacyRevision) {
        clearEntries(c);
        c.privacyRevision = message.privacyRevision;
      }
      return true;
    });
  }
  broadcastTickets(encode: (deltas: boolean) => string): void {
    this.#publishMatching("hub.ticket_delta", () => encode(true), (c) => c.ready && c.deltas);
    this.#publishMatching("hub.tickets", () => encode(false), (c) => c.ready && !c.deltas);
  }
  publishReadCursors(principalId: string, topicReadAt: Record<string, number>): void {
    this.#publishMatching("hub.read_cursors", () => JSON.stringify({ type: "hub.read_cursors", topicReadAt }), (c) => c.principalId === principalId);
  }
  publishComputerSurfaces(topicId: string, surfaces: readonly unknown[]): void {
    this.#publishMatching("computer_surfaces", () => JSON.stringify({ topicId, surfaces }), (c) => c.ready && c.topicId === topicId);
  }

  async open(req: IncomingMessage, res: ServerResponse, url: URL, principalId: string, registerPresence?: () => () => void): Promise<void> {
    if (this.#closed || res.destroyed || res.writableEnded) return void res.end();
    const topicId = url.searchParams.get("topic")?.trim() || "root";
    const deltas = url.searchParams.get("ticketDeltas") === "1";
    const rawCursor = req.headers["last-event-id"] ?? url.searchParams.get("lastEventId") ?? url.searchParams.get("Last-Event-ID");
    const parsedId = typeof rawCursor === "string" && /^\d{1,16}$/u.test(rawCursor) ? Number(rawCursor) : 0;
    const id = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : undefined;
    const release = registerPresence?.();
    const client: Client = {
      res, principalId,
      dispose: () => {
        if (!this.#clients.delete(client)) return;
        res.off("close", client.dispose);
        clearInterval(client.heartbeat);
        const c = client.channel;
        if (c) {
          c.clients.delete(client);
          if (!c.clients.size) {
            if (!c.ready || !c.entries.length || this.#closed) this.#channels.delete(c);
            const idle = [...this.#channels].filter((ch) => !ch.clients.size);
            for (const ch of idle.slice(0, Math.max(0, idle.length - IDLE_STREAMS))) this.#channels.delete(ch);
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
      const prev = id && [...this.#channels].find((c) => c.ready && c.principalId === principalId && c.topicId === topicId && c.deltas === deltas && c.entries.some((e) => e.id === id));
      if (prev) {
        try {
          await this.hub.publishCurrentTopicView(topicId, (view) => {
            this.#checkPrivacy();
            const idx = prev.entries.findIndex((e) => e.id === id);
            if (!isCurrent() || !this.#channels.has(prev) || idx < 0 || prev.conversationId !== view.conversationId ||
              prev.streamEpoch !== view.streamEpoch || prev.privacyRevision !== view.privacyRevision) return;
            client.channel = prev;
            prev.clients.add(client);
            this.#start(client);
            for (const e of prev.entries.slice(idx + 1)) if (e.payload) this.#write(client, sseEventFrame(e.payload.name, e.payload.data, e.id));
          });
        } catch (error) {
          if (!unavailableClientTopic(error)) throw error;
        }
        if (client.channel || !isCurrent()) return;
      }
      const ch: Channel = { topicId, principalId, deltas, ready: false, entries: [], bytes: 0, clients: new Set([client]) };
      client.channel = ch;
      this.#channels.add(ch);
      await this.publishSnapshot(topicId, principalId, 0, (snapshot) => {
        this.#checkPrivacy();
        const pending = ch.entries;
        clearEntries(ch);
        Object.assign(ch, { topicId: snapshot.activeTopicId, conversationId: snapshot.activeConversationId, ready: true,
          streamEpoch: snapshot.streamEpoch, privacyRevision: snapshot.privacyRevision });
        this.#start(client);
        this.#write(client, sseEventFrame("hub.snapshot", JSON.stringify(snapshot), this.#append(ch)));
        for (const e of pending) if (e.payload) this.#publish(ch, e.payload);
      }, { fallbackToRoot: true, isCurrent });
    } catch (error) {
      const sendError = isCurrent() && !res.headersSent;
      client.dispose();
      if (sendError) throw error;
      if (!res.destroyed && !res.writableEnded) res.destroy();
    }
  }

  disconnect(matches: (principalId: string) => boolean = () => true): void {
    for (const c of this.#clients) {
      if (!matches(c.principalId)) continue;
      c.dispose();
      c.res.end();
    }
  }
  revoke(matches: (principalId: string) => boolean): void {
    this.disconnect(matches);
    for (const c of this.#channels) if (matches(c.principalId)) this.#channels.delete(c);
  }
  close(): void {
    this.#closed = true;
    this.disconnect();
    this.#channels.clear();
  }
}
