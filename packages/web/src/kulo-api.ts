/** Typed REST + Multi-Topic WebSocket client for KuloHub. */
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { applyTicketBoardDelta } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { translate as t } from "./kulo-i18n";
import { mergeChatHistory } from "./features/chat/chat-submissions";
import { deviceInvitationCopies } from "./features/chat/device-invitation-copies";
import { sendWithAcknowledgement, type PendingWsAcknowledgement } from "./features/chat/ws-acknowledgements";
import { createIndexedDbOutboxStorage, isReliableEnvelope, ReliableOutbox, withReliableId, type ReliableOutboxMetadata, type ReliableOutboxRecord } from "./features/chat/reliable-outbox";
import { deliveryIntentKey } from "./features/chat/reliable-intents";
import { updateAgentTerminal, type AgentTerminalState } from "./features/topics/agent-terminal-state";
import { evaluateTopicConversationFrame, findRootConversationId } from "./features/shell/root-rotation";
import { ensureMediaSession, getAuthTokenFromUrl, KuloApiError, kuloRest, providerCatalog, resetMediaSession, type ChatHistoryPage } from "./kulo-api-rest";

export { apiRequest, ensureMediaSession, getAuthTokenFromUrl, KuloApiError, kuloRest, providerCatalog, resolveAssetUrl, rest, type ApiRequestOptions, type AssistantWorkspaceView, type ChatHistoryPage, type MediaSession, type TicketDeliverable } from "./kulo-api-rest";

