/** Typed REST + Multi-Topic WebSocket client for KuloHub. */
import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type * as P from "@kulo/protocol";
import { advanceThreadProjection, emptyThreadProjection, threadPageItems } from "@kulo/protocol";
import { translate as t } from "./kulo-i18n";
import {
  buildOfflineThreadProjection, deliveryScopeForIdentity, fetchOfflineCacheSnapshot, TopicMemoryCache,
} from "./features/chat/offline-cache-client";
import { checkQueuedProjectBinding, queuedProjectBinding, type ChatRoutes } from "./features/chat/project-delivery";
import {
  bindSendAliases, outboxSubmissions, createIndexedDbOutboxStorage, deliveryIntentKey, isReliableEnvelope, mergeChatHistory,
  ReliableOutbox, sendWithAcknowledgement, withReliableId,
  type PendingWsAcknowledgement, type ReliableOutboxMetadata, type ReliableOutboxRecord,
} from "./features/chat/reliable-outbox";
import { deviceInvitationCopies } from "./features/chat/use-chat-submission";
import type { AgentTerminalState } from "./features/topics/agent-terminal-state";
import { evaluateTopicConversationFrame } from "./features/shell/root-rotation";
import {
  ensureMediaSession, getAuthTokenFromUrl, KuloApiError, kuloRest,
  providerCatalog, type ChatHistoryPage,
} from "./kulo-api-rest";
import { dispatchHubWsMessage, installThreadDecision, type IncomingHubMsg, type SockState } from "./kulo-api-ws";

export {
  apiRequest, ensureMediaSession, getAuthTokenFromUrl, KuloApiError, kuloRest, providerCatalog,
  resolveAssetUrl, rest, type ApiRequestOptions, type AssistantWorkspaceView,
  type ChatHistoryPage, type MediaSession, type TicketDeliverable,
} from "./kulo-api-rest";

const EMPTY_LIVE: P.LiveStreamState = { busy: false, activeTools: [], queuedCount: 0 };
const EMPTY_TERMINAL: AgentTerminalState["entries"] = [];
const SCOPE_KEY = "kulo:delivery-scope";
const CMD_TYPES = new Set<P.ClientToHubMessage["type"]>(["ticket.steer", "ticket.retry", "ticket.stop", "ticket.close", "schedule.stop", "schedule.delete", "assistant.item_action"]);
export const EMPTY_SETTINGS_ASSISTANT: P.SettingsAssistantSnapshot = { topicId: null, messages: [], live: EMPTY_LIVE, actions: [], conversations: [] };
export type TicketDetailSnapshot = Omit<Extract<P.HubToClientMessage, { type: "hub.ticket_detail" }>, "type">;
export interface KuloWsAckResult { deduplicated?: boolean; topicId?: string; conversationId?: number; ticketId?: string; itemId?: string; submissionId?: number; delivery?: "queued" | "accepted" }
export class KuloWsDisconnectedError extends Error {
  readonly isDisconnect = true;
  constructor(message = t("与中枢的实时连接已中断", "The real-time connection to the Hub was interrupted")) {
    super(message);
    this.name = "KuloWsDisconnectedError";
  }
}

export const errMsg = (e: unknown, zh: string, en: string) => (e instanceof Error ? e.message : t(zh, en));
export const readStored = <T>(k: string, fb: T): T => {
  try {
    const r = localStorage.getItem(k);
    return r !== null ? (JSON.parse(r) as T) : fb;
  } catch { return fb; }
};
export const writeStored = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch { /* ignore */ }
};
const scopeErr = () => new KuloWsDisconnectedError(t("中枢身份已改变，待发内容保留在原队列中", "The Hub identity changed. Pending content has been kept in its original queue"));

