/** Workbench settings, ticket projection, overlays, and keyboard shortcuts. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import { toast } from "@heroui/react";
import {
  previewText, redactDeviceInvitationText, type AssistantItemAction, type AssistantItemView, type ConnectionWorkspaceSnapshot,
  type KuloSettingsView, type LiveStreamState, type SettingsAssistantContext, type TicketCardView, type TopicSummary,
} from "@kulo/protocol";
import { isCatAppearance, resolveCanonicalAvatarId, syncAvatarCatalogFromHub, useAvatarCatalog } from "../../components/cat-catalog";
import { getCatPreferences, saveCatPreferences } from "../../components/cat-preferences";
import {
  DEFAULT_USER_AVATAR, getUserProfilePreferences, isUserAvatarValue, saveUserProfilePreferences,
} from "../../components/user-profile-preferences";
import { errMsg, getAuthTokenFromUrl, kuloRest, readStored, writeStored, type AssistantWorkspaceView, type TicketDetailSnapshot, type useKuloHubConnection } from "../../kulo-api";
import type { PreviewableImage } from "../../kulo-composer";
import { getLanguage, hasStoredLanguage, setLanguage, translate as t } from "../../kulo-i18n";
import { useWorkspaceSnapshot } from "../../lib/async-hooks";
import { messageQuote } from "../chat/message-actions";
import { listenAll } from "../chat/message-motion";
import { getFrozenTargetUnavailableReason, type ModalFooterComposerTarget, type PreviewCommandContextValue } from "../chat/modal-footer-composer";
import { blockerDraftKey, newDeliveryId, type ChatViewItem, type PendingSubmissionBackup } from "../chat/reliable-outbox";
import { ComputerPreviewClient, EMPTY_PREVIEW_STATE, type PreviewSocket } from "../computer-preview/preview-client";
import { unfinishedTicket, type ProjectNavigationRequest } from "../projects/project-model";
import { isAddImagePrompt, isImageRoutingPrompt, type CapabilityView, type ImageAssistantRequest } from "../settings/capability-views";
import type { ConnectionPrepare } from "../settings/connections-module";
import { syncPresentationLanguage } from "../settings/language-sync";
import type { SettingsAssistantEntryIntent } from "../settings/settings-assistant-actions";
import { acceptSettingsSnapshot, SETTINGS_MODULES, type SettingsModuleId } from "../settings/settings-helpers";
import { isCollection, modulePage, SETTINGS_PAGES, settingsLink, type SettingsPage } from "../settings/settings-pages";
import { useHomeCollections } from "../tasks/use-home-collections";
import { settingsSaveActivity } from "../settings/settings-save-activity";
import { useCapabilitiesWorkspace } from "../settings/use-capabilities-workspace";
import { useSettingsAssistant } from "../settings/use-settings-assistant";
import { useSettingsNavigation } from "../settings/use-settings-navigation";
import { hasBlockingOverlay, hasNonEmptyTextSelection, isEditableKeyboardTarget, resolveKeyboardShortcut, type AppShortcutCommand } from "../shortcuts/shortcuts";
import type { SystemPermissionEntry } from "../system-permissions/system-permissions";
import { isTaskUnfinished, taskReviewTitle } from "../tasks/task-model";
import type { TaskChatReturn } from "../tasks/task-model";
import { useTicketReview } from "../tasks/use-ticket-review";
import { transitionSettingsLayout } from "./settings-transition";
import { readSettingsRailWidth, writeSettingsRailWidth, type WindowSizeClass } from "./workbench-shell";

export { errMsg, readStored as readStoredPref, writeStored as writeStoredPref };
export type HubConnection = ReturnType<typeof useKuloHubConnection>;
export type ConversationSearchScope = "all" | "current";
export interface ShellNavState {
  sizeClass: WindowSizeClass; settingsMode: boolean; setSettingsMode: Dispatch<SetStateAction<boolean>>;
  settingsDirty: boolean; setSettingsDirty: Dispatch<SetStateAction<boolean>>;
  setSheet: Dispatch<SetStateAction<"left" | "right" | undefined>>; projectedTicketId?: string;
  setProjectedTicketId: Dispatch<SetStateAction<string | undefined>>;
  setActionError: Dispatch<SetStateAction<string | null>>; leaveToChat: () => void;
}
export const focusRef = (ref: RefObject<HTMLTextAreaElement | null>, preventScroll = false) =>
  void requestAnimationFrame(() => ref.current?.focus(preventScroll ? { preventScroll: true } : undefined));

interface SettingsNav {
  module: SettingsModuleId; page: SettingsPage; capView: CapabilityView; voiceReq: boolean;
  target?: SettingsAssistantContext["target"]; intent: SettingsAssistantEntryIntent | null;
  perm: SystemPermissionEntry | null; imgReq?: ImageAssistantRequest; focusSeq: number; epoch: number; prep: boolean;
}
const PERMS = new Set(["microphone", "accessibility", "screen"]);
const activeOutbox = (s: string) => s === "queued" || s === "sending";
const fallbackDetail = (c: TicketCardView): TicketDetailSnapshot => ({
  ticket: { ...c, commandId: c.id, goal: c.userSummary ?? c.title, scope: c.workspaceDir, workerConversationId: 0, runEpoch: 1 },
  transcript: [], live: { busy: c.status === "running" || c.status === "pausing", activeTools: [], queuedCount: 0 },
});

export function useSettingsRailCollapsed() {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const collapsedByDefault = /Macintosh|Linux/.test(ua) && !/Android|Mobile/.test(ua);
  // The previous version wrote "false" on every fresh mount, even before settings were opened.
  const key = collapsedByDefault ? "kulo:settings-right-collapsed:v2" : "kulo:settings-right-collapsed";
  const [collapsed, setCollapsed] = useState(() => {
    const stored = readStored<unknown>(key, null);
    return typeof stored === "boolean" ? stored : collapsedByDefault;
  });
  const previous = useRef(collapsed);
  useEffect(() => {
    if (previous.current === collapsed) return;
    previous.current = collapsed;
    writeStored(key, collapsed);
  }, [key, collapsed]);
  return [collapsed, setCollapsed] as const;
}

export function useWorkbenchSettings(hub: HubConnection, sh: ShellNavState) {
  const { connected, subscriptionsReady, settings, setSettings, settingsAssistant: sa, sendWs, sendWsWithAck } = hub;
  const { sizeClass, settingsMode: mode, setSettingsMode: setMode, settingsDirty: dirty, setSettingsDirty: setDirty, setSheet, setProjectedTicketId: setTicket } = sh;
  const [rightCollapsed, setRightCollapsed] = useSettingsRailCollapsed();
  const [railWidth, setRailWidth] = useState<number | null>(readSettingsRailWidth);
  const home = useHomeCollections(connected);
  const taskRefresh = useMemo(() => ({}), [hub.tickets, hub.assistantItems, hub.projects, hub.topics, hub.capabilitiesUpdateVersion, settings?.globalRevision]);
  const [nav, setNav] = useState<SettingsNav>({ module: "appearance", page: "appearance", capView: "image", voiceReq: false, intent: null, perm: null, focusSeq: 0, epoch: 0, prep: false });

  const patchNav = useCallback((p: Partial<SettingsNav>) => setNav((c) => ({ ...c, ...p })), []);
  const navGuard = useSettingsNavigation(dirty, mode);
  const runGuarded = navGuard.navigate;
  const acceptSettings = useCallback((next: KuloSettingsView) => setSettings((c) => acceptSettingsSnapshot(c, next)), [setSettings]);
  const bumpEpoch = useCallback(() => setNav((c) => ({ ...c, epoch: c.epoch + 1 })), []);
  const resetShell = (m: boolean) => {
    setSheet(undefined);
    setDirty(false);
    if (m) setTicket(undefined);
    setMode(m);
  };
  const revealAsst = () => {
    setNav((c) => ({ ...c, focusSeq: c.focusSeq + 1 }));
    if (sizeClass === "expanded") setRightCollapsed(false);
    else setSheet("right");
  };
  const enterTarget = (module: SettingsModuleId, opts?: { page?: SettingsPage; voice?: boolean; intent?: SettingsAssistantEntryIntent | null; perm?: SystemPermissionEntry; capView?: CapabilityView }) => {
    const page = opts?.page ?? modulePage(module, opts?.intent?.intent);
    if (isCollection(page)) return home.openCollection(page);
    resetShell(true);
    setNav((c) => ({
      ...c, page, module: SETTINGS_PAGES[page][1], epoch: dirty ? c.epoch + 1 : c.epoch, voiceReq: Boolean(opts?.voice), target: undefined,
      capView: opts?.capView ?? c.capView,
      intent: opts?.intent ?? null,
      ...(opts?.perm ? { perm: opts.perm } : {}),
    }));
  };

  const rt = useRef({
    imgSeq: 0, dirty, synced: false, adopted: false,
    adoptedAvatar: undefined as string | undefined,
    adoptedUserAvatar: undefined as string | undefined,
    adoptedUserName: undefined as string | undefined,
    sizeClass, revealAsst, enterTarget, runGuarded,
  });
  Object.assign(rt.current, { dirty, sizeClass, revealAsst, enterTarget, runGuarded });

  useEffect(() => {
    const follow = () => {
      const page = settingsLink(new URL(window.location.href));
      if (!page || hasBlockingOverlay(document, { allowSelector: '[data-kulo-overlay="workbench-drawer"]' })) return;
      rt.current.runGuarded(() => rt.current.enterTarget(SETTINGS_PAGES[page][1], { page }));
    };
    follow();
    return listenAll([[window, "hashchange", follow], [window, "popstate", follow]]);
  }, []);
  useEffect(() => {
    if (!mode || nav.module !== "capabilities" || nav.capView !== "image") patchNav({ imgReq: undefined });
    if (!mode || nav.module !== "permissions") patchNav({ perm: null });
  }, [mode, nav.module, nav.capView, patchNav]);
  useEffect(() => writeSettingsRailWidth(railWidth), [railWidth]);
  useEffect(() => (!mode ? undefined : listenAll([[window, "beforeunload", (e) => {
    if (!rt.current.dirty && !settingsSaveActivity.getSnapshot()) return;
    e.preventDefault();
    (e as BeforeUnloadEvent).returnValue = "";
  }]])), [mode]);
  useEffect(() => listenAll([
    [window, "kulo:system-permission-help", (e) => {
      const d = (e as CustomEvent).detail as Partial<SystemPermissionEntry> | null;
      if (!d || typeof d !== "object" || !PERMS.has(d.kind ?? "")) return;
      if (d.envId !== undefined && (typeof d.envId !== "string" || !d.envId || d.envId.length > 256)) return;
      rt.current.runGuarded(() => rt.current.enterTarget("permissions", { intent: null, perm: { id: crypto.randomUUID(), kind: d.kind!, ...(d.envId ? { envId: d.envId } : {}) } }));
    }],
  ]), []);
  const avatarCatalog = useAvatarCatalog();
  useEffect(() => {
    if (connected) void syncAvatarCatalogFromHub();
  }, [connected]);
  useEffect(() => {
    if (!connected || !settings) return;
    const hubLang = settings.blocks.presentation.value.language;
    if (hubLang) {
      rt.current.synced = true;
      if (!rt.current.adopted && !hasStoredLanguage()) {
        rt.current.adopted = true;
        setLanguage(hubLang);
      }
    } else if (!rt.current.synced) {
      rt.current.synced = true;
      void syncPresentationLanguage(settings, getLanguage(), acceptSettings);
    }
    const rawHubAvatar = settings.blocks.presentation.value.avatar;
    const hubAvatar = rawHubAvatar ? resolveCanonicalAvatarId(rawHubAvatar) : rawHubAvatar;
    if (hubAvatar && isCatAppearance(hubAvatar) && hubAvatar !== rt.current.adoptedAvatar) {
      rt.current.adoptedAvatar = hubAvatar;
      if (getCatPreferences().appearance !== hubAvatar) saveCatPreferences({ appearance: hubAvatar });
    }
    const rawHubUserAvatar = settings.blocks.presentation.value.userAvatar;
    const hubUserAvatar = rawHubUserAvatar ? resolveCanonicalAvatarId(rawHubUserAvatar) : rawHubUserAvatar;
    const userAvatarValid = isUserAvatarValue(hubUserAvatar);
    if (!rawHubUserAvatar || userAvatarValid || avatarCatalog.source === "server") {
      const resolvedUserAvatar = userAvatarValid ? hubUserAvatar : avatarCatalog.defaultUserAvatar || DEFAULT_USER_AVATAR;
      if (hubUserAvatar !== rt.current.adoptedUserAvatar) {
        rt.current.adoptedUserAvatar = hubUserAvatar;
        if (getUserProfilePreferences().userAvatar !== resolvedUserAvatar) {
          saveUserProfilePreferences({ userAvatar: resolvedUserAvatar });
        }
      }
    }
    const hubUserName = settings.blocks.presentation.value.userName ?? "";
    if (hubUserName !== rt.current.adoptedUserName) {
      rt.current.adoptedUserName = hubUserName;
      if (getUserProfilePreferences().userName !== hubUserName) {
        saveUserProfilePreferences({ userName: hubUserName });
      }
    }
  }, [connected, settings, acceptSettings, avatarCatalog.version, avatarCatalog.source, avatarCatalog.defaultUserAvatar]);

  const onNavAsst = useCallback((entry: SettingsAssistantEntryIntent) => new Promise<void>((resolve, reject) => {
    const dest = SETTINGS_MODULES.find((i) => i.id === entry.module);
    if (!dest) return reject(new Error(t("当前界面不支持此设置页面，请更新客户端。", "Update the client to open this settings page.")));
    rt.current.runGuarded(() => {
      rt.current.enterTarget(dest.id, { intent: entry.intent || entry.tab ? entry : null });
      resolve();
    }, () => reject(new Error(t("已取消打开设置。", "Opening settings was cancelled."))));
  }), []);

  const asstCtrl = useSettingsAssistant({
    enabled: mode, module: nav.module, target: nav.module === "capabilities" || nav.module === "connections" ? nav.target : undefined,
    focusRequest: nav.focusSeq, onClearTarget: () => patchNav({ target: undefined }), hasUnsavedChanges: dirty,
    connected: subscriptionsReady, snapshot: sa, sendWs, sendWsWithAck, setError: hub.setSettingsAssistantError, onNavigate: onNavAsst,
  });
  const caps = useCapabilitiesWorkspace({ enabled: mode, active: mode && nav.module === "capabilities", connected, clientId: asstCtrl.clientId, updateVersion: hub.capabilitiesUpdateVersion ?? 0, assistantBusy: sa.live.busy });
  const conns = useWorkspaceSnapshot<ConnectionWorkspaceSnapshot>({
    enabled: mode && (nav.module === "connections" || nav.module === "machines" || nav.module === "capabilities"),
    connected,
    poll: mode && nav.module === "connections",
    pollMs: 2500,
    assistantBusy: sa.live.busy,
    deps: [asstCtrl.clientId],
    load: (signal) => kuloRest.getConnectionsWorkspace(asstCtrl.clientId, signal),
    fallbackError: t("加载连接失败", "Failed to load connections"),
    onInactive: (cur) => (cur && cur.inputs.length > 0 ? { ...cur, inputs: [] } : cur),
  });
  const asstWs = useWorkspaceSnapshot<AssistantWorkspaceView>({
    enabled: mode && nav.module === "connections",
    connected,
    pollMs: 3000,
    assistantBusy: sa.live.busy,
    load: (signal) => kuloRest.getAssistantWorkspace(signal),
    fallbackError: t("加载实时感知状态失败", "Failed to load ambient awareness status"),
  });

  const prepareConn: ConnectionPrepare = async (fields) => {
    if (!connected) throw new Error(t("与中枢连接已断开。", "Disconnected from the hub."));
    patchNav({ prep: true });
    try {
      const res = await kuloRest.prepareConnection({ clientId: asstCtrl.clientId, ...fields });
      patchNav({ module: "connections", page: "connections", target: res.connectionId ? { kind: "connection", id: res.connectionId } : undefined });
      revealAsst();
      await conns.refresh();
    } finally {
      patchNav({ prep: false });
    }
  };
  const reqCapAsst = (target?: NonNullable<SettingsAssistantContext["target"]>, prompt?: string) => {
    patchNav({ target });
    revealAsst();
    const imgCap = target?.kind === "capability" && caps.snapshot?.capabilities.find((i) => i.id === target.id && i.kind === "image");
    if (imgCap || (nav.capView === "image" && (isAddImagePrompt(prompt) || isImageRoutingPrompt(prompt)))) {
      return patchNav({ capView: "image", imgReq: { id: ++rt.current.imgSeq, action: isImageRoutingPrompt(prompt) ? "routing" : "configure", capabilityId: imgCap ? imgCap.id : undefined } });
    }
    if (prompt) void asstCtrl.send(prompt, target ?? null);
  };

  const enter = (module?: SettingsModuleId) => transitionSettingsLayout("enter", () => {
    if (typeof module === "string") enterTarget(module, { page: modulePage(module) });
    else resetShell(true);
  });
  const exit = () => runGuarded(() => transitionSettingsLayout("exit", () => resetShell(false)));
  const selectPage = (page: SettingsPage) => {
    if (isCollection(page)) return home.openCollection(page);
    if (page === nav.page && mode) return setSheet(undefined);
    runGuarded(() => enterTarget(SETTINGS_PAGES[page][1], { page }));
  };
  const selectModule = (id: SettingsModuleId) => selectPage(modulePage(id));
  const clearNav = <K extends "intent" | "perm" | "imgReq">(k: K, empty: SettingsNav[K]) => (id: string | number) => setNav((c) => (c[k]?.id === id ? { ...c, [k]: empty } : c));
  const common = {
    module: nav.module, settings, envs: hub.envs, tickets: hub.tickets, connected, onSettingsUpdated: acceptSettings,
    capabilityView: nav.capView, connections: conns.snapshot, connectionPreparing: nav.prep, onConnectionPrepare: prepareConn, onConnectionsRefresh: conns.refresh,
  };
  const model = settings?.blocks.model.value;
  const needsChatSetup = model ? !model.mainBrain?.modelId.trim() && !model.defaultModel.trim() : hub.settingsLoadFailed;

  return {
    rightCollapsed, setRightCollapsed, railWidth, setRailWidth, module: nav.module, epoch: nav.epoch, bumpEpoch,
    ...home, taskRefresh, page: nav.page, selectPage, navGuard, runGuarded, acceptSettings, clientId: asstCtrl.clientId, enter, exit, selectModule,
    firstChat: needsChatSetup ? { settings, clientId: asstCtrl.clientId, onSettingsUpdated: acceptSettings, onOpenSettings: enter } : undefined,
    openModels: () => {
      sh.setActionError(null);
      runGuarded(() => enterTarget("models", { page: "models" }));
    },
    openVoice: () => runGuarded(() => enterTarget("capabilities", { voice: true, capView: "voice", page: "capabilities" })),
    boardProps: {
      ...common, page: nav.page, onSelectSettingsPage: selectPage, voiceSettingsRequested: nav.voiceReq,
      scheduledTaskActions: {
        canQueue: hub.outboxReady,
        stop: (ticketId: string) => sendWsWithAck({ type: "schedule.stop", ticketId }).then(() => undefined),
        delete: (ticketId: string) => sendWsWithAck({ type: "schedule.delete", ticketId }).then(() => undefined),
      },
      ticketsLoaded: hub.schedulesLoaded, projects: hub.projects, topicsLoaded: hub.topicsLoaded,
      snapshotError: hub.snapshotError, onSnapshotRefresh: hub.refreshSnapshot,
      onTopicRestored: (r: typeof hub.topics[number]) => hub.setTopics((c) => c.map((i) => (i.id === r.id ? r : i))),
      slots: hub.slots, onDirtyChange: setDirty, entryIntent: nav.intent, onIntentHandled: clearNav("intent", null),
      permissionEntry: nav.perm, onPermissionEntryHandled: clearNav("perm", null), clientId: asstCtrl.clientId,
      capabilities: caps.snapshot, capabilitiesLoading: caps.loading, capabilitiesError: caps.error, capabilityTarget: nav.target,
      capabilityRequestsDisabled: sa.live.busy || asstCtrl.sending || asstCtrl.unconfirmedSend || !hub.settingsAssistantLoaded,
      onCapabilityViewChange: (capView: CapabilityView) => patchNav({ capView }),
      onCapabilityRequest: reqCapAsst, onCapabilitiesRefresh: caps.refresh,
      connectionsLoading: conns.loading, connectionsError: conns.error, assistantWorkspace: asstWs.snapshot,
      onAssistantWorkspaceUpdated: asstWs.setSnapshot, onNavigateSettings: onNavAsst,
      onRequestAssistantPrompt: (prompt: string) => {
        patchNav({ target: undefined });
        revealAsst();
        void asstCtrl.send(prompt, null);
      },
    },
    railProps: {
      ...common, page: nav.page, assistant: sa, assistantLoaded: hub.settingsAssistantLoaded, assistantError: hub.settingsAssistantError,
      assistantControls: asstCtrl, capabilitiesWorkspace: caps.snapshot, capabilityInputs: caps.snapshot?.inputs,
      onCapabilityInputsChanged: caps.refresh, imageRequest: nav.imgReq, onImageRequestHandled: clearNav("imgReq", undefined),
    },
  };
}

export function useTicketProjection(
  hub: HubConnection,
  sh: ShellNavState & {
    projectedTicketRef: MutableRefObject<string | undefined>; setCollapsed: Dispatch<SetStateAction<{ left: boolean; right: boolean }>>;
    chatScrollRef: RefObject<HTMLDivElement | null>; returnChatScrollRef: MutableRefObject<TaskChatReturn | null>; composerRef: RefObject<HTMLTextAreaElement | null>;
  },
  ctx: { activeTopicId: string; mainChatTitle: string; draftKey: string; topics: readonly TopicSummary[]; pendingSubs: readonly PendingSubmissionBackup[]; selectTopic: (id: string) => void },
  runGuarded: (action: () => void, onCancelled?: () => void) => void,
) {
  const { tickets, outboxRecords: outbox, inspectedTicket: insp, sendWs, sendWsWithAck } = hub;
  const { projectedTicketId: pid, setProjectedTicketId: setPid, projectedTicketRef: pRef, chatScrollRef, returnChatScrollRef: retRef, composerRef } = sh;
  const [title, setTitle] = useState("");
  const [projectNav, setProjectNav] = useState<ProjectNavigationRequest>();
  const rt = useRef({ tickets, lastInsp: undefined as string | undefined });
  rt.current.tickets = tickets;

  const ticketById = useMemo(() => new Map(tickets.map((i) => [i.id, i])), [tickets]);
  const card = pid ? ticketById.get(pid) : undefined;
  const review = useTicketReview(hub, pid, card);
  const guarded = Boolean(review.view);
  const detail = !pid || guarded ? null : insp?.ticket.id === pid ? insp : card ? fallbackDetail(card) : null;
  const syncKey = !pid ? "" : card ? `${card.status}:${card.updatedAt}:${card.subagentSummary?.revision ?? 0}` : "missing";
  const inspect = (id: string) => void sendWs({ type: "ticket.inspect", ticketId: id, requestId: `inspect:${id}:${Date.now()}` });

  useEffect(() => {
    if (!pid || guarded || !hub.subscriptionsReady) {
      rt.current.lastInsp = undefined;
      return;
    }
    if (rt.current.lastInsp !== pid) {
      rt.current.lastInsp = pid;
      return inspect(pid);
    }
    const timer = window.setTimeout(() => inspect(pid), 300);
    return () => window.clearTimeout(timer);
  }, [pid, syncKey, hub.subscriptionsReady, sendWs, guarded]);

  const isSteer = (s: PendingSubmissionBackup) => s.envelope.type === "ticket.steer" && s.draftKey === ctx.draftKey;
  const failedSub = !guarded ? ctx.pendingSubs.find((s) => isSteer(s) && s.state === "failed") : undefined;
  const pendingSub = ctx.pendingSubs.findLast((s) => isSteer(s) && s.state !== "failed" && s.state !== "accepted");
  const pendRec = detail && outbox.find((r) => r.metadata?.draftKey === blockerDraftKey(detail.ticket) && r.envelope.type === "ticket.steer" && activeOutbox(r.state));
  const pendingAnswer = pendRec?.envelope.type === "ticket.steer" ? { text: pendRec.envelope.text, commandId: pendRec.envelope.commandId } : undefined;
  const pendingStop = Boolean(detail && outbox.some((r) => r.envelope.type === "ticket.stop" && r.envelope.ticketId === detail.ticket.id && activeOutbox(r.state)));

  const projProject = hub.projects.find((p) => p.id === detail?.ticket.projectId);
  const topicTaskCount = tickets.filter((i) => (i.originTopicId ?? "root") === ctx.activeTopicId && unfinishedTicket(i)).length;
  const pendingResultCount = tickets.filter((i) => i.resultReview?.state === "unread").length;
  const originId = detail?.ticket.originTopicId ?? "root";
  const originTopic = ctx.topics.find((tp) => tp.id === originId);
  const callProjId = detail?.ticket.projectId ?? originTopic?.projectId;
  const voiceTarget = { topicId: originId, title: originTopic?.master ? ctx.mainChatTitle : originTopic?.title || t("原始话题", "Original topic"), ...(callProjId ? { projectId: callProjId } : {}) };

  const project = (id: string, nextTitle?: string) => runGuarded(() => {
    if (!pid && chatScrollRef.current) retRef.current = { topicId: ctx.activeTopicId, top: chatScrollRef.current.scrollTop, requested: false };
    sh.leaveToChat();
    hub.clearInspectError();
    setPid(id);
    setTitle(nextTitle ?? "");
    if (!review.open(id)) inspect(id);
  });
  const close = useCallback(() => {
    if (retRef.current) retRef.current.requested = true;
    setPid(undefined);
    hub.setInspectedTicket(null);
    hub.clearInspectError();
    focusRef(composerRef, true);
  }, [setPid, hub.setInspectedTicket, hub.clearInspectError, composerRef, retRef]);

  const closeTicket = async (id: string, reason: string, stopFirst = false) => {
    const target = stopFirst ? rt.current.tickets.find((i) => i.id === id) : undefined;
    if (target && isTaskUnfinished(target)) await sendWsWithAck({ type: "ticket.stop", ticketId: id, reason });
    await sendWsWithAck({ type: "ticket.close", ticketId: id, kind: "obsolete", reason });
    if (pRef.current === id) close();
  };
  const ignore = (id: string) => closeTicket(id, "用户忽略");
  const archive = (id: string) => closeTicket(id, "用户归档", true);

  const answerBlocker = async (id: string, answer: string, commandId: string, optId?: string) => {
    if (!detail) return;
    const ans = redactDeviceInvitationText(answer);
    const dk = blockerDraftKey(detail.ticket);
    const ex = outbox.find((r) => r.envelope.type === "ticket.steer" && r.metadata?.draftKey === dk && r.envelope.text === ans && r.envelope.decisionOptionId === optId && activeOutbox(r.state));
    await hub.waitForQueuedAck(ex ?? await hub.enqueueWs({ type: "ticket.steer", ticketId: id, text: ans, ...(optId ? { decisionOptionId: optId } : {}), commandId }, { draftKey: dk, topicId: originId, rawUserText: ans }, hub.deliveryScope));
  };
  const onItemAction = async (item: AssistantItemView, action: AssistantItemAction) => {
    const ack = await sendWsWithAck({ type: "assistant.item_action", itemId: item.id, expectedRevision: item.revision, action, commandId: newDeliveryId(`assistant:${item.id}:${action}`) }, action === "confirm_action" ? 35_000 : 15_000);
    if (action === "promote_to_topic" && ack.topicId) {
      sh.leaveToChat();
      ctx.selectTopic(ack.topicId);
    }
  };
  const retry = () => {
    if (!pid || review.open(pid)) return;
    hub.clearInspectError();
    inspect(pid);
  };
  const shared = {
    connected: hub.connected, canQueueActions: hub.outboxReady, externalClients: hub.settings?.externalClients, envs: hub.envs,
    defaultProvider: hub.settings?.blocks.model.value.defaultProvider, defaultModel: hub.settings?.blocks.model.value.defaultModel,
    onRetry: (ticketId: string) => sendWsWithAck({ type: "ticket.retry", ticketId }).then(() => undefined),
    onStop: (ticketId: string, reason?: string) => sendWsWithAck({ type: "ticket.stop", ticketId, reason: reason?.trim() || "手动停止" }).then(() => undefined),
    onResumeOverride: (ticketId: string, body: Parameters<typeof kuloRest.resumeTicketOverride>[1]) => kuloRest.resumeTicketOverride(ticketId, body).then(() => undefined),
  };
  const errMatch = Boolean(pid && hub.inspectError?.ticketId === pid);
  const showProject = (projectId: string) => {
    setProjectNav((c) => ({ projectId, sequence: (c?.sequence ?? 0) + 1 }));
    if (sh.sizeClass === "compact") sh.setSheet("left");
    else sh.setCollapsed((c) => ({ ...c, left: false }));
  };

  return {
    openProject: (id: string) => runGuarded(() => {
      sh.leaveToChat();
      showProject(id);
    }),
    ticketById, title: guarded ? taskReviewTitle(card?.resultReview) : title, projectNav, clearProjectNav: () => setProjectNav(undefined),
    card: guarded ? undefined : card, aboutTitle: detail?.ticket.title && previewText(detail.ticket.title), pendingResultCount,
    reviewView: review.view ?? (errMatch ? { state: "error" as const, message: hub.inspectError?.message } : { state: "loading" as const }),
    failedSub, pendingSub, topicTaskCount, previewTarget: { topicId: originId, conversationId: originTopic?.conversationId },
    voiceTarget, project, close, retry, archive,
    projectionProps: detail ? {
      ...shared, detail, detailLoading: Boolean(pid && insp?.ticket.id !== pid && !errMatch), detailError: errMatch ? hub.inspectError?.message ?? null : null,
      onRetryInspect: retry, pendingAnswer, pendingStop, roleLabel: card?.roleLabel ?? detail.ticket.role,
      onAnswerBlocker: answerBlocker, onArchiveClose: ignore, onDefer: close,
      projectName: projProject?.name, deviceName: hub.envs.find((e) => e.id === detail.ticket.envId)?.name,
      onOpenProject: projProject ? () => showProject(projProject.id) : undefined,
      onOpenOrigin: originTopic && !originTopic.deletedAt ? () => {
        close();
        ctx.selectTopic(originId);
      } : undefined,
    } : null,
    railProps: {
      ...shared, tickets, assistantItems: hub.assistantItems, onAssistantItemAction: onItemAction, projectedTicketId: pid,
      completedTaskDisplayHours: hub.settings?.blocks.executor.value.completedTaskDisplayHours, loaded: hub.ticketsLoaded,
      snapshotVersion: hub.ticketSnapshotVersion, onProject: project, onIgnore: ignore, onArchive: archive,
    },
  };
}

export function computerPreviewSocketUrl(topicId: string) {
  const u = new URL("/ws/computer-preview", window.location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.searchParams.set("topicId", topicId);
  const tok = getAuthTokenFromUrl();
  if (tok) u.searchParams.set("token", tok);
  return u.toString();
}

function useComputerPreview(topicId: string, enabled: boolean, surfaceVisible = true) {
  const client = useMemo(() => new ComputerPreviewClient({ connect: () => new WebSocket(computerPreviewSocketUrl(topicId)) as unknown as PreviewSocket }), [topicId]);
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot, () => EMPTY_PREVIEW_STATE);
  useEffect(() => client.setSurfaceVisible(surfaceVisible), [client, surfaceVisible]);
  useEffect(() => {
    if (!enabled) return;
    client.start();
    const onVis = () => client.setPageVisible(document.visibilityState !== "hidden");
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      client.close();
    };
  }, [client, enabled]);
  return { client, state };
}

export function useWorkbenchOverlays(p: { connected: boolean; deliveryScope?: string; settingsMode: boolean; rightExpanded: boolean; sendWsWithAck: HubConnection["sendWsWithAck"] }) {
  const [search, setSearch] = useState<{ open: boolean; scope: ConversationSearchScope; ver: number }>({ open: false, scope: "all", ver: 0 });
  const [lightbox, setLightbox] = useState<PreviewableImage | null>(null);
  const setSearchOpen = useCallback((open: boolean) => setSearch((c) => ({ ...c, open })), []);
  const openSearch = useCallback((scope: ConversationSearchScope) => setSearch((c) => ({ open: true, scope, ver: c.ver + 1 })), []);
  useEffect(() => setSearchOpen(false), [p.deliveryScope, setSearchOpen]);
  const preview = useComputerPreview("*", p.connected && !p.settingsMode, !p.settingsMode && p.rightExpanded);
  const stopPreview = useCallback((ticketId: string) => p.sendWsWithAck({ type: "ticket.stop", ticketId, reason: "手动停止" }).then(() => undefined), [p.sendWsWithAck]);
  const previewBinding = useMemo(() => ({ state: preview.state, client: preview.client, onStop: stopPreview }), [preview.state, preview.client, stopPreview]);
  return {
    searchOpen: search.open, setSearchOpen, searchScope: search.scope, searchVer: search.ver, openSearch,
    lightbox, setLightbox, closeLightbox: () => setLightbox(null), preview, stopPreview, previewBinding,
    openPreview: (id: string) => preview.client.openModal(id),
  };
}

export function usePreviewCommandContextValue({ topicId, conversationId, connected, topics, onSendToTopic }: {
  topicId: string; conversationId?: number; connected: boolean; topics: readonly TopicSummary[]; onSendToTopic: (target: ModalFooterComposerTarget, text: string) => Promise<void>;
}): PreviewCommandContextValue {
  const sendRef = useRef(onSendToTopic);
  sendRef.current = onSendToTopic;
  return useMemo(() => ({
    topicId, ...(conversationId !== undefined ? { conversationId } : {}), connected,
    getUnavailableReason: (target: ModalFooterComposerTarget) => getFrozenTargetUnavailableReason(target, { connected, topics }),
    onSendToTopic: (target: ModalFooterComposerTarget, text: string) => sendRef.current(target, text),
  }), [topicId, conversationId, connected, topics]);
}

function latestReply(live: LiveStreamState, messages: readonly ChatViewItem[]): string {
  if (live.busy && live.streamingText?.trim()) return live.streamingText.trim();
  const msg = messages.findLast((m) => m.role === "assistant" && messageQuote(m).text.trim());
  return msg ? messageQuote(msg).text.trim() : "";
}

export function useWorkbenchShortcuts(params: {
  ov: Pick<ReturnType<typeof useWorkbenchOverlays>, "searchOpen" | "searchScope" | "setSearchOpen" | "openSearch">;
  settingsMode: boolean; projectedTicketId?: string; topics: readonly TopicSummary[]; live: LiveStreamState;
  responseMessages: readonly ChatViewItem[]; runGuarded: (action: () => void, onCancelled?: () => void) => void;
  onCreateTopic: () => void | Promise<void>; onEnterSettings: () => void; onExitSettings: () => void;
  onTogglePanel: (side: "left" | "right") => void; onOpenChatTopic: (topicId: string) => void;
  onCloseProjection: () => void; onAbortGeneration: () => void; onSaveActive: () => void;
}): void {
  const ref = useRef(params);
  ref.current = params;
  useEffect(() => {
    const run = (cmd: AppShortcutCommand): boolean => {
      const p = ref.current;
      const inChat = !p.settingsMode && !p.projectedTicketId;
      if (cmd === "search-conversations" || cmd === "find-in-conversation") {
        if ((cmd === "find-in-conversation" && !inChat) || hasBlockingOverlay(document, { allowSelector: '[data-kulo-overlay="conversation-search"]' })) return false;
        if (cmd === "search-conversations" && p.ov.searchOpen && p.ov.searchScope === "all") p.ov.setSearchOpen(false);
        else p.ov.openSearch(cmd === "find-in-conversation" ? "current" : "all");
        return true;
      }
      if (cmd === "toggle-left-panel" || cmd === "toggle-right-panel") {
        if (hasBlockingOverlay(document, { allowSelector: '[data-kulo-overlay="workbench-drawer"]' })) return false;
        p.onTogglePanel(cmd === "toggle-left-panel" ? "left" : "right");
        return true;
      }
      if (cmd === "stop-generation") {
        if (!inChat || !p.live.busy) return false;
        p.onAbortGeneration();
        return true;
      }
      if (hasBlockingOverlay(document)) return false;
      if (cmd === "new-topic") p.runGuarded(() => void p.onCreateTopic());
      else if (cmd === "open-settings") (p.settingsMode ? p.onExitSettings : p.onEnterSettings)();
      else if (cmd === "open-main-chat") p.onOpenChatTopic(p.topics.find((tp) => tp.master)?.id ?? "root");
      else if (cmd === "save-active") {
        if (!p.settingsMode) return false;
        p.onSaveActive();
      } else if (cmd === "copy-last-reply") {
        const latest = inChat && !hasNonEmptyTextSelection(window, document) ? latestReply(p.live, p.responseMessages) : "";
        if (!latest) return false;
        void navigator.clipboard.writeText(latest).then(() => toast.success(t("已复制最新回复", "Copied latest reply")), () => toast.danger(t("复制失败，请选择文字复制", "Copy failed. Select the text to copy it.")));
      } else return false;
      return true;
    };
    const onEsc = (e: globalThis.KeyboardEvent): boolean => {
      const p = ref.current;
      if (hasBlockingOverlay(document)) return false;
      if (p.projectedTicketId) {
        p.onCloseProjection();
        return true;
      }
      if (!p.settingsMode) return false;
      const ed = isEditableKeyboardTarget(e.target) ? e.target : isEditableKeyboardTarget(document.activeElement) ? document.activeElement : null;
      if (ed) {
        const box = document.querySelector<HTMLElement>("main.kulo-workbench-main");
        if (box && box !== ed) box.focus({ preventScroll: true });
        else ed.blur();
      } else p.onExitSettings();
      return true;
    };
    const desk = typeof window === "undefined" ? undefined : window.kuloDesktop?.onCommand;
    const unsub = desk?.((c) => void run(c));
    const unbind = listenAll([[document, "keydown", ((e: globalThis.KeyboardEvent) => {
      const a = resolveKeyboardShortcut(e, { platform: typeof navigator === "undefined" ? "" : navigator.platform, desktopManaged: typeof desk === "function" });
      if (a && (a === "escape-layer" ? onEsc(e) : run(a))) e.preventDefault();
    }) as EventListener]]);
    return () => {
      unbind();
      unsub?.();
    };
  }, []);
}
