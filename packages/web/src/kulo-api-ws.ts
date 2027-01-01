/** Pure WebSocket incoming message reducer & message identity helpers for KuloHub. */
import { advanceThreadProjection, applyTicketBoardDelta, emptyThreadProjection, latestAssistantReply, recentAssistantMessageAts, TARGETED_RETRY_CAPABILITY, validWorkspaceTurns } from "@kulo/protocol";
import type * as P from "@kulo/protocol";
import { translate as t } from "./kulo-i18n";
import { updateAgentTerminal } from "./features/topics/agent-terminal-state";
import { mergeReadCursors } from "./features/topics/topic-read-cursors";
import { uniqueTopicSummaries } from "./features/topics/topic-tree";
import { findRootConversationId } from "./features/shell/root-rotation";
import { ensureMediaSession, KuloApiError, QUIET_HOURS_CHANGED, resetMediaSession } from "./kulo-api-rest";
import { writeStored, type HubOps, type HubRuntime, type HubState, type KuloWsAckResult, type PatchHubState } from "./kulo-api";
import { bindSendAliases, outboxSubmissions, type PendingWsAcknowledgement } from "./features/chat/reliable-outbox";

export type IncomingHubMsg = P.HubToClientMessage | { type: "hub.push_config_updated"; updatedAt?: number };
export type SockState = { versioned: boolean; ping: boolean; rev?: number; tickets: P.TicketCardView[]; resyncing: boolean; syncingThread?: boolean };
export interface WsCtx {
  ws: WebSocket; r: HubRuntime; ops: HubOps; isClosed: () => boolean; initVer: number; sock: SockState;
  resetRoot: (convId: number) => void; acceptsFrame: (t?: string, v?: number, c?: number) => boolean;
  disconnect: (reason: string) => void; markSettings: () => void;
}

const MISSING_TOPIC = new Set(["topic_not_found", "topic_deleted", "project_not_found", "project_binding_pending"]);
const emitWin = (name: string, detail: unknown) => void window.dispatchEvent(new CustomEvent(name, { detail }));

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  const ka = Object.keys(a), ra = a as Record<string, unknown>, rb = b as Record<string, unknown>;
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(rb, k) && sameJsonValue(ra[k], rb[k]));
}
function reuseUnchangedMessages(prev: P.ChatDisplayItem[], next: P.ChatDisplayItem[]): P.ChatDisplayItem[] {
  if (!prev.length || !next.length) return !prev.length && !next.length ? prev : next;
  const byId = new Map(prev.map((x) => [x.id, x]));
  let same = prev.length === next.length, reused = false;
  const merged = next.map((item, i) => {
    const old = byId.get(item.id);
    if (old && old.role === item.role && old.text === item.text && sameJsonValue(old, item)) {
      reused = true;
      if (same && prev[i] !== old) same = false;
      return old;
    }
    same = false;
    return item;
  });
  return same ? prev : reused ? merged : next;
}
type ThreadFrame = Extract<P.HubToClientMessage, { type: "hub.snapshot" | "hub.messages" | "hub.live" }>;

function requestThreadSnapshot(ctx: WsCtx) {
  if (ctx.sock.syncingThread) return;
  ctx.sock.syncingThread = true;
  void ctx.ops.transmitAck({ type: "state.sync" }, 10_000).catch(() => {
    if (ctx.sock.syncingThread && ctx.r.ws === ctx.ws) ctx.disconnect(t("正在重新同步会话", "Reconnecting to sync chat"));
  });
}