const EMPTY_TERMINAL: AgentTerminalState["entries"] = [];
const EMPTY_LIVE: P.LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
const DELIVERY_SCOPE_KEY = "kulo:delivery-scope";
const CATALOG_TTL_MS = 30_000, SETTINGS_FALLBACK_MS = 1_500;
const MISSING_TOPIC_CODES = new Set(["topic_not_found", "topic_deleted", "project_not_found", "project_binding_pending"]);
const CMD_TYPES = new Set<P.ClientToHubMessage["type"]>(["ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "schedule.stop", "schedule.delete", "assistant.item_action"]);

export const EMPTY_SETTINGS_ASSISTANT: P.SettingsAssistantSnapshot = { topicId: null, messages: [], live: EMPTY_LIVE, actions: [], conversations: [] };
export interface TicketDetailSnapshot { ticket: P.TicketRecord; transcript: P.ChatDisplayItem[]; live: P.LiveStreamState; subagents?: P.SubagentCardView[] }
export interface KuloWsAckResult { deduplicated?: boolean; topicId?: string; conversationId?: number; ticketId?: string; itemId?: string; submissionId?: number; delivery?: "queued" | "accepted" }
export class KuloWsDisconnectedError extends Error {
  readonly isDisconnect = true;
  constructor(message = t("与中枢的实时连接已中断", "The real-time connection to the Hub was interrupted")) { super(message); this.name = "KuloWsDisconnectedError"; }
}

const sameJsonValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameJsonValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};

function reuseUnchangedMessages(prev: P.ChatDisplayItem[], next: P.ChatDisplayItem[]): P.ChatDisplayItem[] {
  if (!prev.length || !next.length) return !prev.length && !next.length ? prev : next;
  const byId = new Map(prev.map((x) => [x.id, x]));
  let same = prev.length === next.length, reused = false;
  const merged = next.map((item, i) => {
    const old = byId.get(item.id);
    if (old && old.role === item.role && old.text === item.text && sameJsonValue(old, item)) {
      reused = true; if (same && prev[i] !== old) same = false; return old;
    }
    same = false; return item;
  });
  return same ? prev : reused ? merged : next;
}

const errMsg = (e: unknown, fb: string) => (e instanceof Error ? e.message : fb);
const emitWin = (name: string, detail: unknown) => { window.dispatchEvent(new CustomEvent(name, { detail })); };
const readStored = <T>(k: string, fb: T): T => { try { const r = localStorage.getItem(k); return r !== null ? (JSON.parse(r) as T) : fb; } catch { return fb; } };
const writeStored = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
const scopeErr = () => new KuloWsDisconnectedError(t("中枢身份已改变，待发内容保留在原队列中", "The Hub identity changed. Pending content has been kept in its original queue"));

function attachTrackingId(msg: P.ClientToHubMessage) {
  const isCmd = CMD_TYPES.has(msg.type), field = isCmd ? "commandId" : "requestId";
  const raw = field in msg ? (msg as Record<string, unknown>)[field] : undefined;
  const trackingKey = typeof raw === "string" && raw.trim() ? raw.trim() : `${isCmd ? "cmd" : "req"}:${msg.type}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
  return { envelope: { ...msg, [field]: trackingKey } as P.ClientToHubMessage, trackingKey };
}

type SlicePatch<S> = Partial<S> | ((prev: S) => S);
function useSlice<S>(init: () => S): [S, (u: SlicePatch<S>) => void] {
  const [state, setState] = useState(init);
  return [state, useCallback((u: SlicePatch<S>) => setState((p) => (typeof u === "function" ? u(p) : { ...p, ...u })), [])];
}

const emptyTopicChat = (topicId: string, loaded: boolean) => ({
  activeTopicId: topicId, conversationLoaded: loaded, newMessageIds: new Set<number>(), historyBefore: undefined as number | undefined,
  historyLoading: false, historyPage: { topicId, messages: [] as P.ChatDisplayItem[], hasMore: true } as ChatHistoryPage & { topicId: string },
  recentMessages: [] as P.ChatDisplayItem[], live: EMPTY_LIVE,
});
const initConn = () => ({
  connected: false, subscriptionsReady: false, deliveryScope: undefined as string | undefined,
  outboxReady: false, outboxRecords: [] as readonly ReliableOutboxRecord[], snapshotError: null as string | null,
  topicErrors: {} as Record<string, string>, globalError: null as string | null, showProcess: readStored<boolean>("kulo:show-process", false),
});
const initChat = () => ({
  ...emptyTopicChat(readStored<string>("kulo:active-topic", "root"), false),
  topics: [] as P.TopicSummary[], topicsLoaded: false, topicActivities: {} as Record<string, P.TopicActivity>,
  projects: [] as P.ProjectView[], agentTerminal: null as AgentTerminalState | null,
});
const initWork = () => ({
  tickets: [] as P.TicketCardView[], assistantItems: [] as P.AssistantItemView[], ticketsLoaded: false, schedulesLoaded: false,
  ticketSnapshotVersion: 0, slots: { used: 0, max: 3, queuedCount: 0 } as P.SlotSummary, envs: [] as P.EnvNodeDescriptor[],
  cluster: null as P.ClusterClientSummary | null, expression: null as P.AgentExpressionState | null, settings: null as P.KuloSettingsView | null,
  settingsAssistant: EMPTY_SETTINGS_ASSISTANT, settingsAssistantLoaded: false, settingsAssistantError: null as string | null,
  capabilitiesUpdateVersion: 0, voiceSnapshot: undefined as P.VoiceSnapshot | undefined,
  inspectedTicket: null as TicketDetailSnapshot | null, inspectError: null as { ticketId: string; message: string } | null,
});
const createRuntime = (topic: string) => ({
  ws: null as WebSocket | null, ready: null as WebSocket | null, topic, conv: undefined as number | undefined,
  rootConv: undefined as number | undefined, selVer: 0, changing: false, seenIds: new Set<number>(),
  pendingLive: null as { frameId: number; topicId: string; live: P.LiveStreamState } | null, assistantRev: -1,
  clusterKey: null as string | null, settingsSubErr: null as string | null, topicsLoaded: false, schedulesLoaded: false,
  notify: new Set<(ev: P.MainSessionNotificationEvent) => void>(), acks: new Map<string, PendingWsAcknowledgement<KuloWsAckResult>>(),
  outbox: null as ReliableOutbox | null, outboxScope: undefined as string | undefined, outboxUnsub: undefined as (() => void) | undefined,
  recovery: undefined as (() => void) | undefined, flights: new Map<string, Promise<KuloWsAckResult>>(),
  recentActions: new Map<string, { until: number; ack: KuloWsAckResult }>(),
  mergedHistory: null as { history: P.ChatDisplayItem[]; recent: P.ChatDisplayItem[]; merged: P.ChatDisplayItem[] } | null,
});

type ConnState = ReturnType<typeof initConn>;
type ChatState = ReturnType<typeof initChat>;
type WorkState = ReturnType<typeof initWork>;
type Runtime = ReturnType<typeof createRuntime>;
type Actions = ReturnType<typeof createStableActions>;
type IncomingMsg = P.HubToClientMessage | { type: "hub.push_config_updated"; updatedAt?: number };
const disposeOutbox = (r: Runtime) => { r.outboxUnsub?.(); r.outboxUnsub = undefined; r.outbox?.dispose(); r.outbox = null; r.outboxScope = undefined; };
const patchUiCard = (items: P.ChatDisplayItem[], card: P.UiCardSnapshot) =>
  items.map((x) => x.parts?.some((p) => p.type === "ui" && p.cardId === card.cardId)
    ? { ...x, parts: x.parts.map((p) => (p.type === "ui" && p.cardId === card.cardId ? { ...p, card } : p)) } : x);
const takeAck = (r: Runtime, key?: string, match?: (p: PendingWsAcknowledgement<KuloWsAckResult>) => boolean) => {
  const item = key ? r.acks.get(key) : undefined;
  if (!item || (match && !match(item))) return undefined;
  clearTimeout(item.timer); r.acks.delete(key!); return item;
};
const applyTickets = (ops: Actions["ops"], r: Runtime, tickets: P.TicketCardView[], slots: P.SlotSummary) => {
  ops.setChat((s) => ({ ...s, agentTerminal: updateAgentTerminal(s.agentTerminal, { topicId: r.topic, tickets }) }));
  ops.setWork({ tickets, schedulesLoaded: true, slots });
};
interface WsCtx {
  ws: WebSocket; r: Runtime; ops: Actions["ops"]; isClosed: () => boolean; initVer: number;
  sock: { versioned: boolean; ping: boolean; rev?: number; tickets: P.TicketCardView[]; resyncing: boolean };
  resetRoot: (convId: number) => void; acceptsFrame: (topicId?: string, version?: number, convId?: number) => boolean;
  disconnect: (reason: string) => void; markSettings: () => void;
}
type WsHandlers = { [K in IncomingMsg["type"]]?: (msg: Extract<IncomingMsg, { type: K }>, ctx: WsCtx) => void };

const WS_EVENT_HANDLERS: WsHandlers = {
  "hub.voice": (m, { ops }) => ops.setWork({ voiceSnapshot: m.snapshot }),
  "hub.push_config_updated": (m) => emitWin("kulo:push-config-updated", { updatedAt: m.updatedAt }),
  "hub.cloud_p2p_updated": (m) => emitWin("kulo:cloud-p2p-updated", m),
  "hub.capabilities": (_m, { ops }) => ops.setWork((s) => ({ ...s, capabilitiesUpdateVersion: s.capabilitiesUpdateVersion + 1 })),
  "hub.builtin_memory": (m) => emitWin("kulo:builtin-memory-changed", m.state),
  "hub.ui_card": (m, { ops }) => ops.setChat((s) => ({ ...s, recentMessages: patchUiCard(s.recentMessages, m.card), historyPage: { ...s.historyPage, messages: patchUiCard(s.historyPage.messages, m.card) } })),
  "hub.projects": (m, { ops }) => ops.setChat({ projects: m.projects }),
  "hub.topic_activity": (m, { ops }) => ops.setChat((s) => ({ ...s, topicActivities: { ...s.topicActivities, [m.topicId]: m.activity } })),
  "hub.envs": (m, { ops }) => ops.setWork({ envs: m.envs }),
  "hub.expression": (m, { ops }) => ops.setWork({ expression: m.expression }),
  "hub.notification": (m, { r }) => { for (const fn of r.notify) fn(m.event); },
  "hub.settings": (m, { ops, markSettings }) => { markSettings(); ops.setWork({ settings: m.settings }); },
  "hub.settings_assistant": (m, { r, ops }) => {
    const prevErr = r.settingsSubErr; r.settingsSubErr = null;
    ops.setWork((s) => ({ ...s, settingsAssistant: m.snapshot, settingsAssistantLoaded: true, ...(prevErr && s.settingsAssistantError === prevErr ? { settingsAssistantError: null } : {}) }));
    takeAck(r, m.requestId, (p) => p.action === "settings.assistant.subscribe")?.resolve({});
  },
  "hub.snapshot": (m, ctx) => {
    const { ws, r, ops, sock } = ctx;
    ops.cancelLive();
    const first = r.ready !== ws, selVer = r.selVer, selTopic = r.topic;
    const useTopic = m.selectionVersion !== undefined ? m.selectionVersion === selVer
      : m.activeTopicId === selTopic || (first ? ctx.initVer === selVer : !m.topics.some((x) => x.id === selTopic && !x.deletedAt));
    sock.ping = m.supportsPing === true; sock.versioned = m.selectionVersion !== undefined; r.ready = ws;
    ops.setConn({ subscriptionsReady: true, snapshotError: null });
    const cluster = m.cluster ?? null, nextKey = cluster ? `${cluster.hubId}:${cluster.primaryNodeId}:${cluster.epoch}` : null;
    if (nextKey && r.clusterKey && r.clusterKey !== nextKey) { resetMediaSession(); void ensureMediaSession(true).catch(() => {}); }
    r.clusterKey = nextKey;
    ops.applyDeliveryIdentity(m.deliveryIdentity, ws, ctx.isClosed);
    const nextRoot = findRootConversationId(m.topics), rootRotated = nextRoot !== undefined && r.rootConv !== undefined && nextRoot !== r.rootConv;
    if (nextRoot !== undefined) r.rootConv = nextRoot;
    let convChanged = false;
    if (useTopic) {
      const nextConv = m.activeConversationId ?? m.topics.find((x) => x.id === m.activeTopicId)?.conversationId;
      convChanged = nextConv !== undefined && r.conv !== undefined && nextConv !== r.conv;
      r.topic = m.activeTopicId; r.conv = nextConv; writeStored("kulo:active-topic", m.activeTopicId);
      r.seenIds = new Set(m.messages.map((x) => x.id)); r.changing = false;
    } else if (first || m.selectionVersion === undefined) ops.sendTopicSelection();
    sock.rev = m.ticketRevision; sock.tickets = m.tickets; sock.resyncing = false;
    if (m.assistantItems !== undefined) r.assistantRev = m.assistantRevision ?? 0;
    if (m.settings) ctx.markSettings();
    ops.setChat((s) => {
      const keep = !useTopic && s.topics.find((x) => x.id === selTopic && !x.deletedAt);
      const topics = keep && !m.topics.some((x) => x.id === selTopic) ? [...m.topics, keep] : m.topics;
      const lastAst = m.messages.filter((x) => x.role === "assistant").at(-1)?.id;
      const topicActivities = m.topicActivities ?? { [m.activeTopicId]: { busy: m.live.busy, queuedCount: m.live.queuedCount, lastAssistantMessageId: lastAst } };
      const base: ChatState = { ...s, topics, topicsLoaded: true, topicActivities, projects: m.projects ?? [] };
      if (!useTopic) return base;
      const resetHist = convChanged || (rootRotated && m.activeTopicId === "root");
      return {
        ...base, activeTopicId: m.activeTopicId, conversationLoaded: true, newMessageIds: new Set(), historyBefore: m.historyBefore, live: m.live,
        ...(resetHist ? { historyPage: { topicId: m.activeTopicId, messages: [], hasMore: true }, historyLoading: false } : {}),
        agentTerminal: updateAgentTerminal(convChanged ? null : s.agentTerminal, { topicId: m.activeTopicId, messages: m.messages, live: m.live, tickets: m.tickets }),
        recentMessages: convChanged ? m.messages : reuseUnchangedMessages(s.recentMessages, m.messages),
      };
    });
    ops.setWork((s) => ({
      ...s, cluster, tickets: m.tickets, ticketsLoaded: true, schedulesLoaded: true, ticketSnapshotVersion: s.ticketSnapshotVersion + 1,
      slots: m.slots, envs: m.envs, ...(m.assistantItems !== undefined ? { assistantItems: m.assistantItems } : {}),
      ...(m.expression !== undefined ? { expression: m.expression } : {}), ...(m.settings ? { settings: m.settings } : {}),
    }));
  },
  "hub.topics": (m, ctx) => {
    const { r, ops } = ctx, nextRoot = findRootConversationId(m.topics);
    if (nextRoot !== undefined && r.rootConv !== undefined && nextRoot !== r.rootConv) { r.rootConv = nextRoot; if (r.topic === "root") ctx.resetRoot(nextRoot); }
    else if (nextRoot !== undefined) r.rootConv = nextRoot;
    const active = new Set(m.topics.filter((x) => !x.deletedAt).map((x) => x.id));
    ops.setChat((s) => ({ ...s, topics: m.topics, topicsLoaded: true, topicActivities: Object.fromEntries(Object.entries(s.topicActivities).filter(([id]) => active.has(id))) }));
    ops.setConn({ snapshotError: null });
    if (!active.has(r.topic)) ops.selectTopic("root");
  },
  "hub.messages": (m, ctx) => {
    if (!ctx.acceptsFrame(m.topicId, m.selectionVersion, m.conversationId)) return;
    const { r, ops } = ctx;
    const fresh = new Set(r.changing ? [] : m.messages.filter((x) => !r.seenIds.has(x.id)).map((x) => x.id));
    for (const x of m.messages) r.seenIds.add(x.id);
    r.changing = false;
    const topicId = m.topicId ?? r.topic;
    ops.setChat((s) => ({
      ...s, conversationLoaded: true, historyBefore: m.historyBefore,
      agentTerminal: updateAgentTerminal(s.agentTerminal, { topicId, messages: m.messages }),
      newMessageIds: new Set(m.messages.filter((x) => s.newMessageIds.has(x.id) || fresh.has(x.id)).map((x) => x.id)),
      recentMessages: reuseUnchangedMessages(s.recentMessages, m.messages),
    }));
  },
  "hub.live": (m, ctx) => {
    if (!ctx.acceptsFrame(m.topicId, m.selectionVersion, m.conversationId)) return;
    const { r, ops } = ctx, topicId = m.topicId ?? r.topic;
    const apply = (tid: string, live: P.LiveStreamState) => ops.setChat((s) => ({ ...s, live, agentTerminal: updateAgentTerminal(s.agentTerminal, { topicId: tid, live }) }));
    if (!m.live.busy || typeof requestAnimationFrame !== "function") { ops.cancelLive(); apply(topicId, m.live); }
    else if (r.pendingLive) { r.pendingLive.topicId = topicId; r.pendingLive.live = m.live; }
    else r.pendingLive = { frameId: requestAnimationFrame(() => { const q = r.pendingLive; r.pendingLive = null; if (q && !ctx.isClosed()) apply(q.topicId, q.live); }), topicId, live: m.live };
  },
  "hub.tickets": (m, { r, ops, sock }) => { sock.tickets = m.tickets; applyTickets(ops, r, m.tickets, m.slots); },
  "hub.assistant_items": (m, { r, ops }) => { if (m.assistantRevision >= r.assistantRev) { r.assistantRev = m.assistantRevision; ops.setWork({ assistantItems: m.items }); } },
  "hub.ticket_delta": (m, ctx) => {
    const { sock, ws, r, ops } = ctx;
    if (sock.rev !== undefined && m.ticketRevision <= sock.rev) return;
    if (m.previousRevision !== sock.rev) {
      if (!sock.resyncing) {
        sock.resyncing = true;
        void ops.transmitAck({ type: "state.sync" }, 10_000).catch(() => { if (sock.resyncing && !ctx.isClosed() && r.ws === ws) ctx.disconnect(t("正在重新同步任务", "Reconnecting to sync tasks")); });
      }
      return;
    }
    sock.rev = m.ticketRevision;
    const next = applyTicketBoardDelta(sock.tickets, m);
    if (next !== sock.tickets) { sock.tickets = next; applyTickets(ops, r, next, m.slots); }
    else ops.setWork({ schedulesLoaded: true, slots: m.slots });
  },
  "hub.ticket_detail": (m, { ops }) => ops.setWork((s) => ({
    ...s, inspectError: s.inspectError?.ticketId === m.ticket.id ? null : s.inspectError,
    inspectedTicket: { ticket: m.ticket, transcript: m.transcript, live: m.live, ...(m.subagents?.length ? { subagents: m.subagents } : {}) },
  })),
  "hub.ticket_telemetry": (m, { ops }) => ops.setWork((s) => {
    const cur = s.inspectedTicket, ext = cur?.ticket.externalExecution;
    if (!cur || cur.ticket.id !== m.ticketId || cur.ticket.runEpoch !== m.runEpoch || !ext || (ext.sessionId && m.sessionId && ext.sessionId !== m.sessionId)) return s;
    const externalExecution = { ...ext, ...(m.contextUsage !== undefined ? { contextUsage: m.contextUsage } : {}), ...(m.activeSessionMode !== undefined ? { activeSessionMode: m.activeSessionMode } : {}) };
    return { ...s, inspectedTicket: { ...cur, ticket: { ...cur.ticket, externalExecution } } };
  }),
  "hub.ack": (m, { r, ops, sock }) => {
    if (!sock.versioned && m.action === "topic.select" && m.topicId && m.topicId !== r.topic) ops.sendTopicSelection();
    takeAck(r, m.requestId || m.commandId, (p) => p.action !== "settings.assistant.subscribe")?.resolve({
      deduplicated: m.deduplicated, topicId: m.topicId, conversationId: m.conversationId, ticketId: m.ticketId, itemId: m.itemId, submissionId: m.submissionId, delivery: m.delivery,
    });
    if (m.action === "ticket.inspect" && m.ticketId) ops.setWork((s) => (s.inspectError?.ticketId === m.ticketId ? { ...s, inspectError: null } : s));
  },
  "hub.error": (m, { r, ops }) => {
    if (m.action === "settings.assistant.subscribe") { r.settingsSubErr = m.message; ops.setWork({ settingsAssistantError: m.message }); }
    const pending = takeAck(r, m.requestId || m.commandId);
    pending?.reject(new KuloApiError(m.retryable ? 503 : m.status ?? 400, m.message, m.code));
    if (m.action === "ticket.inspect" && m.ticketId) { ops.setWork({ inspectError: { ticketId: m.ticketId, message: m.message } }); return; }
    if (pending) return;
    if (m.action?.startsWith("settings.assistant.")) { ops.setWork({ settingsAssistantError: m.message }); return; }
    if (m.action === "topic.select" && m.topicId === r.topic && m.topicId !== "root" && m.requestId === `select:${r.selVer}` && MISSING_TOPIC_CODES.has(m.code ?? "")) {
      ops.selectTopic("root"); ops.setConn({ globalError: m.message }); return;
    }
    if (m.action === "state.sync" || (!m.topicId && (!r.topicsLoaded || !r.schedulesLoaded))) ops.setConn({ snapshotError: m.message });
    if (m.topicId) ops.setConn((s) => ({ ...s, topicErrors: { ...s.topicErrors, [m.topicId!]: m.message } }));
    else ops.setConn({ globalError: m.message });
  },
};

function createStableActions(r: Runtime, setConn: (u: SlicePatch<ConnState>) => void, setChat: (u: SlicePatch<ChatState>) => void, setWork: (u: SlicePatch<WorkState>) => void) {
  const field = <S, K extends keyof S>(set: (u: SlicePatch<S>) => void, key: K) =>
    (next: SetStateAction<S[K]>) => set((s) => ({ ...s, [key]: typeof next === "function" ? (next as (c: S[K]) => S[K])(s[key]) : next }));
  const cancelLive = () => { const p = r.pendingLive; if (p) { r.pendingLive = null; if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(p.frameId); } };
  const sendWs = (msg: P.ClientToHubMessage): boolean => {
    if (!r.ws || r.ws !== r.ready || r.ws.readyState !== WebSocket.OPEN) return false;
    try { r.ws.send(JSON.stringify(msg)); return true; } catch { return false; }
  };
  const transmitAck = (msg: P.ClientToHubMessage, timeoutMs = 15_000): Promise<KuloWsAckResult> => {
    if (!r.ws || r.ws.readyState !== WebSocket.OPEN) return Promise.reject(new KuloWsDisconnectedError(t("当前与中枢连接未就绪", "The Hub connection is not ready")));
    const { envelope, trackingKey } = attachTrackingId(msg), ws = r.ws;
    return sendWithAcknowledgement(r.acks, trackingKey, msg.type,
      () => { if (msg.type === "settings.assistant.subscribe") { setWork({ settingsAssistantLoaded: false, settingsAssistantError: null }); r.settingsSubErr = null; } ws.send(JSON.stringify(envelope)); },
      () => {
        if (msg.type !== "settings.assistant.subscribe") { if (isReliableEnvelope(msg)) r.recovery?.(); return new KuloWsDisconnectedError(t("等待服务端接收确认超时", "Timed out waiting for the server to confirm receipt")); }
        const msgText = t("中枢未返回设置对话，请重试；若刚更新 Kulo，请重新启动中枢。", "The Hub did not return the settings chat. Try again; restart the Hub if you just updated Kulo.");
        r.settingsSubErr = msgText; setWork({ settingsAssistantError: msgText });
        return new KuloApiError(408, msgText, "settings_assistant_unavailable");
      }, timeoutMs);
  };
  const bindOutbox = (scope: string) => {
    const existing = r.outbox;
    if (existing && r.outboxScope === scope) return existing;
    if (existing && r.outboxScope !== scope) { setChat({ topicsLoaded: false }); setWork({ schedulesLoaded: false }); }
    existing?.setConnected(false);
    const warn = existing?.getSnapshot().some((x) => x.state !== "accepted")
      ? t("待发内容属于另一个中枢或设备，已保留在原队列中", "Pending content belongs to another Hub or device and has been kept in its original queue") : undefined;
    disposeOutbox(r);
    setConn({ outboxReady: false, outboxRecords: [], deliveryScope: scope, ...(warn ? { globalError: warn } : {}) });
    const next = new ReliableOutbox({
      storage: createIndexedDbOutboxStorage(), scope, ownsStorage: true, transmit: transmitAck,
      isTransient: (e) => e instanceof KuloWsDisconnectedError || (e instanceof KuloApiError && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500)),
      onError: (e) => { if (r.outbox === next) setConn({ outboxReady: false, globalError: errMsg(e, t("无法保存待发内容", "Unable to save pending content")) }); },
    });
    r.outbox = next; r.outboxScope = scope;
    const publish = () => {
      if (r.outbox !== next) return;
      const records = next.getSnapshot();
      const failed = records.find((x) => x.state === "failed" && x.errorCode !== "root_conversation_rotated" && x.envelope.type !== "chat.send" && (x.envelope.type !== "ticket.steer" || x.metadata?.draftKey?.startsWith("answer:")));
      setConn({ outboxRecords: records, outboxReady: next.getError() === undefined, ...(failed?.error ? { globalError: failed.error } : {}) });
    };
    r.outboxUnsub = next.subscribe(publish);
    void next.ready.then(() => { if (r.outbox === next) publish(); }).catch((e: unknown) => { if (r.outbox === next) setConn({ globalError: errMsg(e, t("无法恢复待发内容", "Unable to restore pending content")) }); });
    return next;
  };
  const applyDeliveryIdentity = (identity: Extract<P.HubToClientMessage, { type: "hub.snapshot" }>["deliveryIdentity"], ws: WebSocket, isClosed: () => boolean) => {
    if (!identity) { r.outbox?.setConnected(false); setConn({ globalError: t("请更新中枢以启用可靠消息交付", "Update the Hub to enable reliable message delivery") }); return; }
    if (typeof identity.hubId !== "string" || !identity.hubId || typeof identity.principalId !== "string" || !identity.principalId) throw new Error(t("中枢返回了无效的交付身份", "The Hub returned an invalid delivery identity"));
    const scope = JSON.stringify([window.location.origin, identity.hubId, identity.principalId]);
    deviceInvitationCopies.setScope(scope); providerCatalog.setScope(scope); void providerCatalog.ensure();
    setConn({ deliveryScope: scope });
    try {
      localStorage.setItem(DELIVERY_SCOPE_KEY, scope);
      const outbox = bindOutbox(scope);
      void outbox.ready.then(() => { if (!isClosed() && r.ws === ws && r.outbox === outbox) outbox.setConnected(true); })
        .catch((e: unknown) => setConn({ globalError: errMsg(e, t("无法恢复待发队列", "Unable to restore the pending queue")) }));
    } catch (e) {
      r.outbox?.setConnected(false);
      if (r.outboxScope !== scope) { disposeOutbox(r); setConn({ outboxRecords: [] }); }
      setConn({ outboxReady: false, globalError: e instanceof Error ? t(`无法保存待发队列身份：${e.message}`, `Unable to save the pending queue identity: ${e.message}`) : t("无法保存待发队列身份", "Unable to save the pending queue identity") });
    }
  };
  const readyOutbox = async (expectedScope?: string, mismatchErr = scopeErr) => {
    const outbox = r.outbox;
    if (!outbox) throw new Error(t("请先连接中枢以建立待发队列", "Connect to the Hub first to create a pending queue"));
    await outbox.ready;
    if (r.outbox !== outbox || (expectedScope !== undefined && r.outboxScope !== expectedScope)) throw mismatchErr();
    return outbox;
  };
  const outboxFor = (scope?: string) => { if (scope && scope !== r.outboxScope) throw scopeErr(); return r.outbox; };
  const enqueueWs = async (message: P.ClientToHubMessage, metadata?: ReliableOutboxMetadata, expectedScope?: string) => {
    if (!isReliableEnvelope(message)) throw new Error(t("此操作不支持离线排队", "This action cannot be queued offline"));
    const outbox = await readyOutbox(expectedScope, () => new KuloWsDisconnectedError(t("中枢身份已改变，原草稿已保留", "The Hub identity changed. The original draft has been kept")));
    return outbox.enqueue(withReliableId(message), metadata);
  };
  const waitForQueuedAck = async (record: ReliableOutboxRecord): Promise<KuloWsAckResult> => {
    const outbox = r.outbox;
    if (!outbox || r.outboxScope !== record.scope) throw new KuloWsDisconnectedError(t("待发内容已保留在原中枢队列中", "Pending content has been kept in the original Hub queue"));
    const ack = await outbox.waitForAck(record.id);
    if (record.envelope.type !== "chat.send") {
      try { await outbox.removeAccepted([record.id]); }
      catch (e) { if (r.outbox === outbox) setConn({ globalError: errMsg(e, t("无法清理已确认的发送记录", "Could not clear confirmed send records")) }); }
    }
    return ack;
  };
  const sendWsWithAck = (message: P.ClientToHubMessage, timeoutMs = 15_000): Promise<KuloWsAckResult> => {
    if (!isReliableEnvelope(message)) return transmitAck(message, timeoutMs);
    const supplied = "commandId" in message ? message.commandId : "requestId" in message ? message.requestId : undefined;
    const semantic = !supplied && message.type !== "chat.send" ? `${r.outboxScope}:${deliveryIntentKey(message)}` : undefined;
    if (semantic) {
      const flight = r.flights.get(semantic); if (flight) return flight;
      const now = performance.now();
      for (const [k, v] of r.recentActions) if (v.until <= now) r.recentActions.delete(k);
      const recent = r.recentActions.get(semantic); if (recent) return Promise.resolve(recent.ack);
    }
    const op = (async () => {
      const outbox = await readyOutbox();
      const match = semantic ? outbox.getSnapshot().find((x) => x.state !== "accepted" && deliveryIntentKey(x.envelope) === deliveryIntentKey(message)) : undefined;
      return waitForQueuedAck(match?.state === "failed" ? await outbox.retry(match.id) : match ?? await outbox.enqueue(withReliableId(message)));
    })();
    if (semantic) { r.flights.set(semantic, op); void op.then((ack) => { r.flights.delete(semantic); r.recentActions.set(semantic, { ack, until: performance.now() + 500 }); }, () => r.flights.delete(semantic)); }
    return op;
  };
  const sendTopicSelection = () => sendWs({ type: "topic.select", topicId: r.topic, selectionVersion: r.selVer, requestId: `select:${r.selVer}` });
  const selectTopic = (topicId: string) => {
    if (topicId === r.topic && !r.changing) return;
    cancelLive(); r.topic = topicId; r.conv = undefined; r.selVer++; r.changing = true; r.seenIds = new Set();
    setChat(emptyTopicChat(topicId, false)); writeStored("kulo:active-topic", topicId); sendTopicSelection();
  };
  const refreshSnapshot = async () => {
    setConn({ snapshotError: null });
    try { await transmitAck({ type: "state.sync" }, 10_000); }
    catch (syncErr) {
      const loadFail = t("加载失败，请重试。", "Failed to load. Try again.");
      if (!r.topicsLoaded) {
        try {
          const [topicList, projectList] = await Promise.all([kuloRest.listTopics(), kuloRest.listProjects().catch(() => ({ projects: undefined }))]);
          setChat({ topics: topicList.items, topicsLoaded: true, ...(projectList.projects ? { projects: projectList.projects } : {}) });
          if (r.schedulesLoaded) return;
        } catch (restErr) { setConn({ snapshotError: errMsg(restErr, loadFail) }); return; }
      }
      setConn({ snapshotError: errMsg(syncErr, loadFail) });
    }
  };
  return {
    ops: { setConn, setChat, setWork, cancelLive, selectTopic, sendTopicSelection, bindOutbox, applyDeliveryIdentity, transmitAck },
    public: {
      enqueueWs, waitForQueuedAck, sendWs, sendWsWithAck, selectTopic, refreshSnapshot,
      retryQueuedWs: async (id: string, scope?: string) => { const ob = outboxFor(scope); if (!ob) throw new Error(t("待发队列尚未就绪", "The pending queue is not ready")); return ob.retry(id); },
      removeAcceptedWs: async (ids: string[], scope: string) => { if (scope === r.outboxScope) await r.outbox?.removeAccepted(ids); },
      discardFailedWs: async (id: string, scope?: string) => { await outboxFor(scope)?.remove(id); },
      setTopics: field(setChat, "topics"), setProjects: field(setChat, "projects"), setSettings: field(setWork, "settings"),
      setSettingsAssistantError: field(setWork, "settingsAssistantError"), setInspectedTicket: field(setWork, "inspectedTicket"),
      setShowProcess: (showProcess: boolean) => { setConn({ showProcess }); writeStored("kulo:show-process", showProcess); },
      clearError: () => setConn((s) => { const topicErrors = { ...s.topicErrors }; delete topicErrors[r.topic]; return { ...s, globalError: null, topicErrors }; }),
      clearInspectError: () => setWork({ inspectError: null }),
      subscribeNotification: (fn: (ev: P.MainSessionNotificationEvent) => void) => { r.notify.add(fn); return () => { r.notify.delete(fn); }; },
    },
  };
}

export function useKuloHubConnection() {
  const [conn, setConn] = useSlice(initConn);
  const [chat, setChat] = useSlice(initChat);
  const [work, setWork] = useSlice(initWork);
  useEffect(() => { if (work.settings) void providerCatalog.configure(work.settings); }, [work.settings]);
  const boxRef = useRef<{ r: Runtime; actions: Actions } | null>(null);
  if (!boxRef.current) { const r = createRuntime(chat.activeTopicId); boxRef.current = { r, actions: createStableActions(r, setConn, setChat, setWork) }; }
  const { r, actions } = boxRef.current;
  r.topicsLoaded = chat.topicsLoaded; r.schedulesLoaded = work.schedulesLoaded;

  useEffect(() => {
    const { ops } = actions;
    let closed = false, hasConnected = false, settingsReceived = false, connecting = false;
    let lastCatalogAt = Date.now(), lastReceivedAt = Date.now();
    let retryTimer: ReturnType<typeof setTimeout> | undefined, openingTimer: ReturnType<typeof setTimeout> | undefined;
    let activeSock: WsCtx["sock"] | undefined;
    const cleanups: Array<() => void> = [];
    const listen = (target: EventTarget, event: string, fn: EventListener) => { target.addEventListener(event, fn); cleanups.push(() => target.removeEventListener(event, fn)); };
    const every = (ms: number, fn: () => void) => { const id = setInterval(fn, ms); cleanups.push(() => clearInterval(id)); };

    void providerCatalog.ensure();
    const refreshCatalog = () => {
      if (document.visibilityState !== "visible" || providerCatalog.getSnapshot().refreshing) return;
      const now = Date.now(); if (now - lastCatalogAt < CATALOG_TTL_MS) return;
      lastCatalogAt = now; void providerCatalog.refresh();
    };
    listen(window, "focus", refreshCatalog); listen(document, "visibilitychange", refreshCatalog);
    try {
      const saved = localStorage.getItem(DELIVERY_SCOPE_KEY);
      if (saved) { const id: unknown = JSON.parse(saved); if (Array.isArray(id) && id.length === 3 && id.every((x) => typeof x === "string") && id[0] === window.location.origin) ops.bindOutbox(saved); }
    } catch (e) { ops.setConn({ globalError: e instanceof Error ? t(`无法读取待发队列身份：${e.message}`, `Unable to read the pending queue identity: ${e.message}`) : t("无法读取待发队列身份", "Unable to read the pending queue identity") }); }

    const rejectAllPending = (reason: string) => { const items = Array.from(r.acks.values()); r.acks.clear(); for (const x of items) { clearTimeout(x.timer); x.reject(new KuloWsDisconnectedError(reason)); } };
    const scheduleReconnect = () => { if (!closed && !retryTimer) retryTimer = setTimeout(() => { retryTimer = undefined; void connect(); }, 1500); };
    const resetRoot = (convId: number) => {
      ops.cancelLive(); r.conv = convId; r.rootConv = convId; r.changing = false; r.seenIds = new Set();
      ops.setChat((s) => ({ ...s, ...emptyTopicChat("root", true), agentTerminal: s.agentTerminal?.topicId === "root" ? null : s.agentTerminal }));
    };
    const disconnect = (reason: string) => {
      ops.cancelLive(); const ws = r.ws; r.ws = null; r.ready = null; activeSock = undefined; clearTimeout(openingTimer);
      if (ws) { ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.close(); }
      ops.setConn({ connected: false, subscriptionsReady: false }); ops.setChat({ conversationLoaded: false });
      ops.setWork({ ticketsLoaded: false, settingsAssistantLoaded: false }); r.outbox?.setConnected(false);
      rejectAllPending(reason); scheduleReconnect();
    };
    r.recovery = () => disconnect(t("等待中枢确认超时，正在重新连接", "Timed out waiting for Hub confirmation. Reconnecting"));
    const settingsFallback = setTimeout(() => { if (!closed && !settingsReceived) void kuloRest.getSettings().then((s) => ops.setWork((c) => ({ ...c, settings: c.settings ?? s }))).catch(() => {}); }, SETTINGS_FALLBACK_MS);
    const markSettings = () => { settingsReceived = true; clearTimeout(settingsFallback); };

    const connect = async () => {
      if (closed || connecting || r.ws) return;
      if (!navigator.onLine) { scheduleReconnect(); return; }
      connecting = true;
      try { await ensureMediaSession(true); }
      catch (e) { connecting = false; if (!closed) { ops.setConn({ globalError: errMsg(e, t("媒体连接未就绪", "The media connection is not ready")) }); scheduleReconnect(); } return; }
      connecting = false; if (closed) return;
      const proto = window.location.protocol === "https:" ? "wss" : "ws", token = getAuthTokenFromUrl(), initVer = r.selVer;
      const params = new URLSearchParams({ ticketDeltas: "1", selectionVersion: String(initVer), ...(token ? { token } : {}), ...(r.topic ? { topic: r.topic } : {}) });
      const ws = new WebSocket(`${proto}://${window.location.host}/ws/client?${params}`);
      const sock: WsCtx["sock"] = { versioned: false, ping: false, tickets: [], resyncing: false };
      r.ws = ws; activeSock = sock;
      openingTimer = setTimeout(() => { if (r.ws === ws) disconnect(t("连接中枢超时，正在重试", "The Hub connection timed out. Retrying")); }, 10_000);
      const acceptsFrame = (topicId?: string, version?: number, convId?: number) => {
        const res = evaluateTopicConversationFrame({ frameTopicId: topicId, frameVersion: version, frameConversationId: convId, activeTopicId: r.topic, activeConversationId: r.conv, selectionVersion: r.selVer, versionedSelections: sock.versioned, changingTopic: r.changing });
        if (res.rotatedTo !== undefined) resetRoot(res.rotatedTo);
        else if (res.accept && convId !== undefined && r.conv === undefined) r.conv = convId;
        return res.accept;
      };
      const ctx: WsCtx = { ws, r, ops, isClosed: () => closed, initVer, sock, resetRoot, acceptsFrame, disconnect, markSettings };
      ws.onopen = () => {
        if (closed || r.ws !== ws) return;
        if (hasConnected) { lastCatalogAt = Date.now(); void providerCatalog.refresh(); }
        hasConnected = true; lastReceivedAt = Date.now(); clearTimeout(openingTimer);
        ops.setConn({ connected: true, globalError: null, snapshotError: null });
      };
      ws.onmessage = (ev) => {
        if (closed || r.ws !== ws) return;
        lastReceivedAt = Date.now();
        try { const msg = JSON.parse(String(ev.data)) as IncomingMsg; (WS_EVENT_HANDLERS[msg.type] as ((m: IncomingMsg, c: WsCtx) => void) | undefined)?.(msg, ctx); }
        catch (e) { ops.setConn({ globalError: errMsg(e, t("中枢消息无效", "Invalid Hub message")) }); }
      };
      ws.onclose = () => { if (!closed && r.ws === ws) disconnect(t("发送过程中连接中断", "The connection was interrupted while sending")); };
    };

    void connect();
    listen(window, "online", () => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; } void connect(); });
    listen(window, "offline", () => disconnect(t("网络已断开，待发内容已保留", "The network disconnected. Pending content has been kept")));
    every(20_000, () => {
      const ws = r.ws, idle = Date.now() - lastReceivedAt;
      if (ws?.readyState !== WebSocket.OPEN || idle < 20_000) return;
      if (r.ready !== ws) { if (idle >= 30_000) disconnect(t("等待中枢会话超时，正在重新连接", "Timed out waiting for the Hub session. Reconnecting")); return; }
      void ops.transmitAck({ type: activeSock?.ping ? "client.ping" : "state.sync" }, 10_000).catch(() => { if (!closed && r.ws === ws) disconnect(t("中枢连接无响应，正在重新连接", "The Hub connection is unresponsive. Reconnecting")); });
    });
    every(60_000, () => { void ensureMediaSession().catch((e: unknown) => { if (!closed) ops.setConn({ globalError: errMsg(e, t("媒体连接已过期", "The media connection has expired")) }); }); });

    return () => {
      closed = true; ops.cancelLive(); clearTimeout(retryTimer); clearTimeout(openingTimer); clearTimeout(settingsFallback); r.recovery = undefined;
      cleanups.forEach((fn) => fn()); disposeOutbox(r); rejectAllPending(t("组件已卸载", "The component was unmounted"));
      const ws = r.ws; r.ws = null; r.ready = null; if (ws) { ws.onclose = null; ws.close(); }
    };
  }, [actions, r]);

  const hasHist = chat.historyPage.topicId === chat.activeTopicId && chat.historyPage.messages.length > 0;
  const hMsgs = chat.historyPage.messages;
  const messages = !hasHist ? chat.recentMessages
    : (r.mergedHistory?.history === hMsgs && r.mergedHistory.recent === chat.recentMessages
      ? r.mergedHistory.merged
      : (r.mergedHistory = { history: hMsgs, recent: chat.recentMessages, merged: mergeChatHistory(hMsgs, chat.recentMessages) }).merged);
  const canLoadHistory = hasHist ? chat.historyPage.hasMore : chat.historyBefore !== undefined;
  const loadEarlierMessages = async () => {
    const before = hasHist ? chat.historyPage.beforeEntryId : chat.historyBefore;
    if (chat.historyLoading || before === undefined) return;
    const topicId = chat.activeTopicId, convId = r.conv, sel = r.selVer, sock = r.ws;
    setChat({ historyLoading: true });
    try {
      const page = await kuloRest.getTopicHistory(topicId, before);
      if (r.topic !== topicId || r.conv !== convId || r.selVer !== sel || r.ws !== sock) return;
      if (page.conversationId !== undefined && convId !== undefined && page.conversationId !== convId) return;
      setChat((s) => ({ ...s, historyPage: { ...page, topicId, messages: mergeChatHistory(page.messages, s.historyPage.topicId === topicId ? s.historyPage.messages : []) } }));
    } finally { if (r.selVer === sel && r.conv === convId) setChat({ historyLoading: false }); }
  };
  const { topicErrors, globalError, ...connPub } = conn;
  const { recentMessages: _rm, historyBefore: _hb, historyPage: _hp, agentTerminal, ...chatPub } = chat;
  return {
    ...connPub, ...chatPub, ...work, ...actions.public, messages, canLoadHistory, loadEarlierMessages,
    terminalEntries: agentTerminal?.topicId === chat.activeTopicId ? agentTerminal.entries : EMPTY_TERMINAL,
    lastError: topicErrors[chat.activeTopicId] ?? globalError,
  };
}
