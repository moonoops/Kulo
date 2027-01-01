import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type MutableRefObject, type RefObject, type SetStateAction,
} from "react";
import { toast } from "@heroui/react";
import {
  threadPageItems, matchesReplyFailure, parseStandaloneDeviceInvitation, type ChatReplyReference, type ConversationMessageWindow,
  type KuloLanguage, type LiveStreamState, type SideQuestionView, type TopicAssistantChange, type TopicSummary,
  type UiCardSnapshot, type UiValues,
} from "@kulo/protocol";
import { currentThreadPage, errMsg, KuloApiError, kuloRest, readStored, writeStored } from "../../kulo-api";
import { useTopicAttachments } from "../../kulo-composer";
import { describeLocalizedKuloError, describeReplyFailure } from "../../kulo-error";
import { translate as t } from "../../kulo-i18n";
import { mergeLocatedMessages, visibleMessageId, type ConversationDestination } from "../chat/conversation-files-button";
import { isVisibleMessageRow, mergeResponseMessages } from "../chat/conversation-message-row";
import { useEarlierMessages } from "../chat/use-earlier-messages";
import type { RetryOf } from "../chat/reply-status";
import { visibleSpeechIds } from "../chat/speech-segments";
import { consolidateVoiceCallSummaries } from "../chat/voice-call-summary";
import { buildConversationTurns, useDeliveryStatusClock } from "../chat/conversation-scene";
import { restoreReplyDraft, type ReplyDrafts } from "../chat/message-actions";
import { listenAll, useLiveResponseEntryMotion, useMessageEntryMotion } from "../chat/message-motion";
import { checkChatTarget, composerProjectBinding, type CheckChatTarget } from "../chat/project-delivery";
import {
  consumePersistedDraft, consumedOutboxReceipts, mergeChatSubmissions, newDeliveryId, outboxSubmissions,
  restoreDraftAttachments, splitChatTimeline, submissionKey, type PendingSubmissionBackup, type ReliableOutboxRecord,
} from "../chat/reliable-outbox";
import { useTargetDeviceSelection } from "../chat/target-device-menu";
import { computeChatScrollState, useChatAutoScroll } from "../chat/use-chat-autoscroll";
import { useChatDeviceJoin } from "../chat/use-chat-submission";
import { cardAdjustmentDraft } from "../genui/card-value-summary";
import { hasBlockingOverlay } from "../shortcuts/shortcuts";
import { composerDraftKey, conversationTaskOwner, isConversationUpdate, resolveTaskChatReturn, restoreComposerDraft, restoredChatScroll, type TaskChatReturn } from "../tasks/task-model";
import { reselectMessage, topicCallTarget, type VoiceCallTarget } from "../voice/voice-call-target";
import { conversationViewKey, TopicDraftStore } from "../topics/topic-drafts";
import { editMentions, restoreMentions, type DraftChange, type DraftMention } from "../chat/workspace-draft";
import { singleWorkspaceReply, type WorkspaceControl } from "../chat/workspace-live";
import { focusRef, type HubConnection, type ShellNavState } from "./use-workbench-state";

export const isSideQuestionAwaitingReply = (v: SideQuestionView | null): boolean =>
  Boolean(v?.record.status === "active" && (v.live.busy || v.live.queuedCount > 0 || (!v.live.runFailure && v.messages.at(-1)?.role === "user")));

interface SideState { open: boolean; sideQuestion: SideQuestionView | null; loading: boolean; submitting: boolean; error: string | null }
const EMPTY_SIDE: SideState = { open: false, sideQuestion: null, loading: false, submitting: false, error: null };