// The socket guards the principal. Never let a stale incremental frame cause
// acceptsFrame to rotate the root or cancel pending animation work.
function acceptThread(ctx: WsCtx, m: ThreadFrame, topicId: string, conv?: number) {
  const { r, ws } = ctx;
  const prev = r.thread, old = prev?.scope;
  const snapshot = m.type === "hub.snapshot";
  const identity = snapshot ? m.deliveryIdentity : old;
  const epoch = m.streamEpoch ?? "";
  if (prev?.retiredEpochs.includes(epoch)) return;
  const first = r.ready !== ws;
  const changed = old && (old.hubId !== identity?.hubId || old.principalId !== identity?.principalId || old.generation !== identity?.generation);
  if (old && !first && old.streamEpoch && (changed || !epoch)) return;
  if (snapshot && epoch && (!identity?.hubId || !identity.principalId || conv === undefined)) return;
  if (!snapshot && (first || epoch !== old?.streamEpoch)) {
    requestThreadSnapshot(ctx);
    return;
  }
  const scope: P.ThreadScope = {
    hubId: identity?.hubId ?? "", principalId: identity?.principalId ?? "", generation: identity?.generation,
    streamEpoch: epoch, topicId, conversationId: conv ?? r.conv ?? 0,
  };
  const sameThread = old && !changed && old.topicId === topicId && old.conversationId === scope.conversationId;
  if (old && old.streamEpoch === epoch && !changed && old.topicId === topicId &&
    scope.conversationId < Math.max(old.conversationId, r.conv ?? 0)) return;
  const start = sameThread ? prev : {
    ...emptyThreadProjection(scope), retiredEpochs: prev?.retiredEpochs ?? [],
  };
  const lane = snapshot ? "snapshot" : m.type === "hub.live" ? "live" : "messages";
  const result = advanceThreadProjection(start, scope, lane, m);
  if (!result) return;
  if (!snapshot && !ctx.acceptsFrame(m.topicId, m.selectionVersion, m.conversationId)) return;
  if (result.live && m.type !== "hub.messages" && !validWorkspaceTurns(m.live)) {
    throw new Error(t("回复状态无效，请重新连接。", "Invalid reply state. Please reconnect."));
  }
  if (start !== prev && old && old.streamEpoch && old.streamEpoch !== epoch) {
    result.projection = { ...result.projection, retiredEpochs: [...result.projection.retiredEpochs, old.streamEpoch] };
  }
  if (snapshot) ctx.sock.syncingThread = false;
  if (start !== prev) result.reset = true;
  installThreadDecision(r, ctx.ops, result);
  if (result.invalidate && !result.messages && !snapshot) requestThreadSnapshot(ctx);
  return result;
}

// A page can be the first response to report a revocation. Invalidate
// immediately, before waiting for state.sync, without installing its content.
export function installThreadDecision(r: HubRuntime, ops: HubOps, result: P.ThreadDecision) {
  const { topicId } = result.projection.scope;
  r.thread = result.projection;
  if (result.privacyChanged || result.reset) {
    r.mergedHistory = null;
    r.topicCache.applyPrivacy(topicId, result.projection.tombstones, result.invalidate || result.reset);
    const explicit = !result.invalidate && !result.reset;
    const hidden = new Set(result.projection.tombstones.map(t => t.entryId));
    if (!explicit) ops.cancelLive();
    else if (r.pendingLive) r.pendingLive.live = workspaceLive(r.pendingLive.live, undefined, result.projection.tombstones);
    ops.patch(s => ({
      ...s, agentTerminal: null, historyPage: { topicId, messages: [], hasMore: true }, historyLoading: false,
      recentMessages: explicit ? s.recentMessages.filter(row => !hidden.has(row.id)) : [],
      historyBefore: explicit ? s.historyBefore : undefined,
      live: explicit ? workspaceLive(s.live, undefined, result.projection.tombstones) : { busy: false, queuedCount: 0, activeTools: [] },
      conversationLoaded: explicit ? s.conversationLoaded : false,
    }));
  }
}

// Membership comes from the complete set, never a union. A slow member can
// report an older sequence in a frame that legitimately advances a sibling.
function workspaceLive(next: P.LiveStreamState, prev?: P.LiveStreamState, hidden?: readonly P.ThreadTombstone[]): P.LiveStreamState {
  if (next.runFailure?.sourceMessageId && hidden?.some(t => t.entryId === next.runFailure?.sourceMessageId)) {
    next = { ...next, runFailure: undefined };
  }
  const incoming = next.workspaceTurns;
  if (!incoming || (!hidden?.length && !prev?.workspaceTurns?.some(turn => turn.runSeq !== undefined))) return next;
  const prior = new Map(prev?.workspaceTurns?.map(turn => [turn.workspaceTurnId, turn]));
  const turns = incoming.map(turn => {
    const old = prior.get(turn.workspaceTurnId);
    return old && old.author.id === turn.author.id && old.sourceMessageId === turn.sourceMessageId &&
      old.runSeq !== undefined && turn.runSeq !== undefined && old.runSeq > turn.runSeq ? old : turn;
  }).filter(turn => !hidden?.some(t => t.entryId === turn.sourceMessageId || t.entryId === turn.runFailure?.sourceMessageId));
  if (turns.length === incoming.length && turns.every((turn, i) => turn === incoming[i])) return next;
  const representative = turns.find(turn => turn.workspaceTurnId === next.workspaceTurnId)
    ?? turns.find(turn => turn.busy) ?? turns.find(turn => turn.runFailure);
  return {
    ...representative, busy: turns.some(turn => turn.busy), queuedCount: next.queuedCount,
    activeTools: representative?.activeTools ?? [], workspaceTurns: turns, context: next.context,
  };
}