function attachTrackingId(msg: P.ClientToHubMessage) {
  const isCmd = CMD_TYPES.has(msg.type);
  const field = isCmd ? "commandId" : "requestId";
  const raw = field in msg ? (msg as Record<string, unknown>)[field] : undefined;
  const trackingKey = typeof raw === "string" && raw.trim()
    ? raw.trim() : `${isCmd ? "cmd" : "req"}:${msg.type}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
  return { envelope: { ...msg, [field]: trackingKey } as P.ClientToHubMessage, trackingKey };
}

const emptyTopicChat = (topicId: string, loaded: boolean) => ({
  activeTopicId: topicId, conversationLoaded: loaded, offlineCacheLoaded: false, newMessageIds: new Set<number>(),
  historyBefore: undefined as number | undefined, historyLoading: false,
  historyPage: { topicId, messages: [] as P.ChatDisplayItem[], hasMore: true } as ChatHistoryPage & { topicId: string },
  recentMessages: [] as P.ChatDisplayItem[], live: EMPTY_LIVE,
});
const initHubState = () => ({
  connected: false, subscriptionsReady: false, targetedRetry: false, deliveryScope: undefined as string | undefined,
  outboxReady: false, outboxRecords: [] as readonly ReliableOutboxRecord[], snapshotError: null as string | null,
  topicErrors: {} as Record<string, string>, globalError: null as string | null,
  showProcess: readStored<boolean>("kulo:show-process", false),
  ...emptyTopicChat(readStored<string>("kulo:active-topic", "root"), false),
  topics: [] as P.TopicSummary[], topicsLoaded: false, topicActivities: {} as Record<string, P.TopicActivity>,
  topicReadAt: undefined as Record<string, number> | undefined, topicReadHubId: undefined as string | undefined,
  projects: [] as P.ProjectView[], agentTerminal: null as AgentTerminalState | null,
  tickets: [] as P.TicketCardView[], assistantItems: [] as P.AssistantItemView[],
  ticketsLoaded: false, schedulesLoaded: false, ticketSnapshotVersion: 0,
  slots: { used: 0, max: 3, queuedCount: 0 } as P.SlotSummary, envs: [] as P.EnvNodeDescriptor[],
  cluster: null as P.ClusterClientSummary | null, expression: null as P.AgentExpressionState | null,
  settings: null as P.KuloSettingsView | null, settingsLoadFailed: false, settingsAssistant: EMPTY_SETTINGS_ASSISTANT,
  settingsAssistantLoaded: false, settingsAssistantError: null as string | null,
  capabilitiesUpdateVersion: 0, voiceSnapshot: undefined as P.VoiceSnapshot | undefined,
  inspectedTicket: null as TicketDetailSnapshot | null, inspectError: null as { ticketId: string; message: string } | null,
});
export type HubState = ReturnType<typeof initHubState>;
export type PatchHubState = (u: Partial<HubState> | ((prev: HubState) => HubState)) => void;

const createRuntime = (topic: string) => ({
  ws: null as WebSocket | null, ready: null as WebSocket | null, targetedRetry: false, topic,
  thread: undefined as P.ThreadProjection | undefined,
  conv: undefined as number | undefined, rootConv: undefined as number | undefined,
  selVer: 0, changing: false, seenIds: new Set<number>(),
  pendingLive: null as { frameId: number; topicId: string; live: P.LiveStreamState } | null,
  assistantRev: -1, clusterKey: null as string | null, settingsSubErr: null as string | null,
  topicsLoaded: false, schedulesLoaded: false,
  notify: new Set<(ev: P.MainSessionNotificationEvent) => void>(),
  acks: new Map<string, PendingWsAcknowledgement<KuloWsAckResult>>(),
  outbox: null as ReliableOutbox | null, outboxScope: undefined as string | undefined,
  outboxUnsub: undefined as (() => void) | undefined, recovery: undefined as (() => void) | undefined,
  flights: new Map<string, Promise<KuloWsAckResult>>(),
  recentActions: new Map<string, { until: number; ack: KuloWsAckResult }>(),
  mergedHistory: null as { history: P.ChatDisplayItem[]; recent: P.ChatDisplayItem[]; merged: P.ChatDisplayItem[] } | null,
  topicCache: new TopicMemoryCache(),
  offlineHydrated: false,
  hydrateOffline: undefined as ((topicId: string, expectedSelVer: number) => Promise<void>) | undefined,
});
export type HubRuntime = ReturnType<typeof createRuntime>;
export type HubOps = ReturnType<typeof createStableActions>["ops"];

function disposeOutbox(r: HubRuntime): void {
  r.outboxUnsub?.();
  r.outbox?.dispose();
  Object.assign(r, { outboxUnsub: undefined, outbox: null, outboxScope: undefined });
}
function closeSocket(ws: WebSocket | null): void {
  if (!ws) return;
  Object.assign(ws, { onopen: null, onmessage: null, onclose: null });
  ws.close();
}

type CurrentChatRoutes = ChatRoutes & Pick<HubState, "connected" | "subscriptionsReady" | "ticketsLoaded" | "topicReadAt" | "topicActivities">;
function createStableActions(r: HubRuntime, patch: PatchHubState, readChatRoutes: () => CurrentChatRoutes) {
  const field = <K extends keyof HubState>(key: K) => (next: SetStateAction<HubState[K]>) =>
    patch((s) => ({ ...s, [key]: typeof next === "function" ? (next as (c: HubState[K]) => HubState[K])(s[key]) : next }));
  const cancelLive = () => {
    const p = r.pendingLive;
    if (!p) return;
    r.pendingLive = null;
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(p.frameId);
  };
  // A previous Hub may silently ignore retryOf and instead retry the latest question.
  // Require support from this exact socket, including after reconnects or failover.
  const matchesRetry = (msg: P.ClientToHubMessage) => msg.type !== "chat.retry" || !("retryOf" in msg) ||
    (!!msg.retryOf && !!msg.requestId && !!msg.expectedConversationId && msg.expectedWorkspaceTurnId === undefined &&
      r.ws === r.ready && r.targetedRetry && !r.changing && r.topic === msg.topicId && r.conv === msg.expectedConversationId);
  const sendWs = (msg: P.ClientToHubMessage): boolean => {
    if (!matchesRetry(msg)) return false;
    if (!r.ws || r.ws !== r.ready || r.ws.readyState !== WebSocket.OPEN) return false;
    try {
      r.ws.send(JSON.stringify(msg));
      return true;
    } catch { return false; }
  };
  const transmitAck = (msg: P.ClientToHubMessage, timeoutMs = 15_000): Promise<KuloWsAckResult> => {
    if (!matchesRetry(msg)) {
      return Promise.reject(new KuloWsDisconnectedError(t("当前连接无法继续这条回复。请刷新对话后重试。", "This connection cannot resume the reply. Refresh the conversation and try again.")));
    }
    if (!r.ws || r.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new KuloWsDisconnectedError(t("当前与中枢连接未就绪", "The Hub connection is not ready")));
    }
    const { envelope, trackingKey } = attachTrackingId(msg);
    const ws = r.ws;
    return sendWithAcknowledgement(r.acks, trackingKey, msg.type, () => {
      if (msg.type === "settings.assistant.subscribe") {
        r.settingsSubErr = null;
        patch({ settingsAssistantLoaded: false, settingsAssistantError: null });
      }
      ws.send(JSON.stringify(envelope));
    }, () => {
      if (msg.type !== "settings.assistant.subscribe") {
        if (isReliableEnvelope(msg)) r.recovery?.();
        return new KuloWsDisconnectedError(t("等待服务端接收确认超时", "Timed out waiting for the server to confirm receipt"));
      }
      const text = t("中枢未返回设置对话，请重试；若刚更新 Kulo，请重新启动中枢。", "The Hub did not return the settings chat. Try again; restart the Hub if you just updated Kulo.");
      r.settingsSubErr = text;
      patch({ settingsAssistantError: text });
      return new KuloApiError(408, text, "settings_assistant_unavailable");
    }, timeoutMs);
  };
  const bindOutbox = (scope: string) => {
    const cur = r.outbox;
    if (cur && r.outboxScope === scope) return cur;
    const switched = Boolean(cur && r.outboxScope !== scope);
    cur?.setConnected(false);
    const warn = cur?.getSnapshot().some((x) => x.state !== "accepted")
      ? t("待发内容属于另一个中枢或设备，已保留在原队列中", "Pending content belongs to another Hub or device and has been kept in its original queue") : undefined;
    disposeOutbox(r);
    patch({
      ...(switched ? { topicsLoaded: false, schedulesLoaded: false } : {}),
      outboxReady: false, outboxRecords: [], deliveryScope: scope, ...(warn ? { globalError: warn } : {}),
    });
    const next = new ReliableOutbox({
      storage: createIndexedDbOutboxStorage(), scope, ownsStorage: true,
      transmit: (msg, binding) => {
        checkQueuedProjectBinding(readChatRoutes(), msg, binding);
        return transmitAck(msg);
      },
      isTransient: (e) => e instanceof KuloWsDisconnectedError || (e instanceof KuloApiError && (e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500)),
      onError: (e) => void (r.outbox === next && patch({ outboxReady: false, globalError: errMsg(e, "无法保存待发内容", "Unable to save pending content") })),
    });
    Object.assign(r, { outbox: next, outboxScope: scope });
    const publish = () => {
      if (r.outbox !== next) return;
      const recs = next.getSnapshot();
      const failed = recs.find((x) => x.state === "failed" && x.errorCode !== "root_conversation_rotated" && x.envelope.type !== "chat.send" && (x.envelope.type !== "ticket.steer" || x.metadata?.draftKey?.startsWith("answer:")));
      const aliases = outboxSubmissions(recs).filter(p => p.topicId === r.topic &&
        (p.conversationId === undefined || p.conversationId === r.conv));
      patch(s => ({
        ...s, outboxRecords: recs, outboxReady: next.getError() === undefined,
        recentMessages: aliases.length ? bindSendAliases(s.recentMessages, [], aliases) : s.recentMessages,
        ...(failed?.error ? { globalError: failed.error } : {}),
      }));
    };
    r.outboxUnsub = next.subscribe(publish);
    void next.ready.then(() => void (r.outbox === next && publish()))
      .catch((e: unknown) => void (r.outbox === next && patch({ globalError: errMsg(e, "无法恢复待发内容", "Unable to restore pending content") })));
    return next;
  };
  const applyDeliveryIdentity = (
    id: Extract<P.HubToClientMessage, { type: "hub.snapshot" }>["deliveryIdentity"], ws: WebSocket, isClosed: () => boolean,
  ) => {
    if (!id) {
      r.outbox?.setConnected(false);
      return patch({ globalError: t("请更新中枢以启用可靠消息交付", "Update the Hub to enable reliable message delivery") });
    }
    if (typeof id.hubId !== "string" || !id.hubId || typeof id.principalId !== "string" || !id.principalId) {
      throw new Error(t("中枢返回了无效的交付身份", "The Hub returned an invalid delivery identity"));
    }
    // A restored snapshot may reuse old conversation ids. Never replay pending
    // messages from the replaced database into that new conversation history.
    const scope = deliveryScopeForIdentity(id);
    r.topicCache.setScope(scope);
    deviceInvitationCopies.setScope(scope);
    providerCatalog.setScope(scope);
    void providerCatalog.ensure();
    patch({ deliveryScope: scope });
    try {
      localStorage.setItem(SCOPE_KEY, scope);
      const ob = bindOutbox(scope);
      void ob.ready.then(() => void (!isClosed() && r.ws === ws && r.outbox === ob && ob.setConnected(true)))
        .catch((e: unknown) => patch({ globalError: errMsg(e, "无法恢复待发队列", "Unable to restore the pending queue") }));
    } catch (e) {
      r.outbox?.setConnected(false);
      if (r.outboxScope !== scope) {
        disposeOutbox(r);
        patch({ outboxRecords: [] });
      }
      const m = e instanceof Error ? `: ${e.message}` : "";
      patch({ outboxReady: false, globalError: t(`无法保存待发队列身份${m}`, `Unable to save the pending queue identity${m}`) });
    }
  };
  const readyOutbox = async (expectedScope?: string, mismatchErr = scopeErr) => {
    const ob = r.outbox;
    if (!ob) throw new Error(t("请先连接中枢以建立待发队列", "Connect to the Hub first to create a pending queue"));
    await ob.ready;
    if (r.outbox !== ob || (expectedScope !== undefined && r.outboxScope !== expectedScope)) throw mismatchErr();
    return ob;
  };
  const outboxFor = (scope?: string) => {
    if (scope && scope !== r.outboxScope) throw scopeErr();
    return r.outbox;
  };
  const enqueueWs = async (message: P.ClientToHubMessage, metadata?: ReliableOutboxMetadata, expectedScope?: string) => {
    if (!isReliableEnvelope(message)) throw new Error(t("此操作不支持离线排队", "This action cannot be queued offline"));
    const projectBinding = queuedProjectBinding(readChatRoutes(), message);
    const ob = await readyOutbox(expectedScope, () => new KuloWsDisconnectedError(t("中枢身份已改变，原草稿已保留", "The Hub identity changed. The original draft has been kept")));
    return ob.enqueue(withReliableId(message), projectBinding === undefined ? metadata : { ...metadata, projectBinding });
  };
  const waitForQueuedAck = async (rec: ReliableOutboxRecord): Promise<KuloWsAckResult> => {
    const ob = r.outbox;
    if (!ob || r.outboxScope !== rec.scope) throw new KuloWsDisconnectedError(t("待发内容已保留在原中枢队列中", "Pending content has been kept in the original Hub queue"));
    const ack = await ob.waitForAck(rec.id);
    if (rec.envelope.type !== "chat.send") {
      try {
        await ob.removeAccepted([rec.id]);
      } catch (e) {
        if (r.outbox === ob) patch({ globalError: errMsg(e, "无法清理已确认的发送记录", "Could not clear confirmed send records") });
      }
    }
    return ack;
  };
  const sendWsWithAck = (msg: P.ClientToHubMessage, timeoutMs = 15_000): Promise<KuloWsAckResult> => {
    if (!isReliableEnvelope(msg)) return transmitAck(msg, timeoutMs);
    const supplied = "commandId" in msg ? msg.commandId : "requestId" in msg ? msg.requestId : undefined;
    const semantic = !supplied && msg.type !== "chat.send" ? `${r.outboxScope}:${deliveryIntentKey(msg)}` : undefined;
    if (semantic) {
      const flight = r.flights.get(semantic);
      if (flight) return flight;
      const now = performance.now();
      for (const [k, v] of r.recentActions) if (v.until <= now) r.recentActions.delete(k);
      const recent = r.recentActions.get(semantic);
      if (recent) return Promise.resolve(recent.ack);
    }
    const op = (async () => {
      const projectBinding = queuedProjectBinding(readChatRoutes(), msg);
      const ob = await readyOutbox();
      const match = semantic ? ob.getSnapshot().find((x) => x.state !== "accepted" && deliveryIntentKey(x.envelope) === deliveryIntentKey(msg)) : undefined;
      return waitForQueuedAck(match?.state === "failed" ? await ob.retry(match.id) : match ?? await ob.enqueue(withReliableId(msg), projectBinding === undefined ? undefined : { projectBinding }));
    })();
    if (semantic) {
      r.flights.set(semantic, op);
      void op.then((ack) => {
        r.flights.delete(semantic);
        r.recentActions.set(semantic, { ack, until: performance.now() + 500 });
      }, () => r.flights.delete(semantic));
    }
    return op;
  };
  const sendTopicSelection = () => sendWs({ type: "topic.select", topicId: r.topic, selectionVersion: r.selVer, requestId: `select:${r.selVer}` });
  const selectTopic = (topicId: string) => {
    if (topicId === r.topic && !r.changing) return;
    const prevTopic = r.topic, prevConv = r.conv, prevThread = r.thread;
    patch((s) => {
      if (s.deliveryScope && s.activeTopicId === prevTopic && (s.recentMessages.length > 0 || s.historyPage.messages.length > 0)) {
        r.topicCache.setScope(s.deliveryScope);
        r.topicCache.save({
          topicId: prevTopic, conversationId: prevConv, recentMessages: s.recentMessages,
          historyBefore: s.historyBefore, historyPage: s.historyPage, projection: prevThread,
        });
      }
      return s;
    });
    cancelLive();
    const nextSelVer = r.selVer + 1;
    const wsOpen = Boolean(r.ws && r.ws.readyState === WebSocket.OPEN);
    Object.assign(r, { topic: topicId, conv: undefined, selVer: nextSelVer, changing: true, seenIds: new Set<number>() });
    if (r.thread) r.thread = {
      ...emptyThreadProjection({ ...r.thread.scope, topicId, conversationId: 0 }), retiredEpochs: r.thread.retiredEpochs,
    };
    writeStored("kulo:active-topic", topicId);
    if (!wsOpen) {
      const mem = r.topicCache.get(topicId);
      if (mem) {
        r.conv = mem.conversationId;
        if (mem.projection) r.thread = mem.projection;
        r.offlineHydrated = true;
        r.changing = false;
        patch({
          ...emptyTopicChat(topicId, false), offlineCacheLoaded: true,
          recentMessages: mem.recentMessages, historyBefore: mem.historyBefore, historyPage: mem.historyPage,
        });
        return;
      }
      patch(emptyTopicChat(topicId, false));
      void r.hydrateOffline?.(topicId, nextSelVer);
      return;
    }
    patch(emptyTopicChat(topicId, false));
    sendTopicSelection();
  };
  const refreshSnapshot = async () => {
    patch({ snapshotError: null });
    try {
      await transmitAck({ type: "state.sync" }, 10_000);
    } catch (syncErr) {
      if (!r.topicsLoaded) {
        try {
          const [tl, pl] = await Promise.all([kuloRest.listTopics(), kuloRest.listProjects().catch(() => ({ projects: undefined }))]);
          patch({ topics: tl.items, topicsLoaded: true, ...(pl.projects ? { projects: pl.projects } : {}) });
          if (r.schedulesLoaded) return;
        } catch (restErr) {
          return patch({ snapshotError: errMsg(restErr, "加载失败，请重试。", "Failed to load. Try again.") });
        }
      }
      patch({ snapshotError: errMsg(syncErr, "加载失败，请重试。", "Failed to load. Try again.") });
    }
  };
  return {
    ops: { patch, cancelLive, selectTopic, sendTopicSelection, bindOutbox, applyDeliveryIdentity, transmitAck },
    public: {
      enqueueWs, waitForQueuedAck, sendWs, sendWsWithAck, selectTopic, refreshSnapshot, readChatRoutes,
      retryQueuedWs: async (id: string, scope?: string) => {
        const ob = outboxFor(scope);
        if (!ob) throw new Error(t("待发队列尚未就绪", "The pending queue is not ready"));
        return ob.retry(id);
      },
      removeAcceptedWs: async (records: ReliableOutboxRecord[], scope: string) => void (scope === r.outboxScope && await r.outbox?.consumeEchoes(records)),
      discardFailedWs: async (id: string, scope?: string, sequence?: number) => void (await outboxFor(scope)?.remove(id, sequence)),
      setTopics: field("topics"), setProjects: field("projects"), setSettings: field("settings"),
      setSettingsAssistantError: field("settingsAssistantError"), setInspectedTicket: field("inspectedTicket"),
      setShowProcess: (showProcess: boolean) => {
        patch({ showProcess });
        writeStored("kulo:show-process", showProcess);
      },
      clearError: () => patch((s) => {
        if (s.globalError === null && !(r.topic in s.topicErrors)) return s;
        const topicErrors = { ...s.topicErrors };
        delete topicErrors[r.topic];
        return { ...s, globalError: null, topicErrors };
      }),
      clearInspectError: () => patch({ inspectError: null }),
      subscribeNotification: (fn: (ev: P.MainSessionNotificationEvent) => void) => {
        r.notify.add(fn);
        return () => void r.notify.delete(fn);
      },
    },
  };
}

export function currentThreadPage(page: P.ThreadProjectionFields, thread?: P.ThreadProjection): boolean {
  return (page.streamEpoch ?? "") === (thread?.scope.streamEpoch ?? "") &&
    (page.privacyRevision ?? 0) === (thread?.version.privacyRevision ?? 0);
}

export function useKuloHubConnection() {
  const [state, setState] = useState(initHubState);
  // Reconnect can drain IndexedDB before React renders the new snapshot. Publish each
  // incoming change synchronously so the send gate always sees the latest grants.
  const latest = useRef(state);
  const patch = useCallback<PatchHubState>((u) => {
    const prev = latest.current;
    latest.current = typeof u === "function" ? u(prev) : { ...prev, ...u };
    setState(latest.current);
  }, []);
  useEffect(() => void (state.settings && providerCatalog.configure(state.settings)), [state.settings]);
  const boxRef = useRef<{ r: HubRuntime; actions: ReturnType<typeof createStableActions> } | null>(null);
  if (!boxRef.current) {
    const r = createRuntime(state.activeTopicId);
    boxRef.current = { r, actions: createStableActions(r, patch, () => latest.current) };
  }
  const { r, actions } = boxRef.current;
  Object.assign(r, { topicsLoaded: state.topicsLoaded, schedulesLoaded: state.schedulesLoaded });

  useEffect(() => {
    const { ops } = actions;
    const lc = {
      closed: false, connectedOnce: false, gotSettings: false, connecting: false,
      lastCatalogAt: Date.now(), lastReceivedAt: Date.now(),
      retry: undefined as ReturnType<typeof setTimeout> | undefined,
      opening: undefined as ReturnType<typeof setTimeout> | undefined,
      sock: undefined as SockState | undefined,
    };
    const cleanups: Array<() => void> = [];
    const listen = (target: EventTarget, ev: string, fn: EventListener) => {
      target.addEventListener(ev, fn);
      cleanups.push(() => target.removeEventListener(ev, fn));
    };
    const every = (ms: number, fn: () => void) => {
      const id = setInterval(fn, ms);
      cleanups.push(() => clearInterval(id));
    };

    void providerCatalog.ensure();
    const refreshCatalog = () => {
      const now = Date.now();
      if (document.visibilityState !== "visible" || providerCatalog.getSnapshot().refreshing || now - lc.lastCatalogAt < 30_000) return;
      lc.lastCatalogAt = now;
      void providerCatalog.refresh();
    };
    listen(window, "focus", refreshCatalog);
    listen(document, "visibilitychange", refreshCatalog);
    try {
      const saved = localStorage.getItem(SCOPE_KEY), id: unknown = saved ? JSON.parse(saved) : null;
      if (saved && Array.isArray(id) && (id.length === 3 || id.length === 4) && id.every((x) => typeof x === "string") && id[0] === window.location.origin) ops.bindOutbox(saved);
    } catch (e) {
      ops.patch({ globalError: e instanceof Error ? t(`无法读取待发队列身份：${e.message}`, `Unable to read the pending queue identity: ${e.message}`) : t("无法读取待发队列身份", "Unable to read the pending queue identity") });
    }

    const rejectAllPending = (reason: string) => {
      const items = [...r.acks.values()];
      r.acks.clear();
      for (const x of items) {
        clearTimeout(x.timer);
        x.reject(new KuloWsDisconnectedError(reason));
      }
    };
    const scheduleReconnect = () => {
      if (lc.closed || lc.retry) return;
      lc.retry = setTimeout(() => {
        lc.retry = undefined;
        void connect();
      }, 1500);
    };
    const resetRoot = (convId: number) => {
      ops.cancelLive();
      r.topicCache.remove("root");
      Object.assign(r, { conv: convId, rootConv: convId, changing: false, seenIds: new Set<number>() });
      ops.patch((s) => ({ ...s, ...emptyTopicChat("root", true), agentTerminal: s.agentTerminal?.topicId === "root" ? null : s.agentTerminal }));
    };
    let offlineCtrl: AbortController | undefined;
    const hydrateOffline = async (topicId: string, expectedSelVer: number) => {
      if (lc.closed || r.ready !== null || r.selVer !== expectedSelVer || r.topic !== topicId) return;
      offlineCtrl?.abort();
      const ctrl = (offlineCtrl = new AbortController());
      const snap = await fetchOfflineCacheSnapshot(topicId, ctrl.signal);
      if (!snap || ctrl.signal.aborted || lc.closed || r.ready !== null || r.selVer !== expectedSelVer || r.topic !== topicId) return;
      const scope = deliveryScopeForIdentity(snap.deliveryIdentity);
      r.topicCache.setScope(scope);
      try {
        localStorage.setItem(SCOPE_KEY, scope);
        ops.bindOutbox(scope);
      } catch { /* ignore storage errors while hydrating offline */ }
      const resolvedTopic = snap.activeTopicId;
      const nextProj = buildOfflineThreadProjection(snap, r.thread?.retiredEpochs);
      if (snap.activeConversationId !== undefined) r.conv = snap.activeConversationId;
      if (nextProj) r.thread = nextProj;
      r.offlineHydrated = true;
      r.changing = false;
      const id = snap.deliveryIdentity;
      const topicReadHubId = id.generation ? JSON.stringify([id.hubId, id.generation]) : id.hubId;
      ops.patch((s) => {
        if (s.connected || s.subscriptionsReady) return s;
        const keepExistingRows = s.activeTopicId === resolvedTopic && s.recentMessages.length > 0;
        const recentMessages = keepExistingRows ? s.recentMessages : snap.messages;
        const historyBefore = keepExistingRows ? s.historyBefore : snap.historyBefore;
        const historyPage = keepExistingRows && s.historyPage.topicId === resolvedTopic
          ? s.historyPage
          : { topicId: resolvedTopic, messages: [] as P.ChatDisplayItem[], hasMore: true };
        r.topicCache.save({
          topicId: resolvedTopic, conversationId: snap.activeConversationId,
          recentMessages, historyBefore, historyPage, projection: nextProj,
        });
        return {
          ...s,
          deliveryScope: scope,
          activeTopicId: resolvedTopic,
          topics: s.topicsLoaded && s.topics.length ? s.topics : snap.topics,
          topicsLoaded: s.topicsLoaded || snap.topics.length > 0,
          projects: s.projects.length ? s.projects : snap.projects,
          topicActivities: Object.keys(s.topicActivities).length ? s.topicActivities : snap.topicActivities,
          ...(snap.topicReadAt && !s.topicReadAt ? { topicReadAt: snap.topicReadAt, topicReadHubId } : {}),
          envs: s.envs.length ? s.envs : snap.envs,
          cluster: s.cluster ?? snap.cluster,
          ...(snap.settings && !s.settings ? { settings: snap.settings, settingsLoadFailed: false } : {}),
          recentMessages,
          historyBefore,
          historyPage,
          live: EMPTY_LIVE,
          offlineCacheLoaded: true,
        };
      });
    };
    r.hydrateOffline = hydrateOffline;
    const disconnect = (reason: string) => {
      // Keep the rendered value in sync with the watermark if reconnecting
      // before the scheduled animation frame has painted.
      if (r.pendingLive) ops.patch({ live: r.pendingLive.live });
      ops.cancelLive();
      const ws = r.ws;
      Object.assign(r, { ws: null, ready: null, targetedRetry: false });
      lc.sock = undefined;
      clearTimeout(lc.opening);
      closeSocket(ws);
      ops.patch({ connected: false, subscriptionsReady: false, targetedRetry: false, conversationLoaded: false, ticketsLoaded: false, settingsAssistantLoaded: false });
      r.outbox?.setConnected(false);
      rejectAllPending(reason);
      scheduleReconnect();
    };
    r.recovery = () => disconnect(t("等待中枢确认超时，正在重新连接", "Timed out waiting for Hub confirmation. Reconnecting"));
    const settingsFallback = setTimeout(() => {
      if (lc.closed || lc.gotSettings) return;
      void kuloRest.getSettings().then((s) => {
        if (!lc.closed && !lc.gotSettings) ops.patch((c) => c.settings ? c : { ...c, settings: s, settingsLoadFailed: !s });
      }, () => {
        if (!lc.closed && !lc.gotSettings) ops.patch({ settingsLoadFailed: true });
      });
    }, 1_500);
    const markSettings = () => {
      lc.gotSettings = true;
      clearTimeout(settingsFallback);
    };
    const connect = async () => {
      if (lc.closed || lc.connecting || r.ws) return;
      if (!navigator.onLine) {
        void ensureMediaSession(true).catch(() => undefined).finally(() => void hydrateOffline(r.topic, r.selVer));
        return scheduleReconnect();
      }
      lc.connecting = true;
      let session: Awaited<ReturnType<typeof ensureMediaSession>>;
      try { session = await ensureMediaSession(true); }
      catch (e) {
        lc.connecting = false;
        if (!lc.closed) {
          void hydrateOffline(r.topic, r.selVer);
          ops.patch({ globalError: errMsg(e, "媒体连接未就绪", "The media connection is not ready") });
          scheduleReconnect();
        }
        return;
      }
      lc.connecting = false;
      if (lc.closed) return;
      if (session.offline) {
        ops.patch((s) => (s.globalError ? { ...s, globalError: null } : s));
        void hydrateOffline(r.topic, r.selVer);
        scheduleReconnect();
        return;
      }
      const proto = window.location.protocol === "https:" ? "wss" : "ws", token = getAuthTokenFromUrl(), initVer = r.selVer;
      const params = new URLSearchParams({ ticketDeltas: "1", selectionVersion: String(initVer), ...(token ? { token } : {}), ...(r.topic ? { topic: r.topic } : {}) });
      const ws = new WebSocket(`${proto}://${window.location.host}/ws/client?${params}`), sock: SockState = { versioned: false, ping: false, tickets: [], resyncing: false };
      r.ws = ws;
      lc.sock = sock;
      lc.opening = setTimeout(() => void (r.ws === ws && disconnect(t("连接中枢超时，正在重试", "The Hub connection timed out. Retrying"))), 10_000);
      const acceptsFrame = (topicId?: string, version?: number, convId?: number) => {
        const res = evaluateTopicConversationFrame({
          frameTopicId: topicId, frameVersion: version, frameConversationId: convId,
          activeTopicId: r.topic, activeConversationId: r.conv, selectionVersion: r.selVer,
          versionedSelections: sock.versioned, changingTopic: r.changing,
        });
        if (res.rotatedTo !== undefined) resetRoot(res.rotatedTo);
        else if (res.accept && convId !== undefined && r.conv === undefined) r.conv = convId;
        return res.accept;
      };
      const ctx = { ws, r, ops, isClosed: () => lc.closed, initVer, sock, resetRoot, acceptsFrame, disconnect, markSettings };
      Object.assign(ws, {
        onopen: () => {
          if (lc.closed || r.ws !== ws) return;
          if (lc.connectedOnce) {
            lc.lastCatalogAt = Date.now();
            void providerCatalog.refresh();
          }
          Object.assign(lc, { connectedOnce: true, lastReceivedAt: Date.now() });
          clearTimeout(lc.opening);
          ops.patch({ connected: true, globalError: null, snapshotError: null });
        },
        onmessage: (ev: MessageEvent) => {
          if (lc.closed || r.ws !== ws) return;
          lc.lastReceivedAt = Date.now();
          try { dispatchHubWsMessage(JSON.parse(String(ev.data)) as IncomingHubMsg, ctx); }
          catch (e) { ops.patch({ globalError: errMsg(e, "中枢消息无效", "Invalid Hub message") }); }
        },
        onclose: () => void (!lc.closed && r.ws === ws && disconnect(t("发送过程中连接中断", "The connection was interrupted while sending"))),
      });
    };
    void connect();
    listen(window, "online", () => {
      clearTimeout(lc.retry);
      lc.retry = undefined;
      void connect();
    });
    listen(window, "offline", () => disconnect(t("网络已断开，待发内容已保留", "The network disconnected. Pending content has been kept")));
    every(20_000, () => {
      const ws = r.ws, idle = Date.now() - lc.lastReceivedAt;
      if (ws?.readyState !== WebSocket.OPEN || idle < 20_000) return;
      if (r.ready !== ws) {
        if (idle >= 30_000) disconnect(t("等待中枢会话超时，正在重新连接", "Timed out waiting for the Hub session. Reconnecting"));
        return;
      }
      void ops.transmitAck({ type: lc.sock?.ping ? "client.ping" : "state.sync" }, 10_000)
        .catch(() => void (!lc.closed && r.ws === ws && disconnect(t("中枢连接无响应，正在重新连接", "The Hub connection is unresponsive. Reconnecting"))));
    });
    every(60_000, () => void ensureMediaSession().catch((e: unknown) => void (!lc.closed && r.ready !== null && ops.patch({ globalError: errMsg(e, "媒体连接已过期", "The media connection has expired") }))));
    const offAll = [
      () => (lc.closed = true),
      () => offlineCtrl?.abort(),
      () => (r.hydrateOffline = undefined),
      ops.cancelLive,
      () => [lc.retry, lc.opening, settingsFallback].forEach(clearTimeout),
      () => (r.recovery = undefined),
      ...cleanups,
      () => disposeOutbox(r),
      () => rejectAllPending(t("组件已卸载", "The component was unmounted")),
      () => {
        const ws = r.ws;
        Object.assign(r, { ws: null, ready: null, targetedRetry: false });
        closeSocket(ws);
      },
    ];
    return () => offAll.forEach((fn) => fn());
  }, [actions, r]);

  const acceptPage = (page: ChatHistoryPage, topicId: string) => {
    const current = r.thread;
    if (r.topic !== topicId || (page.conversationId !== undefined && r.conv !== undefined && page.conversationId !== r.conv)) return false;
    if (!current) return !page.streamEpoch;
    if ((page.streamEpoch ?? "") !== current.scope.streamEpoch) {
      if (page.streamEpoch && !current.retiredEpochs.includes(page.streamEpoch)) void actions.public.refreshSnapshot();
      return false;
    }
    const step = advanceThreadProjection(current, current.scope, "page", page);
    if (!step) return false;
    if (step.privacyChanged) {
      installThreadDecision(r, actions.ops, step);
      void actions.public.refreshSnapshot();
      return false;
    }
    return true;
  };
  const hasTopicHistoryPage = (s: HubState) =>
    s.historyPage.topicId === s.activeTopicId &&
    (s.historyPage.beforeEntryId !== undefined || !s.historyPage.hasMore || s.historyPage.messages.length > 0);
  const historyBeforeCursor = (s: HubState): number | undefined =>
    hasTopicHistoryPage(s) ? (s.historyPage.hasMore ? s.historyPage.beforeEntryId : undefined) : s.historyBefore;
  const hasHist = hasTopicHistoryPage(state);
  const hMsgs = state.historyPage.messages;
  let messages = state.recentMessages;
  if (hasHist) {
    if (r.mergedHistory?.history === hMsgs && r.mergedHistory.recent === state.recentMessages) messages = r.mergedHistory.merged;
    else {
      const merged = mergeChatHistory(hMsgs, state.recentMessages);
      r.mergedHistory = { history: hMsgs, recent: state.recentMessages, merged };
      messages = merged;
    }
  }
  const historyCursor = historyBeforeCursor(state);
  const canLoadHistory = historyCursor !== undefined;
  const loadEarlierMessages = async (opts?: { beforeCommit?: () => void }) => {
    const cur = latest.current;
    const before = historyBeforeCursor(cur);
    if (cur.historyLoading || before === undefined) return;
    const requested = r.thread;
    const [topicId, convId, sel, sock] = [cur.activeTopicId, r.conv, r.selVer, r.ws];
    patch({ historyLoading: true });
    try {
      const page = await kuloRest.getTopicHistory(topicId, before);
      if (r.topic !== topicId || r.conv !== convId || r.selVer !== sel || r.ws !== sock) return;
      if (r.thread?.scope !== requested?.scope || !acceptPage(page, topicId)) return;
      const current = r.thread;
      opts?.beforeCommit?.();
      patch(s => {
        const history = s.historyPage.topicId === topicId ? s.historyPage.messages : [];
        const older = threadPageItems(page.messages, before, [...history, ...s.recentMessages], current?.tombstones ?? [], x => x.id);
        return { ...s, historyPage: { ...page, topicId, messages: [...older, ...history] } };
      });
    } finally {
      if (r.selVer === sel && r.conv === convId) patch({ historyLoading: false });
    }
  };
  const { topicErrors, globalError, recentMessages: _rm, historyBefore: _hb, historyPage: _hp, agentTerminal, ...pub } = state;
  return {
    ...pub, ...actions.public, messages, canLoadHistory, historyCursor, loadEarlierMessages, acceptPage, threadProjection: r.thread,
    settingsLoadFailed: !state.settings && state.settingsLoadFailed,
    terminalEntries: agentTerminal?.topicId === state.activeTopicId ? agentTerminal.entries : EMPTY_TERMINAL,
    lastError: topicErrors[state.activeTopicId] ?? globalError,
  };
}