function useSideQuestion(params: {
  activeTopicId: string; activeTopicConvId?: number; deliveryScope?: string;
  checkTarget: CheckChatTarget;
  connected: boolean; topicDrafts: Pick<TopicDraftStore, "isLocal" | "ensure">;
}) {
  const [st, setSt] = useState(EMPTY_SIDE);
  const scopeKey = `${params.deliveryScope ?? ""}:${params.activeTopicId}:${params.activeTopicConvId ?? ""}`;
  const rt = useRef({ gen: 0, idlePolls: 0, view: null as SideQuestionView | null, json: null as string | null, params });
  rt.current.view = st.sideQuestion;
  rt.current.params = params;

  const ctrl = useMemo(() => {
    const r = rt.current;
    const patch = (p: Partial<SideState>) => setSt((c) => ({ ...c, ...p }));
    const applyView = (next: SideQuestionView | null) => {
      const json = next ? JSON.stringify(next) : null;
      if (json === r.json) return;
      r.json = json;
      patch({ sideQuestion: next });
    };
  const resetState = () => {
    r.gen++;
    r.idlePolls = 0;
    r.json = null;
    setSt(EMPTY_SIDE);
  };
    const run = async (gen: number, flag: "loading" | "submitting", fb: string, fn: () => Promise<SideQuestionView | null>) => {
      try {
        const view = await fn();
        if (r.gen !== gen || !view) return false;
        applyView(view);
        return true;
      } catch (e) {
        if (r.gen === gen) patch({ error: e instanceof Error ? e.message : fb });
        return false;
      } finally {
        if (r.gen === gen) patch({ [flag]: false });
      }
    };
    const start = async (body: Parameters<typeof kuloRest.createSideQuestion>[1]) => {
      const gen = ++r.gen;
      const { activeTopicId: tid0, activeTopicConvId: cid, topicDrafts, checkTarget } = r.params;
      r.idlePolls = 0;
      r.json = null;
      setSt({ ...EMPTY_SIDE, open: true, loading: true });
      return run(gen, "loading", t("开启支线提问失败", "Could not start the side question"), async () => {
        checkTarget(tid0);
        const tid = topicDrafts.isLocal(tid0) ? (await topicDrafts.ensure(tid0, { draft: true })).id : tid0;
        checkTarget(tid0);
        return r.gen === gen ? kuloRest.createSideQuestion(tid, { ...body, ...(cid !== undefined ? { expectedParentConversationId: cid } : {}) }) : null;
      });
    };
    return {
      patch, applyView, resetState,
      api: {
        openFromBtw: (q: string) => start({ ...(q.trim() ? { question: q.trim() } : {}), requestId: newDeliveryId("sideq") }),
        openFromSelection: ({ quoteSnippet, sourceMessageId }: { quoteSnippet: string; sourceMessageId?: number }) => {
          const snippet = quoteSnippet.trim();
          if (snippet) void start({ quoteSnippet: snippet, ...(sourceMessageId && sourceMessageId > 0 ? { sourceMessageId } : {}) });
        },
        sendMessage: async (raw: string) => {
          const question = raw.trim();
          const cur = r.view;
          if (!question || !cur) return false;
          r.idlePolls = 0;
          patch({ submitting: true, error: null });
          return run(r.gen, "submitting", t("发送支线追问失败", "Could not send the side question"), () => {
            r.params.checkTarget(cur.record.parentTopicId);
            return kuloRest.sendSideQuestionMessage(cur.record.id, { question, requestId: newDeliveryId("sideq") });
          });
        },
        hideDrawer: () => patch({ open: false }),
        closeAndDiscard: async () => {
          const cur = r.view;
          resetState();
          if (cur) await kuloRest.closeSideQuestion(cur.record.id).catch(() => {});
        },
      },
    };
  }, []);

  useEffect(ctrl.resetState, [scopeKey, ctrl]);
  const awaitingReply = isSideQuestionAwaitingReply(st.sideQuestion);
  const pollRec = st.sideQuestion?.record;
  const pollTopicId = pollRec?.parentTopicId;
  const pollSideId = pollRec?.id;

  useEffect(() => {
    if (!st.open || !params.connected || !awaitingReply || !pollTopicId || !pollSideId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ac: AbortController | null = null;
    const gen = rt.current.gen;
    const active = () => alive && rt.current.gen === gen;
    const schedule = (ms: number) => {
      if (!active()) return;
      clearTimeout(timer);
      timer = setTimeout(() => void pollOnce(), ms);
    };
    const pollOnce = async () => {
      if (!active() || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
      const latest = rt.current.view;
      if (!latest || latest.record.id !== pollSideId) return;
      if (latest.live.busy || latest.live.queuedCount > 0) rt.current.idlePolls = 0;
      else if (++rt.current.idlePolls > 35) return;
      ac?.abort();
      ac = new AbortController();
      try {
        const next = await kuloRest.getActiveSideQuestion(pollTopicId, ac.signal);
        if (!active()) return;
        if (!next || next.record.id !== pollSideId) {
          ctrl.applyView(null);
          return ctrl.patch({ open: false });
        }
        ctrl.applyView(next);
        if (isSideQuestionAwaitingReply(next)) schedule(next.live.busy || next.live.queuedCount > 0 ? 650 : 1000);
      } catch {
        if (active()) schedule(1000);
      }
    };
    const unbind = listenAll([[document, "visibilitychange", () => (document.visibilityState !== "hidden" ? schedule(0) : clearTimeout(timer))]]);
    schedule(650);
    return () => {
      alive = false;
      clearTimeout(timer);
      unbind();
      ac?.abort();
    };
  }, [st.open, params.connected, awaitingReply, pollTopicId, pollSideId, ctrl]);

  return { ...st, awaitingReply, ...ctrl.api };
}

export function focusComposerIfUnblocked(composerRef: RefObject<HTMLTextAreaElement | null>): void {
  if (typeof document === "undefined" || hasBlockingOverlay(document)) return;
  requestAnimationFrame(() => void (!hasBlockingOverlay(document) && composerRef.current?.focus({ preventScroll: true })));
}

interface NavState { win?: ConversationMessageWindow; loading: boolean; locating: boolean; jump?: ConversationDestination; createdId?: string }
const toastErr = (zh: string, en: string) => (e: unknown) => void toast.danger(errMsg(e, zh, en));

function useDeletedTopicCleanup(hub: HubConnection) {
  const { deliveryScope: scope, topics, outboxRecords, discardFailedWs } = hub;
  const ready = hub.connected && hub.subscriptionsReady && hub.topicsLoaded && !hub.snapshotError;
  const checks = useMemo(() => new Map<string, Promise<boolean>>(), [scope, ready]);
  useEffect(() => {
    if (!ready || !scope) return;
    if (!outboxRecords.length) return checks.clear();
    const byId = new Map(topics.map(t => [t.id, t]));
    const missing = new Map<string, ReliableOutboxRecord[]>();
    for (const record of outboxRecords) {
      if (record.scope !== scope || record.state !== "failed" || record.envelope.type !== "chat.send") continue;
      const id = record.envelope.topicId, topic = byId.get(id);
      if (id === "root" || (topic && !topic.deletedAt)) continue;
      if (topic?.deletedAt) checks.set(id, Promise.resolve(true));
      const records = missing.get(id);
      if (records) records.push(record);
      else missing.set(id, [record]);
    }
    for (const id of checks.keys()) if (!missing.has(id)) checks.delete(id);
    let cancelled = false;
    for (const [id, records] of missing) {
      // Restricted projects also disappear from the list. Probe before the
      // first message so only a Hub tombstone authorizes removal.
      const check = checks.get(id) ?? kuloRest.getTopicHistory(id, 1).then(
        () => false, e => e instanceof KuloApiError && e.status === 404 && e.code === "topic_deleted",
      );
      checks.set(id, check);
      void check.then(deleted => {
        if (!deleted || cancelled) return;
        for (const r of records) {
          void discardFailedWs(r.id, r.scope, r.sequence).catch(toastErr("清除未发送的消息失败", "Could not remove the unsent message"));
        }
      });
    }
    return () => { cancelled = true; };
  }, [ready, scope, topics, outboxRecords, discardFailedWs, checks]);
  return (id: string) => checks.set(id, Promise.resolve(true));
}

export function useConversationState(
  hub: HubConnection,
  sh: ShellNavState & {
    language: KuloLanguage; agentName: string; currentModelId?: string; currentProviderId?: string; actionError: string | null;
    projectedTicketId?: string; composerRef: RefObject<HTMLTextAreaElement | null>;
    chatScrollRef: RefObject<HTMLDivElement | null>; returnChatScrollRef: MutableRefObject<TaskChatReturn | null>;
  },
  ws: { module: string; onTopicArchived?: (id: string) => void; bumpEpoch: () => void; runGuarded: (action: () => void, onCancelled?: () => void) => void },
) {
  const { connected, deliveryScope: scope, topics: persistedTopics, setTopics, projects, outboxRecords: outbox } = hub;
  // A reopened socket can still be showing the last live frame from before the disconnect.
  const replyReady = connected && hub.subscriptionsReady && hub.conversationLoaded;
  const markDeleted = useDeletedTopicCleanup(hub);
  const { settingsMode: mode, settingsDirty: dirty, projectedTicketId: pid, composerRef, chatScrollRef: scrollRef, returnChatScrollRef: retRef, setActionError, leaveToChat } = sh;
  const [nav, setNav] = useState<NavState>({ loading: false, locating: false });
  const [dismissed, setDismissed] = useState<string[]>(() => readStored("kulo:dismissed-failures", []));
  const [retryingTurn, setRetryingTurn] = useState(false);
  const [draftRev, setDraftRev] = useState(0);
  const [replyDrafts, setReplyDrafts] = useState<ReplyDrafts>({});
  const [showToBottom, setShowToBottom] = useState(false);

  const navReq = useRef<AbortController | null>(null);
  const navRef = useRef(nav);
  navRef.current = nav;
  const navJumpTokenRef = useRef(0);
  const cancelEarlierRef = useRef(() => {});
  const checkEarlierRef = useRef(() => {});
  const editRevRef = useRef(0), editSubRef = useRef(new Map<string, { id: string; sequence: number; scope: string }>());
  const chatNavRef = useRef(false), skipAnchorRef = useRef(false), nearBottomRef = useRef(true), scrollLatestRef = useRef(false);
  const rt = useRef({
    timer: undefined as ReturnType<typeof setTimeout> | undefined, view: "", scope, firstScope: undefined as string | undefined,
    drafts: {} as Record<string, string>, topics: [] as TopicSummary[], draftKey: "", canJoin: false, joinDraft: "", hasAttachments: false,
    draftBindings: new Map<string, string | null>(), binding: null as string | null, mentions: new Map<string, DraftMention[]>(),
    prevRootConv: undefined as number | undefined, rotOutbox: new Set<string>(),
  });
  rt.current.scope = scope;
  rt.current.firstScope ??= scope;

  const clearNav = useCallback((createdId?: string) => {
    navReq.current?.abort();
    cancelEarlierRef.current();
    setNav({ loading: false, locating: false, createdId });
  }, []);
  const topicDrafts = useMemo(() => new TopicDraftStore({
    create: ({ projectId, title, draft }) => kuloRest.createTopic(title, projectId, draft !== undefined ? { draft } : undefined),
    onSaved: (_id, topic, sel) => {
      if (rt.current.scope !== scope) return;
      setTopics((cur) => [topic, ...cur.filter((i) => i.id !== topic.id)]);
      if (sel) hub.selectTopic(topic.id);
    },
  }), [scope, hub.selectTopic, setTopics]);
  const localTopics = useSyncExternalStore(topicDrafts.subscribe, topicDrafts.getSnapshot, topicDrafts.getSnapshot);
  const activeId = localTopics.selected?.id ?? hub.activeTopicId;
  const topics = useMemo(() => [...localTopics.topics, ...persistedTopics], [localTopics.topics, persistedTopics]);
  rt.current.topics = topics;
  const activeTopic = localTopics.selected ?? topics.find((i) => i.id === activeId) ?? topics.find((i) => i.master) ?? topics[0];
  const convId = topics.find((i) => i.id === activeId)?.conversationId, rootConvId = topics.find((i) => i.id === "root")?.conversationId;
  const mainTitle = t(`${sh.agentName} · 主会话`, `${sh.agentName} · Main chat`);
  const activeTitle = activeTopic?.master ? mainTitle : activeTopic?.title || t(`与 ${sh.agentName} 对话`, `Chat with ${sh.agentName}`);
  const historyWin = !localTopics.selected && nav.win?.topicId === activeId && currentThreadPage(nav.win, hub.threadProjection) && (nav.win.conversationId === undefined || convId === undefined || nav.win.conversationId === convId) ? nav.win : undefined;
  const viewingHistory = Boolean(historyWin);
  const serverMsgs = useMemo(() => {
    if (localTopics.selected) return [];
    if (!historyWin) return hub.messages;
    const blocked = new Set(hub.threadProjection?.tombstones.map(t => t.entryId));
    const recent = new Map(hub.messages.map(m => [m.id, m]));
    return historyWin.messages.filter(m => !blocked.has(m.id)).map(m => recent.get(m.id) ?? m);
  }, [localTopics.selected, historyWin, hub.messages, hub.threadProjection?.tombstones]);
  const live: LiveStreamState = localTopics.selected ? { busy: false, activeTools: [], queuedCount: 0 } : hub.live;
  const canLoadHistory = !localTopics.selected && (historyWin ? Boolean(historyWin.hasMore && historyWin.beforeEntryId !== undefined) : hub.canLoadHistory);
  const historyCursorKey = !canLoadHistory ? undefined : historyWin ? `win:${historyWin.beforeEntryId}` : `live:${hub.historyCursor ?? "more"}`;
  const selectTopic = useCallback((id: string, source?: "created") => {
    clearNav(source === "created" ? id : undefined);
    if (topicDrafts.isLocal(id)) topicDrafts.select(id);
    else {
      topicDrafts.leave();
      hub.selectTopic(id);
    }
  }, [clearNav, topicDrafts, hub.selectTopic]);
  const scopedKey = useCallback((key: string, sc = scope) => {
    const resolved = key.startsWith("topic:") && sc === scope ? composerDraftKey(topicDrafts.draftTopicId(key.slice(6))) : key;
    return sc && sc !== rt.current.firstScope ? `scope:${sc}:${resolved}` : resolved;
  }, [scope, topicDrafts]);
  const pendingSubs = useMemo(() => outboxSubmissions(outbox), [outbox]);
  useEffect(() => {
    // A failed message can be removed in this window or another one. Keep
    // the user's current draft, but stop trying to replace a missing record.
    if (!scope || !hub.outboxReady) return;
    for (const [key, edit] of editSubRef.current) {
      if (edit.scope === scope && !outbox.some(r => r.scope === scope && r.id === edit.id && r.sequence === edit.sequence && r.state === "failed")) {
        editSubRef.current.delete(key);
      }
    }
  }, [outbox, scope, hub.outboxReady]);
  const messages = useMemo(() => mergeChatSubmissions(serverMsgs, viewingHistory ? [] : pendingSubs, activeId, convId), [serverMsgs, pendingSubs, activeId, convId, viewingHistory]);
  const timeline = useMemo(() => splitChatTimeline(messages), [messages]);
  const respMsgs = useMemo(() => consolidateVoiceCallSummaries(mergeResponseMessages(timeline.transcript)), [timeline.transcript]);
  const lastPausedId = timeline.pending.findLast((i) => i.delivery === "paused")?.id;
  const turns = useMemo(() => buildConversationTurns(messages), [messages, sh.language]);
  const statusNow = useDeliveryStatusClock(pendingSubs, connected);
  useEffect(() => {
    const ids = consumedOutboxReceipts(outbox, serverMsgs, activeId, convId);
    if (ids.length) void hub.removeAcceptedWs(outbox.filter(r => ids.includes(r.id)), outbox[0]!.scope).catch(toastErr("无法保存消息确认", "Could not save the message receipt"));
  }, [outbox, serverMsgs, activeId, convId, hub.removeAcceptedWs]);
  useEffect(() => void ((mode || pid) && topicDrafts.leave()), [mode, pid, topicDrafts]);
  useEffect(() => {
    const projIds = new Set(projects.filter((p) => !p.deletedAt).map((p) => p.id));
    if (topics.length && topicDrafts.pruneMissingProjects(projIds)) selectTopic("root");
    if (!topicDrafts.isLocal(activeId) && topics.length && !topics.some((i) => i.id === activeId && !i.deletedAt)) selectTopic("root");
  }, [activeId, projects, topics, selectTopic, topicDrafts]);
  const convDraftKey = composerDraftKey(activeId, pid), draftKey = scopedKey(convDraftKey);
  rt.current.draftKey = draftKey;
  rt.current.binding = composerProjectBinding(hub, activeTopic, pid);
  const checkTarget: CheckChatTarget = (topicId, ticketId) => {
    const prior = topicId === activeId && ticketId === pid ? rt.current.draftBindings.get(draftKey) : undefined;
    const saved = !ticketId && localTopics.selected?.id === topicId ? topicDrafts.savedTopicId(topicId) : undefined;
    checkChatTarget(hub, hub.readChatRoutes?.() ?? hub, topicId, ticketId, localTopics.selected, prior, saved);
  };
  const checkComposer = () => {
    checkTarget(activeId, pid);
    const ticket = pid ? hub.tickets.find((t) => t.id === pid) : undefined;
    const topicId = ticket ? (ticket.originTopicId ?? "root") : activeId;
    const projectId = ticket?.projectId ?? topics.find((t) => t.id === topicId)?.projectId;
    return projectId ? { projectId, topicId: topicDrafts.isLocal(topicId) ? undefined : topicId } : undefined;
  };
  const draft = rt.current.drafts[draftKey] ?? "", reply = replyDrafts[draftKey];
  const setReply = useCallback((r: ChatReplyReference | undefined) => {
    editRevRef.current++;
    setReplyDrafts((c) => ({ ...c, [rt.current.draftKey]: r }));
  }, []);
  const setDrafts = useCallback((next: SetStateAction<Record<string, string>>) => {
    const res = typeof next === "function" ? next(rt.current.drafts) : next;
    if (res === rt.current.drafts) return;
    rt.current.drafts = res;
    setDraftRev((v) => v + 1);
  }, []);
  const inviteDraft = (v: string, k: string, ok: boolean) => (ok && !editSubRef.current.has(k) && parseStandaloneDeviceInvitation(v) ? v : "");
  const setMentions = (key: string, picks?: DraftMention[]) => {
    if (picks?.length) rt.current.mentions.set(key, picks);
    else rt.current.mentions.delete(key);
  };
  const consumeDraft = (key: string, text: string) => {
    const current = rt.current.drafts;
    const next = consumePersistedDraft(current, key, text);
    if (current === next) return;
    setMentions(key, editMentions(rt.current.mentions.get(key), 0, text.length, -text.length));
    setDrafts(next);
  };
  const editDraft = (val: string, force: boolean, picks?: DraftMention[]) => {
    const k = rt.current.draftKey;
    setMentions(k, picks);
    editRevRef.current++;
    if (val) rt.current.draftBindings.set(k, rt.current.binding);
    else if (!rt.current.hasAttachments) rt.current.draftBindings.delete(k);
    const endedEdit = !val && !rt.current.hasAttachments && editSubRef.current.delete(k);
    if (force) return setDrafts((c) => ({ ...c, [k]: val }));
    rt.current.drafts = { ...rt.current.drafts, [k]: val };
    if (endedEdit || inviteDraft(val, k, rt.current.canJoin) !== rt.current.joinDraft) setDraftRev((v) => v + 1);
  };
  const getCurrentDraft = useCallback(() => rt.current.drafts[rt.current.draftKey] ?? "", []);
  const setCurrentDraft = useCallback((v: string | ((cur: string) => string)) => {
    const k = rt.current.draftKey;
    const prior = rt.current.drafts[k] ?? "";
    const next = typeof v === "function" ? v(prior) : v;
    editDraft(next, true, typeof v === "function" && next.startsWith(prior.trimEnd()) ? rt.current.mentions.get(k) : undefined);
  }, [setDrafts]);
  const onDraftChange = useCallback<DraftChange>((v, picks) => editDraft(v, false, picks), []);

  const atts = useTopicAttachments();
  const curAtts = atts.getAttachments(draftKey);
  if (!draft && !curAtts.length) rt.current.draftBindings.delete(draftKey);
  const canJoin = !mode && !pid && !reply && !curAtts.length;
  const joinDraft = inviteDraft(draft, draftKey, canJoin);
  Object.assign(rt.current, { canJoin, joinDraft, hasAttachments: curAtts.length > 0 });

  const deviceJoin = useChatDeviceJoin({
    enabled: canJoin && !editSubRef.current.has(draftKey), draftKey, draft: joinDraft,
    onSource: (v) => void (rt.current.firstScope ??= JSON.stringify([window.location.origin, v.hubId, v.currentDeviceId])),
    onConsume: (k, input) => setDrafts((d) => (d[k] === input ? { ...d, [k]: "" } : d)),
    onJoined: (target) => {
      leaveToChat();
      selectTopic("root");
      toast.success(t(`已连接到 ${target}`, `Connected to ${target}`));
    },
  });
  const targetDevice = useTargetDeviceSelection({
    activeTopicId: activeId, activeTopic, topics, setTopics,
    isLocalTopic: (id) => topicDrafts.isLocal(id),
    patchTopicTarget: (id, targetDeviceId) => kuloRest.patchTopic(id, { targetDeviceId }),
    onError: (m) => void toast.danger(m),
  });
  const sideQuestion = useSideQuestion({ activeTopicId: activeId, activeTopicConvId: convId, deliveryScope: scope, connected, topicDrafts, checkTarget });
  const entryReady = Boolean(localTopics.selected) || hub.conversationLoaded;
  useEffect(() => {
    if (nav.createdId && (entryReady || !connected || nav.createdId !== activeId)) {
      setNav(c => c.createdId === nav.createdId ? { ...c, createdId: undefined } : c);
    }
  }, [nav.createdId, entryReady, connected, activeId]);
  const animMsg = useMessageEntryMotion(draftKey, messages, hub.newMessageIds, entryReady);
  const animLive = useLiveResponseEntryMotion(draftKey, live, entryReady);
  const replyTo = useCallback((r: ChatReplyReference) => {
    setReply(r);
    focusRef(composerRef);
  }, [setReply, composerRef]);

  rt.current.view = `${scope ?? ""}:${activeId}:${mode}:${ws.module}:${pid ?? ""}`;
  useEffect(() => {
    clearNav();
    return () => {
      navReq.current?.abort();
      if (rt.current.timer) clearTimeout(rt.current.timer);
    };
  }, [scope, clearNav]);

  useLayoutEffect(() => {
    const j = nav.jump;
    if (!j || j.topicId !== activeId || mode || pid) return;
    const id = j.messageId === undefined ? undefined : visibleMessageId(timeline.transcript, respMsgs, j.messageId);
    const sc = scrollRef.current;
    const node = id === undefined ? undefined : sc?.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
    if (!node) return;
    nearBottomRef.current = false;
    chatNavRef.current = true;
    skipAnchorRef.current = true;
    if (j.assetId) window.dispatchEvent(new CustomEvent("kulo:reveal-file", { detail: { assetId: j.assetId, messageId: id } }));
    const token = ++navJumpTokenRef.current;
    const frame = requestAnimationFrame(() => {
      sc?.querySelectorAll("[data-message-located]").forEach((el) => el.removeAttribute("data-message-located"));
      if (rt.current.timer) clearTimeout(rt.current.timer);
      const asset = j.assetId ? [...node.querySelectorAll<HTMLElement>("[data-asset-id]")].find((el) => el.dataset.assetId === j.assetId) : undefined;
      (asset ?? node).scrollIntoView({ block: "start", behavior: "auto" });
      if (!document.activeElement?.closest(".kulo-history")) node.focus({ preventScroll: true });
      node.dataset.messageLocated = "true";
      rt.current.timer = setTimeout(() => node.removeAttribute("data-message-located"), 2600);
      setShowToBottom(true);
      setNav((c) => ({ ...c, jump: undefined }));
      requestAnimationFrame(() => {
        if (navJumpTokenRef.current !== token) return;
        chatNavRef.current = false;
        checkEarlierRef.current();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [nav.jump, activeId, mode, pid, timeline.transcript, respMsgs, scrollRef]);

  useLayoutEffect(() => {
    chatNavRef.current = false;
    const res = resolveTaskChatReturn(retRef.current, activeId, Boolean(pid), mode);
    retRef.current = res.captured;
    const el = scrollRef.current;
    if (!res.restore || !el) return;
    const r = restoredChatScroll(res.restore.top, el.scrollHeight, el.clientHeight);
    el.scrollTop = r.scrollTop;
    nearBottomRef.current = r.nearBottom;
    setShowToBottom(r.showToBottom);
    skipAnchorRef.current = true;
  }, [activeId, mode, pid, scrollRef, retRef]);

  const lastMsgId = messages.at(-1)?.id ?? 0;
  const runFailure = useMemo(() => {
    if (live.workspaceTurns || live.busy || !live.runFailure) return null;
    const desc = describeReplyFailure({
      ...live.runFailure,
      modelId: sh.currentModelId, provider: live.runFailure.provider ?? sh.currentProviderId,
    });
    if (desc.isUserAbort) return null;
    const key = `${activeId}:${live.runFailure.taskId ?? `${lastMsgId}:${live.runFailure.reason}:${(live.runFailure.detail ?? "").slice(0, 120)}`}`;
    if (dismissed.includes(key)) return null;
    const error = live.runFailure;
    const notice = respMsgs.findLast(item => matchesReplyFailure(item, error));
    return { key, desc, sourceMessageId: error.sourceMessageId, notice };
  }, [live.workspaceTurns, live.busy, live.runFailure, sh.currentModelId, sh.currentProviderId, activeId, lastMsgId, respMsgs, dismissed, sh.language]);

  const lastTaskUpdate = useMemo(() => hub.tickets.reduce((last, tk) =>
    conversationTaskOwner(tk) === activeId && isConversationUpdate(tk) ? Math.max(last, tk.updatedAt) : last, 0),
  [hub.tickets, activeId]);
  const streamKey = conversationViewKey(activeId, topicDrafts.draftTopicId(activeId), convId);
  useChatAutoScroll(
    { scrollRef, streamKey, nearBottomRef, enabled: !mode && !pid, skipRef: skipAnchorRef, scrollingToLatestRef: scrollLatestRef },
    [messages.length, lastMsgId, live.busy, viewingHistory ? undefined : live.workspaceTurns, live.streamingText, Boolean(live.streamingThinking), live.activeTools.length, live.retrying?.attempt, runFailure?.key, activeId, viewingHistory,
      activeId === "root" ? hub.assistantItems : undefined, lastTaskUpdate],
  );
  useEffect(() => {
    const prev = rt.current.prevRootConv;
    rt.current.prevRootConv = rootConvId;
    if (prev === undefined || rootConvId === undefined || prev === rootConvId) return;
    const rk = scopedKey(composerDraftKey("root"), scope);
    setReplyDrafts((c) => {
      if (!(rk in c)) return c;
      const { [rk]: _, ...rest } = c;
      return rest;
    });
    navReq.current?.abort();
    setNav((c) => ({ win: c.win?.topicId === "root" ? undefined : c.win, jump: c.jump?.topicId === "root" ? undefined : c.jump, loading: c.loading, locating: false }));
    setShowToBottom(false);
    nearBottomRef.current = true;
    if (retRef.current?.topicId === "root") retRef.current = null;
  }, [rootConvId, scope, scopedKey, retRef]);

  useEffect(() => {
    const rot = outbox.filter((r) => r.state === "failed" && r.errorCode === "root_conversation_rotated" && !rt.current.rotOutbox.has(r.id));
    if (!rot.length) return;
    let count = 0;
    for (const r of rot) {
      rt.current.rotOutbox.add(r.id);
      if (r.envelope.type === "chat.send") {
        const k = scopedKey(r.metadata?.draftKey ?? composerDraftKey("root"), r.scope);
        const text = r.metadata?.rawUserText ?? r.envelope.content;
        const items = r.metadata?.draftAttachments ?? restoreDraftAttachments(r.id, r.envelope.attachments);
        if (text || items.length) editRevRef.current++;
        if (text) setDrafts((c) => restoreComposerDraft(c, k, text));
        if (items.length) atts.restoreAttachments(k, items);
        count++;
      }
      void hub.discardFailedWs(r.id, r.scope).catch(() => {});
    }
    if (count > 0) toast(t("主对话已开启新对话，未发出的消息已放回输入框。", "Main chat started fresh. Your unsent message is back in the composer."));
  }, [outbox, scopedKey, hub.discardFailedWs, setDrafts, atts.restoreAttachments]);

  const rawErr = sh.actionError || hub.lastError;
  const topError = rawErr ? { source: "action" as const, desc: describeLocalizedKuloError({ rawMessage: rawErr, modelId: sh.currentModelId }) } : null;

  const dismissFailure = (key?: string) => {
    const k = key ?? runFailure?.key;
    if (k) {
      setDismissed((c) => {
        if (c.includes(k)) return c;
        const next = [...c, k].slice(-80);
        writeStored("kulo:dismissed-failures", next);
        return next;
      });
    }
    setActionError(null);
    hub.clearError();
  };
  const visibleMessageCount = useMemo(() => respMsgs.reduce((n, m) => n + (isVisibleMessageRow(m, hub.showProcess) ? 1 : 0), 0), [respMsgs, hub.showProcess]);
  const sceneReady = entryReady || hub.offlineCacheLoaded || viewingHistory || messages.length > 0 || nav.createdId === activeId;
  const earlier = useEarlierMessages({
    scrollRef,
    streamKey,
    enabled: !mode && !pid && !localTopics.selected && (connected || hub.offlineCacheLoaded) && sceneReady,
    connected: connected || hub.offlineCacheLoaded,
    canLoadHistory,
    loading: viewingHistory ? nav.loading : hub.historyLoading,
    cursorKey: historyCursorKey,
    visibleCount: visibleMessageCount,
    firstMessageId: respMsgs[0]?.id,
    suppressed: nav.locating || Boolean(nav.jump),
    isSuppressed: () => chatNavRef.current || scrollLatestRef.current,
    nearBottomRef,
    fetchPage: async ({ beforeCommit }) => {
      if (!viewingHistory) return hub.loadEarlierMessages({ beforeCommit });
      const cur = navRef.current.win;
      if (!cur || navRef.current.loading || cur.beforeEntryId === undefined) return;
      const startScope = rt.current.scope;
      setNav((c) => ({ ...c, loading: true }));
      try {
        const page = await kuloRest.getTopicHistory(cur.topicId, cur.beforeEntryId);
        if (rt.current.scope !== startScope) return;
        if (page.conversationId !== undefined && cur.conversationId !== undefined && page.conversationId !== cur.conversationId) return;
        if (!hub.acceptPage(page, cur.topicId)) return;
        const older = threadPageItems(page.messages, cur.beforeEntryId, cur.messages, hub.threadProjection?.tombstones ?? [], m => m.id);
        beforeCommit();
        setNav((c) => (c.win === cur ? { ...c, win: { ...cur, ...page, beforeEntryId: page.beforeEntryId, messages: mergeLocatedMessages(older, cur.messages) } } : c));
      } finally {
        setNav((c) => ({ ...c, loading: false }));
      }
    },
    onManualError: toastErr("加载历史失败", "Could not load history"),
  });
  cancelEarlierRef.current = earlier.cancelPendingAnchor;
  checkEarlierRef.current = () => earlier.onScrollCheck();

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const next = computeChatScrollState({
      metrics: { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
      nearThreshold: 120, showButtonThreshold: 180, navigating: chatNavRef.current, scrollingToLatest: scrollLatestRef.current,
    });
    nearBottomRef.current = next.nearBottom;
    scrollLatestRef.current = next.scrollingToLatest;
    setShowToBottom(next.showToBottom);
    earlier.onScrollCheck();
  };
  const onScrollUpIntent = () => earlier.onScrollCheck(true);
  const toLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    chatNavRef.current = false;
    clearNav();
    nearBottomRef.current = true;
    setShowToBottom(false);
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scrollLatestRef.current = smooth && el.scrollHeight - el.scrollTop - el.clientHeight > 2;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  };
  const loadEarlier = () => earlier.loadEarlier("manual");
  const isEditingSubmission = useCallback((sub: PendingSubmissionBackup) => {
    const edit = editSubRef.current.get(scopedKey(sub.draftKey, sub.outboxScope));
    return edit?.id === submissionKey(sub) && edit.sequence === sub.localSequence && edit.scope === sub.outboxScope;
  }, [scopedKey]);
  const onDeleteSubmission = useCallback(async (sub: PendingSubmissionBackup) => {
    if (sub.envelope.type !== "chat.send" || sub.state !== "failed" || !sub.localSequence || !sub.outboxScope || sub.outboxScope !== rt.current.scope) {
      throw new Error(t("这条未发送的消息已变更，请重新选择。", "This unsent message changed. Select it again."));
    }
    await hub.discardFailedWs(submissionKey(sub), sub.outboxScope, sub.localSequence);
  }, [hub.discardFailedWs]);
  const recoverSub = (sub: PendingSubmissionBackup) => {
    if (sub.state !== "failed" || !sub.outboxScope || !sub.localSequence || sub.outboxScope !== scope) return;
    const key = scopedKey(sub.draftKey, sub.outboxScope);
    const id = submissionKey(sub);
    if (isEditingSubmission(sub)) return focusRef(composerRef);
    if (sub.envelope.type === "chat.send") {
      setMentions(key, restoreMentions(sub.rawUserText, sub.envelope, rt.current.drafts[key] ?? "", rt.current.mentions.get(key)));
    }
    editSubRef.current.set(key, { id, sequence: sub.localSequence, scope: sub.outboxScope });
    editRevRef.current++;
    setDrafts((c) => restoreComposerDraft(c, key, sub.rawUserText));
    setReplyDrafts((c) => restoreReplyDraft(c, key, sub.envelope.replyTo));
    atts.restoreAttachments(key, sub.draftAttachments);
    hub.clearError();
    focusRef(composerRef);
  };
  const openTopic = (id: string, source?: "created") => {
    const open = () => {
      leaveToChat();
      selectTopic(id, source);
      requestAnimationFrame(() => void (!document.querySelector(".kulo-topic-rename") && composerRef.current?.focus()));
    };
    if (source !== "created") return ws.runGuarded(open);
    // Keep the editor over the previous chat until guarded navigation runs.
    return new Promise<void>(done => ws.runGuarded(() => { open(); done(); }, done));
  };
  const navigate = (dest: ConversationDestination) => {
    if (dest.messageId === undefined) return openTopic(dest.topicId);
    ws.runGuarded(() => {
      navReq.current?.abort();
      const ctrl = (navReq.current = new AbortController());
      const srcView = rt.current.view;
      setNav((c) => ({ ...c, locating: true }));
      const loaded = dest.topicId === activeId && visibleMessageId(timeline.transcript, respMsgs, dest.messageId!) !== undefined;
      const req = loaded ? Promise.resolve(undefined) : kuloRest.getTopicMessageWindow(dest.topicId, dest.messageId!, ctrl.signal);
      void req.then((res) => {
        if (ctrl.signal.aborted || rt.current.view !== srcView) return;
        const latestConv = rt.current.topics.find((i) => i.id === dest.topicId)?.conversationId;
        if (res?.conversationId !== undefined && latestConv !== undefined && res.conversationId !== latestConv) return;
        if (res && dest.topicId === activeId && !hub.acceptPage(res, activeId)) return;
        leaveToChat();
        earlier.cancelPendingAnchor();
        nearBottomRef.current = false;
        skipAnchorRef.current = true;
        if (dest.topicId !== activeId) selectTopic(dest.topicId);
        setNav((c) => ({ ...c, ...(res ? { win: res } : {}), jump: dest }));
      }).catch((e: unknown) => void (!ctrl.signal.aborted && rt.current.view === srcView && toast.danger(errMsg(e, "无法定位原消息", "Could not locate the original message"))))
        .finally(() => void (navReq.current === ctrl && setNav((c) => ({ ...c, locating: false }))));
    });
  };
  const openFromNotify = useCallback((id: string, current: () => boolean) => {
    const expired = () => void toast.danger(t("通知已失效或访问权限已变更。", "The notification expired or access changed."));
    if (!current()) return expired();
    ws.runGuarded(() => {
      if (!current()) return expired();
      if (dirty) ws.bumpEpoch();
      leaveToChat();
      selectTopic(id);
      focusComposerIfUnblocked(composerRef);
    });
  }, [ws.runGuarded, dirty, ws.bumpEpoch, leaveToChat, selectTopic, composerRef]);
  const changeAssistant = async (id: string, change: TopicAssistantChange) => {
    const draft = topicDrafts.isLocal(id) ? await topicDrafts.ensure(id, { draft: true }) : undefined;
    const tid = draft?.id ?? id;
    const accept = (topic: TopicSummary) => setTopics(c => c.map(i => {
      if (i.id !== tid || i.conversationId !== topic.conversationId || (i.assistantRevision ?? 0) > (topic.assistantRevision ?? 0)) return i;
      return topic;
    }));
    try {
      accept(await kuloRest.patchTopic(tid, draft ? { ...change, expectedConversationId: draft.conversationId } : change));
    } catch (error) {
      if (error instanceof KuloApiError && error.code === "topic_assistant_changed") {
        const current = (await kuloRest.listTopics()).items.find(i => i.id === tid);
        if (current) accept(current);
      }
      throw error;
    }
  };
  const patchTopic = async (id: string, p: { title?: string; pinned?: boolean; archived?: boolean }) => {
    try {
      const tid = topicDrafts.isLocal(id) ? (await topicDrafts.ensure(id)).id : id;
      const updated = await kuloRest.patchTopic(tid, p);
      setTopics((c) => c.map((i) => (i.id === tid ? updated : i)));
      if (p.archived && updated.archived) ws.onTopicArchived?.(tid);
      if (p.archived && id === activeId) selectTopic("root");
    } catch (e) {
      toast.danger(errMsg(e, "更新话题失败", "Could not update the topic"));
    }
  };
  const deleteTopic = async (id: string, stopTasks = false) => {
    try {
      if (topicDrafts.isLocal(id)) return topicDrafts.discard(id);
      await kuloRest.deleteTopic(id, stopTasks);
    } catch (e) {
      toast.danger(errMsg(e, "删除话题失败", "Could not delete the topic"));
      throw e;
    }
    if (scope !== rt.current.scope) return;
    markDeleted(id);
    setTopics((c) => c.filter((tp) => tp.id !== id));
    if (id === activeId) selectTopic("root");
    toast.success(t("话题已删除", "Topic deleted"));
  };
  const sole = singleWorkspaceReply(live);
  const turnTarget = {
    ...(activeId === "root" && rootConvId !== undefined ? { expectedConversationId: rootConvId } : {}),
    ...(sole ? { expectedConversationId: convId, expectedWorkspaceTurnId: sole.workspaceTurnId }
      : live.workspaceTurnId ? { expectedWorkspaceTurnId: live.workspaceTurnId } : {}),
  };
  const onWorkspaceControl: WorkspaceControl = async (type, expectedWorkspaceTurnId) => {
    const turn = live.workspaceTurns?.find(t => t.workspaceTurnId === expectedWorkspaceTurnId);
    if (!turn || !convId || !replyReady ||
      (type === "chat.retry" ? turn.busy || !turn.runFailure : !turn.busy && !turn.waitingFor)) {
      throw new Error(t("当前回复已更改，请刷新对话后重试。", "This reply changed. Refresh the conversation and try again."));
    }
    if (type === "chat.retry") await targetDevice.waitForPendingTargetDevice(activeId);
    if (scope !== rt.current.scope) throw new Error(t("中枢身份已更改。", "The Hub identity changed."));
    await hub.sendWsWithAck({ type, topicId: activeId, expectedConversationId: convId, expectedWorkspaceTurnId });
  };
  const retryTurn = async (retryOf?: RetryOf) => {
    if (!replyReady || retryingTurn || live.busy || live.workspaceTurns) return;
    if (retryOf && (!hub.targetedRetry || !convId || live.workspaceTurnId)) return;
    setRetryingTurn(true);
    setActionError(null);
    hub.clearError();
    try {
      await targetDevice.waitForPendingTargetDevice(activeId);
      if (retryOf) {
        if (scope !== rt.current.scope) throw new Error(t("中枢身份已更改。", "The Hub identity changed."));
        checkTarget(activeId);
        await hub.sendWsWithAck({ type: "chat.retry", topicId: activeId, expectedConversationId: convId, requestId: newDeliveryId("web"), retryOf });
      } else await hub.sendWsWithAck({ type: "chat.retry", topicId: activeId, ...turnTarget });
    }
    catch (e) { setActionError(errMsg(e, "重试请求失败", "Could not retry the request")); }
    finally { setRetryingTurn(false); }
  };
  const abort = !replyReady || (live.workspaceTurns && (!sole || !convId || viewingHistory)) ? undefined : () => {
    void hub.sendWsWithAck({ type: "chat.abort", topicId: activeId, ...turnTarget }).catch((e: unknown) => setActionError(errMsg(e, "停止生成失败", "Could not stop the response")));
    focusComposerIfUnblocked(composerRef);
  };
  const adjustCard = useCallback((card: UiCardSnapshot, values: UiValues) => {
    setCurrentDraft(cardAdjustmentDraft(card, values));
    focusRef(composerRef);
  }, [setCurrentDraft, composerRef]);
  const checkVoiceTarget = (target: VoiceCallTarget) => {
    checkComposer();
    if (target.groupRevision === undefined) return;
    const routes = hub.readChatRoutes?.() ?? hub;
    const origin = pid ? routes.tickets.find(ticket => ticket.id === pid)?.originTopicId : activeId;
    const current = routes.topics.find(topic => topic.id === origin)?.collaboration;
    if (origin !== target.topicId || current?.revision !== target.groupRevision || !target.callee
      || !current.members.includes(target.callee.id)) throw new Error(reselectMessage());
  };
  const voiceTarget = async () => {
    checkComposer();
    const topic = topicDrafts.isLocal(activeId) ? await topicDrafts.ensure(activeId) : activeTopic;
    return topicCallTarget(topic, topic?.id ?? activeId, topic?.title ?? activeTitle);
  };
  const clearWindow = useCallback(() => setNav((c) => ({ ...c, win: undefined })), []);

  return {
    localTopics, convId, streamKey, mainTitle, activeTitle, canLoadHistory, winLoading: nav.loading, locating: nav.locating,
    historyLoading: earlier.loading, historyError: earlier.error, historyAutoPaused: earlier.autoPaused,
    // A new topic can show its empty layout before the first snapshot. Read receipts still wait for the Hub.
    sceneReady,
    messages, turns, setCurrentDraft, targetDevice, sideQuestion, showToBottom,
    chatNavRef, scrollLatestRef, runFailure, dismissFailure, retryingTurn, topError, onScroll, onScrollUpIntent, toLatest,
    loadEarlier, recoverSub, openTopic, navigate, openFromNotify, changeAssistant, patchTopic, deleteTopic, retryTurn, abort, voiceTarget,
    submissionSlice: {
      connected, outboxReady: hub.outboxReady, deliveryScope: scope, activeTopicId: activeId, activeTopic, topics, checkTarget,
      rootConversationId: rootConvId, workspaceTurnId: live.workspaceTurnId, topicDrafts, currentDraftKey: draftKey, currentConversationDraftKey: convDraftKey,
      getCurrentDraft, getCurrentMentions: () => rt.current.mentions.get(draftKey),
      currentReply: reply, currentAttachments: curAtts, draftEditRevisionRef: editRevRef, editingSubmissionRef: editSubRef,
      selectedTargetDeviceId: targetDevice.selectedTargetDeviceId, persistedTargetDeviceId: targetDevice.persistedTargetDeviceId,
      topicTargetOverrides: targetDevice.topicTargetOverrides, setTopicTargetOverrides: targetDevice.setTopicTargetOverrides,
      waitForPendingTargetDevice: targetDevice.waitForPendingTargetDevice, viewingHistory, clearMessageWindow: clearWindow,
      captureSeenSpeech: () => visibleSpeechIds(respMsgs, scrollRef.current),
      nearBottomRef, setShowToBottom, consumeDraft, setReplyDrafts,
      removeAttachment: atts.removeAttachment, setActionError, clearError: hub.clearError, selectTopic,
      enqueueWs: hub.enqueueWs, retryQueuedWs: hub.retryQueuedWs, waitForQueuedAck: hub.waitForQueuedAck,
      discardFailedWs: hub.discardFailedWs, sendWsWithAck: hub.sendWsWithAck, deviceJoin, onSideQuestionSubmit: sideQuestion.openFromBtw,
    },
    composerProps: {
      isSendDisabled: !hub.settings,
      textareaRef: composerRef, draftText: draft, draftRevision: draftRev, replyTo: reply, onCancelReply: () => setReply(undefined),
      draftMentions: rt.current.mentions.get(draftKey), mentionGroup: activeTopic?.collaboration,
      onDraftTextChange: onDraftChange, attachments: curAtts, checkVoiceTarget,
      voiceScope: scope, voiceCallTarget: topicCallTarget(activeTopic, activeId, activeTitle),
      onEnqueueFiles: (files: FileList | File[]) => {
        if (!rt.current.draftBindings.has(draftKey)) rt.current.draftBindings.set(draftKey, rt.current.binding);
        atts.enqueueFiles(draftKey, files, checkComposer);
      },
      onRemoveAttachment: (id: string) => {
        atts.removeAttachment(draftKey, id);
        if (!rt.current.drafts[draftKey] && curAtts.every((a) => a.localId === id)) editSubRef.current.delete(draftKey);
      },
      onRetryAttachment: (id: string) => atts.retryAttachment(draftKey, id, checkComposer),
      onCancelAttachment: (id: string) => atts.cancelAttachment(draftKey, id),
    },
    msgListProps: {
      isEditingSubmission, onDeleteSubmission,
      responseMessages: respMsgs, pendingMessages: timeline.pending, pendingSubmissions: pendingSubs, activeTopicId: activeId,
      agentName: sh.agentName, connected: replyReady, deliveryScope: scope, showProcess: hub.showProcess, viewingHistory, live,
      outboxReady: hub.outboxReady, deliveryStatusNow: statusNow, lastPausedMessageId: live.workspaceTurns?.length ? undefined : lastPausedId,
      onWorkspaceControl,
      visibleFailureNoticeId: runFailure?.notice?.id,
      onResumeReply: hub.targetedRetry && convId && !live.workspaceTurns && !live.workspaceTurnId && !retryingTurn ? retryTurn : undefined,
      animateMessageEntry: animMsg, animateLiveEntry: animLive, onReply: replyTo, onSideQuestion: sideQuestion.openFromSelection, onAdjustCard: adjustCard,
    },
  };
}