function windowRows(d: P.ThreadDecision, s: HubState, messages: P.ChatDisplayItem[]) {
  const { scope, tombstones } = d.projection;
  const visible = tombstones.length ? messages.filter(row => !tombstones.some(t => t.entryId === row.id)) : messages;
  const pending = outboxSubmissions(s.outboxRecords).filter(p => p.topicId === scope.topicId &&
    (p.conversationId === undefined || p.conversationId === scope.conversationId));
  return reuseUnchangedMessages(s.recentMessages, bindSendAliases(visible, s.recentMessages, pending));
}

const patchUiCard = (items: P.ChatDisplayItem[], card: P.UiCardSnapshot) =>
  items.map((x) => (x.parts?.some((p) => p.type === "ui" && p.cardId === card.cardId)
    ? { ...x, parts: x.parts.map((p) => (p.type === "ui" && p.cardId === card.cardId ? { ...p, card } : p)) } : x));
function takeAck(r: HubRuntime, key?: string, match?: (p: PendingWsAcknowledgement<KuloWsAckResult>) => boolean) {
  const item = key ? r.acks.get(key) : undefined;
  if (!item || (match && !match(item))) return undefined;
  clearTimeout(item.timer);
  r.acks.delete(key!);
  return item;
}

const applyTickets = (patch: PatchHubState, topicId: string, tickets: P.TicketCardView[], slots: P.SlotSummary) =>
  patch((s) => ({ ...s, tickets, schedulesLoaded: true, slots, agentTerminal: updateAgentTerminal(s.agentTerminal, { topicId, tickets }) }));

const SIMPLE_PATCH = { "hub.voice": "voiceSnapshot", "hub.projects": "projects", "hub.envs": "envs", "hub.expression": "expression" } as const;

type WsHandlers = { [K in IncomingHubMsg["type"]]?: (msg: Extract<IncomingHubMsg, { type: K }>, ctx: WsCtx) => void };
const WS_HANDLERS: WsHandlers = {
  "quiet_hours_changed": (m) => emitWin(QUIET_HOURS_CHANGED, m.quietHours),
  "hub.push_config_updated": (m) => emitWin("kulo:push-config-updated", { updatedAt: m.updatedAt }),
  "hub.cloud_p2p_updated": (m) => emitWin("kulo:cloud-p2p-updated", m),
  "hub.personal_bots_updated": (m) => emitWin("kulo:personal-bots-updated", m),
  "hub.builtin_memory": (m) => emitWin("kulo:builtin-memory-changed", m.state),
  "hub.capabilities": (_m, { ops }) => ops.patch((s) => ({ ...s, capabilitiesUpdateVersion: s.capabilitiesUpdateVersion + 1 })),
  "hub.notification": (m, { r }) => r.notify.forEach((fn) => fn(m.event)),
  "hub.ui_card": (m, { r, ops }) => {
    r.topicCache.patchUiCard(m.card);
    ops.patch((s) => ({
      ...s, recentMessages: patchUiCard(s.recentMessages, m.card),
      historyPage: { ...s.historyPage, messages: patchUiCard(s.historyPage.messages, m.card) },
    }));
  },
  "hub.topic_activity": (m, { ops }) => ops.patch((s) => {
    const topic = s.topics.find(t => t.id === m.topicId);
    if (topic && (topic.deletedAt || (m.conversationId !== undefined && m.conversationId !== topic.conversationId))) return s;
    return { ...s, topicActivities: { ...s.topicActivities, [m.topicId]: m.activity } };
  }),
  "hub.read_cursors": (m, { ops, ws, r }) => {
    if (r.ready !== ws) return;
    ops.patch((s) => s.topicReadAt ? { ...s, topicReadAt: mergeReadCursors(s.topicReadAt, m.topicReadAt) } : s);
  },
  "hub.settings": (m, { ops, markSettings }) => {
    markSettings();
    ops.patch({ settings: m.settings });
  },
  "hub.settings_assistant": (m, { r, ops }) => {
    const prevErr = r.settingsSubErr;
    r.settingsSubErr = null;
    ops.patch((s) => ({
      ...s, settingsAssistant: m.snapshot, settingsAssistantLoaded: true,
      ...(prevErr && s.settingsAssistantError === prevErr ? { settingsAssistantError: null } : {}),
    }));
    takeAck(r, m.requestId, (p) => p.action === "settings.assistant.subscribe")?.resolve({});
  },
  "hub.snapshot": (m, ctx) => {
    const { ws, r, ops, sock } = ctx;
    const first = r.ready !== ws, selVer = r.selVer, selTopic = r.topic;
    const useTopic = m.selectionVersion !== undefined
      ? m.selectionVersion === selVer
      : m.activeTopicId === selTopic || (first ? ctx.initVer === selVer : !m.topics.some((x) => x.id === selTopic && !x.deletedAt));
    if (!useTopic && !first && m.selectionVersion !== undefined) return;
    if (useTopic && !first && m.activeTopicId !== selTopic && m.topics.some(t => t.id === selTopic && !t.deletedAt)) return;
    const nextConv = m.activeConversationId ?? m.topics.find((x) => x.id === m.activeTopicId)?.conversationId;
    const decision = useTopic ? acceptThread(ctx, m, m.activeTopicId, nextConv) : undefined;
    if (useTopic && !decision) return;
    if (!useTopic && first) {
      // Selection changed during the handshake. Keep only the socket identity.
      r.thread = emptyThreadProjection({
        hubId: m.deliveryIdentity?.hubId ?? "", principalId: m.deliveryIdentity?.principalId ?? "",
        generation: m.deliveryIdentity?.generation, streamEpoch: m.streamEpoch ?? "", topicId: selTopic, conversationId: 0,
      });
    }
    const pending = r.pendingLive?.live;
    if (decision?.live) ops.cancelLive();
    sock.ping = m.supportsPing === true;
    const targetedRetry = Array.isArray(m.capabilities) && m.capabilities.includes(TARGETED_RETRY_CAPABILITY);
    r.targetedRetry = targetedRetry;
    sock.versioned = m.selectionVersion !== undefined;
    r.ready = ws;
    const cluster = m.cluster ?? null, nextKey = cluster ? `${cluster.hubId}:${cluster.primaryNodeId}:${cluster.epoch}` : null;
    if (nextKey && r.clusterKey && r.clusterKey !== nextKey) {
      resetMediaSession();
      void ensureMediaSession(true).catch(() => {});
    }
    r.clusterKey = nextKey;
    const wasOfflineHydrated = r.offlineHydrated;
    if (first && wasOfflineHydrated) r.offlineHydrated = false;
    ops.applyDeliveryIdentity(m.deliveryIdentity, ws, ctx.isClosed);
    r.topicCache.prune(m.topics);
    const nextRoot = findRootConversationId(m.topics), rootRotated = nextRoot !== undefined && r.rootConv !== undefined && nextRoot !== r.rootConv;
    if (nextRoot !== undefined) r.rootConv = nextRoot;
    let convChanged = false;
    if (useTopic) {
      convChanged = nextConv !== undefined && r.conv !== undefined && nextConv !== r.conv;
      r.topic = m.activeTopicId;
      r.conv = nextConv;
      writeStored("kulo:active-topic", m.activeTopicId);
      if (decision?.messages) r.seenIds = new Set(m.messages.map((x) => x.id));
      r.changing = false;
    } else if (first || m.selectionVersion === undefined) ops.sendTopicSelection();
    sock.rev = m.ticketRevision;
    sock.tickets = m.tickets;
    sock.resyncing = false;
    if (m.assistantItems !== undefined) r.assistantRev = m.assistantRevision ?? 0;
    if (m.settings) ctx.markSettings();
    ops.patch((s) => {
      const keep = !useTopic && s.topics.find((x) => x.id === selTopic && !x.deletedAt);
      const topics = keep && !m.topics.some((x) => x.id === selTopic) ? [...m.topics, keep] : m.topics;
      const reply = m.topicActivities ? undefined : latestAssistantReply(m.messages);
      const replyAts = m.topicActivities ? undefined : recentAssistantMessageAts(m.messages);
      const topicActivities = m.topicActivities ?? { [m.activeTopicId]: {
        busy: m.live.busy, queuedCount: m.live.queuedCount, lastAssistantMessageId: reply?.id, lastAssistantMessageAt: reply?.createdAt,
        ...(replyAts?.length ? { assistantMessageAts: replyAts } : {}),
      } };
      const identity = m.deliveryIdentity;
      const topicReadHubId = identity?.generation ? JSON.stringify([identity.hubId, identity.generation]) : identity?.hubId ?? cluster?.hubId;
      const topicReadAt = m.topicReadAt && mergeReadCursors(s.topicReadHubId === topicReadHubId ? s.topicReadAt : undefined, m.topicReadAt);
      const base: HubState = {
        ...s, subscriptionsReady: true, targetedRetry, snapshotError: null, topics, topicsLoaded: true, topicActivities, topicReadAt, topicReadHubId,
        projects: m.projects ?? [], cluster, tickets: m.tickets, ticketsLoaded: true, schedulesLoaded: true,
        ticketSnapshotVersion: s.ticketSnapshotVersion + 1, slots: m.slots, envs: m.envs,
        ...(m.assistantItems !== undefined ? { assistantItems: m.assistantItems } : {}),
        ...(m.expression !== undefined ? { expression: m.expression } : {}),
        ...(m.settings ? { settings: m.settings } : {}),
      };
      if (!decision) return base;
      const recentMessages = decision.messages ? windowRows(decision, s, m.messages) : s.recentMessages;
      const live = decision.live ? workspaceLive(m.live, pending ?? s.live, decision.projection.tombstones) : s.live;
      if (!decision.live && !convChanged && s.topicReadHubId === topicReadHubId && s.topicActivities[m.activeTopicId]) {
        base.topicActivities = { ...base.topicActivities, [m.activeTopicId]: s.topicActivities[m.activeTopicId] };
      }
      const resetHist = convChanged || (rootRotated && m.activeTopicId === "root") || (first && wasOfflineHydrated);
      const nextHistoryPage = resetHist ? { topicId: m.activeTopicId, messages: [] as P.ChatDisplayItem[], hasMore: true } : s.historyPage;
      const nextHistoryBefore = decision.messages ? m.historyBefore : s.historyBefore;
      r.topicCache.save({
        topicId: m.activeTopicId, conversationId: nextConv, recentMessages,
        historyBefore: nextHistoryBefore, historyPage: nextHistoryPage, projection: r.thread,
      });
      return {
        ...base, activeTopicId: m.activeTopicId, conversationLoaded: true, offlineCacheLoaded: false, newMessageIds: new Set(),
        historyBefore: nextHistoryBefore, live,
        ...(resetHist ? { historyPage: nextHistoryPage, historyLoading: false } : {}),
        agentTerminal: updateAgentTerminal(convChanged ? null : s.agentTerminal, { topicId: m.activeTopicId, messages: recentMessages, live, tickets: m.tickets }),
        recentMessages,
      };
    });
  },
  "hub.topics": (m, ctx) => {
    const { r, ops } = ctx;
    const nextRoot = findRootConversationId(m.topics);
    if (nextRoot !== undefined && r.rootConv !== undefined && nextRoot < r.rootConv) return;
    if (nextRoot !== undefined && r.rootConv !== undefined && nextRoot !== r.rootConv) {
      r.rootConv = nextRoot;
      if (r.topic === "root") ctx.resetRoot(nextRoot);
    } else if (nextRoot !== undefined) r.rootConv = nextRoot;
    const active = new Map(m.topics.filter(t => !t.deletedAt).map(t => [t.id, t.conversationId]));
    r.topicCache.prune(m.topics);
    ops.patch((s) => {
      const previous = new Map(s.topics.map(t => [t.id, t.conversationId]));
      const kept = Object.entries(s.topicActivities).filter(([id]) =>
        active.has(id) && (!previous.has(id) || active.get(id) === previous.get(id)));
      return { ...s, topics: m.topics, topicsLoaded: true, snapshotError: null, topicActivities: Object.fromEntries(kept) };
    });
    if (!active.has(r.topic)) ops.selectTopic("root");
  },
  "hub.messages": (m, ctx) => {
    const { r, ops } = ctx;
    const decision = acceptThread(ctx, m, m.topicId ?? r.topic, m.conversationId);
    if (!decision?.messages) return;
    const fresh = new Set(r.changing ? [] : m.messages.filter((x) => !r.seenIds.has(x.id)).map((x) => x.id));
    for (const x of m.messages) r.seenIds.add(x.id);
    r.changing = false;
    const topicId = m.topicId ?? r.topic;
    ops.patch(s => {
      const recentMessages = windowRows(decision, s, m.messages);
      r.topicCache.save({
        topicId, conversationId: m.conversationId ?? r.conv, recentMessages,
        historyBefore: m.historyBefore, historyPage: s.historyPage, projection: r.thread,
      });
      return {
        ...s, conversationLoaded: true, offlineCacheLoaded: false, historyBefore: m.historyBefore, recentMessages,
        agentTerminal: updateAgentTerminal(s.agentTerminal, { topicId, messages: recentMessages }),
        newMessageIds: new Set(recentMessages.filter(x => s.newMessageIds.has(x.id) || fresh.has(x.id)).map(x => x.id)),
      };
    });
  },
  "hub.live": (m, ctx) => {
    const decision = acceptThread(ctx, m, m.topicId ?? ctx.r.topic, m.conversationId);
    if (!decision?.live) return;
    const { r, ops } = ctx;
    const topicId = m.topicId ?? r.topic;
    const next = workspaceLive(m.live, r.pendingLive?.live, decision.projection.tombstones);
    const apply = (tid: string, incoming: P.LiveStreamState) => ops.patch((s) => {
      const live = workspaceLive(incoming, s.live);
      return { ...s, live, agentTerminal: updateAgentTerminal(s.agentTerminal, { topicId: tid, live }) };
    });
    if (!m.live.busy || typeof requestAnimationFrame !== "function") {
      ops.cancelLive();
      apply(topicId, next);
    } else if (r.pendingLive) {
      r.pendingLive.topicId = topicId;
      r.pendingLive.live = next;
    } else {
      r.pendingLive = {
        frameId: requestAnimationFrame(() => {
          const q = r.pendingLive;
          r.pendingLive = null;
          if (q && !ctx.isClosed()) apply(q.topicId, q.live);
        }),
        topicId, live: next,
      };
    }
  },
  "hub.tickets": (m, { r, ops, sock }) => {
    sock.tickets = m.tickets;
    applyTickets(ops.patch, r.topic, m.tickets, m.slots);
  },
  "hub.assistant_items": (m, { r, ops }) => {
    if (m.assistantRevision < r.assistantRev) return;
    r.assistantRev = m.assistantRevision;
    ops.patch({ assistantItems: m.items });
  },
  "hub.ticket_delta": (m, ctx) => {
    const { sock, ws, r, ops } = ctx;
    if (sock.resyncing || (sock.rev !== undefined && m.ticketRevision <= sock.rev)) return;
    if (m.previousRevision !== sock.rev) {
      sock.resyncing = true;
      // A missing delta can contain a revocation. Only a snapshot, never an
      // acknowledgement or late delta, restores the board's authority.
      ops.patch({ ticketsLoaded: false });
      void ops.transmitAck({ type: "state.sync" }, 10_000).catch(() => void (sock.resyncing && !ctx.isClosed() && r.ws === ws && ctx.disconnect(t("正在重新同步任务", "Reconnecting to sync tasks"))));
      return;
    }
    sock.rev = m.ticketRevision;
    const next = applyTicketBoardDelta(sock.tickets, m);
    if (next !== sock.tickets) {
      sock.tickets = next;
      applyTickets(ops.patch, r.topic, next, m.slots);
    } else ops.patch({ schedulesLoaded: true, slots: m.slots });
  },
  "hub.ticket_detail": (m, { ops }) => ops.patch((s) => ({
    ...s, inspectError: s.inspectError?.ticketId === m.ticket.id ? null : s.inspectError,
    inspectedTicket: {
      ticket: m.ticket, transcript: m.transcript, live: m.live, ...(m.subagents?.length ? { subagents: m.subagents } : {}),
      ...(m.resultReview ? { resultReview: m.resultReview } : {}),
    },
  })),
  "hub.ticket_telemetry": (m, { ops }) => ops.patch((s) => {
    const cur = s.inspectedTicket;
    const ext = cur?.ticket.externalExecution;
    if (!cur || cur.ticket.id !== m.ticketId || cur.ticket.runEpoch !== m.runEpoch || !ext || (ext.sessionId && m.sessionId && ext.sessionId !== m.sessionId)) return s;
    const externalExecution = {
      ...ext, ...(m.contextUsage !== undefined ? { contextUsage: m.contextUsage } : {}),
      ...(m.activeSessionMode !== undefined ? { activeSessionMode: m.activeSessionMode } : {}),
    };
    return { ...s, inspectedTicket: { ...cur, ticket: { ...cur.ticket, externalExecution } } };
  }),
  "hub.ack": (m, { r, ops, sock }) => {
    if (!sock.versioned && m.action === "topic.select" && m.topicId && m.topicId !== r.topic) ops.sendTopicSelection();
    const pending = takeAck(r, m.requestId || m.commandId, (p) => p.action !== "settings.assistant.subscribe");
    if (!pending && m.action === "chat.send" && m.requestId && m.topicId && m.conversationId !== undefined) {
      const outbox = r.outbox;
      void outbox?.acceptLateChatAck(m.requestId, m).catch(e => {
        if (r.outbox === outbox) ops.patch({ globalError: e.message });
      });
    }
    pending?.resolve({
      deduplicated: m.deduplicated, topicId: m.topicId, conversationId: m.conversationId,
      ticketId: m.ticketId, itemId: m.itemId, submissionId: m.submissionId, delivery: m.delivery,
    });
    if (m.action === "ticket.inspect" && m.ticketId) ops.patch((s) => (s.inspectError?.ticketId === m.ticketId ? { ...s, inspectError: null } : s));
  },
  "hub.error": (m, { r, ops }) => {
    if (m.action === "settings.assistant.subscribe") {
      r.settingsSubErr = m.message;
      ops.patch({ settingsAssistantError: m.message });
    }
    const pending = takeAck(r, m.requestId || m.commandId);
    pending?.reject(new KuloApiError(m.retryable ? 503 : m.status ?? 400, m.message, m.code));
    if (m.action === "ticket.inspect" && m.ticketId) return ops.patch({ inspectError: { ticketId: m.ticketId, message: m.message } });
    if (pending) return;
    if (m.action?.startsWith("settings.assistant.")) return ops.patch({ settingsAssistantError: m.message });
    if (m.action === "topic.select" && m.topicId === r.topic && m.topicId !== "root" && m.requestId === `select:${r.selVer}` && MISSING_TOPIC.has(m.code ?? "")) {
      ops.selectTopic("root");
      return ops.patch({ globalError: m.message });
    }
    const snapErr = m.action === "state.sync" || (!m.topicId && (!r.topicsLoaded || !r.schedulesLoaded));
    ops.patch((s) => ({
      ...s, ...(snapErr ? { snapshotError: m.message } : {}),
      ...(m.topicId ? { topicErrors: { ...s.topicErrors, [m.topicId]: m.message } } : { globalError: m.message }),
    }));
  },
};

export function dispatchHubWsMessage(msg: IncomingHubMsg, ctx: WsCtx): void {
  if (msg.type === "hub.snapshot" || msg.type === "hub.topics") {
    const topics = uniqueTopicSummaries(msg.topics);
    if (topics !== msg.topics) msg = { ...msg, topics };
  }
  const key = SIMPLE_PATCH[msg.type as keyof typeof SIMPLE_PATCH];
  if (key) {
    const val = "snapshot" in msg ? msg.snapshot : (msg as Record<string, unknown>)[key];
    return ctx.ops.patch({ [key]: val } as Partial<HubState>);
  }
  (WS_HANDLERS[msg.type] as ((m: IncomingHubMsg, c: WsCtx) => void) | undefined)?.(msg, ctx);
}
