import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Alert, Button, Card, Popover, Table } from "@heroui/react";
import {
  inspectSensitiveText, isMainBrainProviderId, redactSecrets, redactSensitiveText,
  type CapabilitiesWorkspaceSnapshot as CapWs, type ChatDisplayItem, type ConnectionRecordView as ConnRec,
  type ConnectionWorkspaceSnapshot as ConnWs, type EnvNodeDescriptor, type KuloSettingsView,
  type MemoryServiceSnapshot as MemSnap, type SettingsAssistantAction as Act,
  type SettingsAssistantConversation as Conv, type SettingsAssistantSnapshot as Snap,
  type SetupInputRequest, type TicketCardView,
} from "@kulo/protocol";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { StatusAlert } from "../../components/ui-primitives";
import { kuloRest } from "../../kulo-api";
import { AttachmentLightbox, composerPlaceholder, KuloComposer, UserAttachmentList, type PreviewableImage } from "../../kulo-composer";
import { describeLocalizedKuloError } from "../../kulo-error";
import { translate as t, useI18n } from "../../kulo-i18n";
import { KuloIcon } from "../../kulo-icon";
import { KuloMarkdown } from "../../kulo-markdown";
import { ConnectedMessageContent } from "../chat/connected-message-content";
import { MessageMotion, StreamingMessage } from "../chat/message-motion";
import { KuloThinkingIndicator } from "../chat/thinking-indicator";
import { useChatAutoScroll } from "../chat/use-chat-autoscroll";
import { cardAdjustmentDraft } from "../genui/card-value-summary";
import { AppearanceCustomizationCard } from "./appearance-customization-card";
import { CapabilitySetupInputs, visibleSetupInputs } from "./capability-setup-inputs";
import type { CapabilityView, ImageAssistantRequest } from "./capability-views";
import { ConnectionFollowup } from "./connection-followup";
import { ConnectionSetupInputs } from "./connection-setup-inputs";
import type { ConnectionPrepare } from "./connections-module";
import { ExternalAgentConnectCard } from "./external-agent-connect-card";
import { createImageDraftConfig, imageConfigFromCapability, ImageCapabilityEditor } from "./image-capability-editor";
import { ImageProviderPicker } from "./image-provider-picker";
import { ImageRoutingEditor } from "./image-routing-editor";
import { MemoryServiceDialogue } from "./memory-service-dialogue";
import { memoryEvents, takeMemoryAssistantPrefill } from "./memory-service-models";
import { modelConfigurationApi, ModelConfigurationCard, readModelSaveEnvelope } from "./model-configuration-card";
import { getSettingsAssistantShortcuts, settingsAssistantGreeting, type SettingsAssistantShortcut as Shortcut } from "./settings-assistant-actions";
import "./settings-assistant-initial-state.css";
import type { SettingsPage } from "./settings-pages";
import { settingsModuleTitle, type SettingsModuleId } from "./settings-helpers";
import { actionBtn, bindMapRef, focusLater, statusChip } from "./settings-shared-utils";
import type { SettingsAssistantControls } from "./use-settings-assistant";

const LazyTaskDispatchCard = lazy(() => import("../../kulo-tasks").then((m) => ({ default: m.TaskDispatchCard })));
type LocalInfo = { title: string; text: string; error?: boolean; scope?: SettingsModuleId };
type ImageAction = Extract<Shortcut, { kind: "image" }>["action"];
type ImagePanel = "draft" | "discovery" | "routing";
type DecideKind = "confirm" | "reject" | "undo" | "client-applied";
interface UiState {
  preview?: PreviewableImage; confirm?: Act; followup?: ConnRec;
  model?: "connect" | "calibrate" | "diagnose"; agent?: "client" | "personal"; dismissed?: string;
  imgSel?: { key: string; panel: ImagePanel | null };
  imgErr?: { action: ImageAction; capabilityId?: string; message: string };
  imgPrep?: ImageAction; info?: LocalInfo;
}

const useIsoLayout = typeof window !== "undefined" ? useLayoutEffect : useEffect;
const UPLOAD_MENU_KINDS = ["image", "file"] as const;
const CARD_CLS = "gap-2 rounded-2xl p-3";
const noop = () => {};
const appearanceName = (m: string) => (m === "system" ? t("跟随系统", "System") : m === "light" ? t("浅色", "Light") : t("深色", "Dark"));
const secBtn = (label: string, onPress: () => void, o?: { isDisabled?: boolean; isPending?: boolean }) =>
  actionBtn(label, onPress, { variant: "secondary", ...o });
const ACT_STATUS = {
  submitted: ["已提交", "Submitted"], applied: ["已完成", "Completed"],
  undone: ["已撤销", "Undone"], rejected: ["已取消", "Cancelled"],
} as const;
const focusEnd = (ref: RefObject<HTMLTextAreaElement | null>, len?: number) => {
  const el = ref.current;
  if (!el) return;
  el.focus();
  const pos = len ?? el.value.length;
  el.setSelectionRange(pos, pos);
};
function actionStatusLabel(a: Act): string {
  if (a.historical) return t("历史记录", "Historical record");
  if (a.status === "pending") return a.requiresConfirmation ? t("待确认", "Awaiting confirmation") : t("待应用", "Awaiting application");
  const pair = ACT_STATUS[a.status as keyof typeof ACT_STATUS];
  return pair ? t(pair[0], pair[1]) : t("未完成", "Incomplete");
}

function NoteCard({ label, row, content, err, role, footer, footerEnd }: {
  label?: string; row?: boolean; content: ReactNode; err?: string; role?: "status"; footer?: ReactNode; footerEnd?: boolean;
}) {
  return (
    <Card variant="secondary" aria-label={label} className={row ? "flex-row items-center justify-between gap-2 rounded-2xl p-3" : CARD_CLS}>
      <Card.Content role={role} className={err === "self" ? "text-sm text-danger" : "text-sm"}>{content}</Card.Content>
      {err && err !== "self" && <Card.Content role="alert" className="text-xs text-danger">{err}</Card.Content>}
      {footer && <Card.Footer className={footerEnd ? "justify-end" : undefined}>{footer}</Card.Footer>}
    </Card>
  );
}

function AssistantActionCard({ action, connected, clientId, pendingId, onDecide, onSelect }: {
  action: Act; connected: boolean; clientId: string; pendingId: string | null;
  onDecide: (a: Act, d: DecideKind) => Promise<boolean>; onSelect: (a: Act) => void;
}) {
  const { kind, status, title, changes, error, historical, canUndo } = action;
  const locked = !connected || pendingId !== null;
  const own = action.clientId === clientId;
  if (kind === "appearance-customization" && action.customization) {
    return (
      <AppearanceCustomizationCard
        proposal={action.customization} expectedCurrent={action.previousCustomization ?? null}
        historical={Boolean(historical || ["rejected", "undone", "failed"].includes(status))} applied={status === "applied"} disabled={locked || !own}
        onApply={() => onDecide(action, "client-applied")} onCancel={() => onDecide(action, "reject")} onUndo={canUndo ? () => onDecide(action, "undo") : undefined}
      />
    );
  }
  return (
    <Card variant="secondary" className={CARD_CLS} aria-label={title}>
      <Card.Header className="gap-1">
        <div className="flex items-start justify-between gap-2">
          <Card.Title className="text-sm font-medium">{title}</Card.Title>
          {statusChip(actionStatusLabel(action), undefined, "shrink-0 text-xs")}
        </div>
        {action.description && <Card.Description className="text-xs">{action.description}</Card.Description>}
      </Card.Header>
      {changes.length > 0 && <Card.Content className="space-y-1 text-xs text-muted">{changes.map((ch, i) => <p key={i}>{ch}</p>)}</Card.Content>}
      {error && <Card.Content role="alert" className="break-words text-xs text-danger">{redactSecrets(error)}</Card.Content>}
      {!historical && (
        <Card.Footer className="justify-end gap-2">
          {status === "pending" && action.requiresConfirmation && (
            <>
              <Button size="sm" variant="tertiary" isDisabled={locked} onPress={() => void onDecide(action, "reject")}>{t("取消", "Cancel")}</Button>
              {secBtn(t("查看并确认", "Review and confirm"), () => onSelect(action), { isDisabled: locked })}
            </>
          )}
          {status === "pending" && !action.requiresConfirmation && !own && (
            <span className="text-xs text-muted">{t("等待原窗口应用", "Awaiting application in the original window")}</span>
          )}
          {status === "submitted" && action.clientOperation === "leave-device" && own && !pendingId
            && secBtn(t("继续断开连接", "Continue disconnecting"), () => onSelect(action), { isDisabled: !connected })}
          {status === "applied" && canUndo && actionBtn(t("撤销", "Undo"), () => void onDecide(action, "undo"), {
            isPending: pendingId === action.id, isDisabled: locked || (kind === "appearance" && !own),
          })}
        </Card.Footer>
      )}
    </Card>
  );
}

function renderMessageBody(msg: ChatDisplayItem, ctx: {
  connected: boolean; topicKey: string; tickets: TicketCardView[];
  onProject?: (id: string, title?: string) => void; onPreview: (img: PreviewableImage) => void; onAdjust: (draft: string) => void;
}): ReactNode {
  if (msg.role === "user") {
    const cls = "mc-user-message min-w-0 max-w-[90%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-default px-3.5 py-2 text-default-foreground";
    return (
      <div className="flex justify-end">
        <div className={msg.attachments?.length ? `${cls} w-full` : cls}>
          <UserAttachmentList attachments={msg.attachments} onPreviewImage={ctx.onPreview} />
          {redactSensitiveText(msg.text, [], { definiteOnly: !inspectSensitiveText(msg.text).saveRequested })}
        </div>
      </div>
    );
  }
  if (msg.role === "relay") return null;
  if (msg.role === "dispatch" && msg.dispatch) {
    return (
      <Suspense fallback={null}>
        <LazyTaskDispatchCard dispatch={msg.dispatch} liveTicket={ctx.tickets.find((i) => i.id === msg.dispatch!.ticketId)} onProject={ctx.onProject ?? noop} />
      </Suspense>
    );
  }
  if (msg.parts?.length || msg.attachments?.length) {
    return (
      <article className="min-w-0">
        <ConnectedMessageContent
          item={msg} connected={ctx.connected} conversationKey={ctx.topicKey} contentOnly
          onPreviewImage={ctx.onPreview} onAdjust={(card, vals) => ctx.onAdjust(cardAdjustmentDraft(card, vals))}
        />
      </article>
    );
  }
  return msg.text.trim()
    ? <article className={msg.role === "system_note" ? "text-xs text-muted" : "min-w-0"}><KuloMarkdown text={msg.text} /></article>
    : null;
}

function SettingsAssistantHistory({ snapshot: { conversations, topicId }, loaded, disabled, error, onSelect, onDelete }: {
  snapshot: Snap; loaded: boolean; disabled: boolean; error: string | null;
  onSelect: (topicId: string) => Promise<boolean>; onDelete: (topicId: string) => Promise<boolean>;
}) {
  const { locale } = useI18n();
  const [open, setOpen] = useState(false), [remove, setRemove] = useState<Conv | null>(null), [deleting, setDeleting] = useState(false);
  const delBtns = useRef(new Map<string, HTMLButtonElement>());
  const dialogRef = useRef<HTMLDivElement>(null);
  const restore = useRef<string | null | undefined>(undefined);
  const fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const histAria = t("设置对话历史", "Settings conversation history"), histTitle = t("历史会话", "Conversation history"), newTitle = t("新对话", "New conversation");
  const deleteSelected = async () => {
    if (!remove || deleting || disabled) return;
    const idx = conversations.findIndex((c) => c.topicId === remove.topicId);
    const next = conversations[idx + 1] ?? conversations[idx - 1];
    setDeleting(true);
    try {
      if (await onDelete(remove.topicId)) {
        restore.current = next?.topicId ?? null;
        setRemove(null);
      }
    } finally { setDeleting(false); }
  };
  return (
    <>
      <Popover isOpen={open} onOpenChange={(next) => { if (!remove) setOpen(next); }}>
        <Button size="sm" variant="ghost" isIconOnly aria-label={histAria} isDisabled={!loaded}>
          <span title={histTitle}><KuloIcon name="history" size={18} /></span>
        </Button>
        <Popover.Content placement="top end" className="w-96 max-w-[calc(100vw-2rem)]">
          <Popover.Dialog ref={dialogRef} aria-label={histAria}>
            <Popover.Heading className="mb-2">{histTitle}</Popover.Heading>
            {error && !remove && <p role="alert" className="mb-2 break-words text-xs text-danger">{error}</p>}
            <Table onKeyDownCapture={(e) => {
              if (e.key === "Escape" && !remove) {
                e.stopPropagation();
                setOpen(false);
              }
            }}>
              <Table.ScrollContainer className="scrollbar max-h-80 overflow-y-auto">
                <Table.Content
                  aria-label={t("设置历史会话", "Past settings conversations")} selectionMode="none"
                  keyboardNavigationBehavior="arrow" escapeKeyBehavior="none" className="w-full table-fixed"
                >
                  <Table.Header>
                    <Table.Column id="conversation" isRowHeader>{t("会话", "Conversation")}</Table.Column>
                    <Table.Column id="actions" className="w-16">{t("操作", "Actions")}</Table.Column>
                  </Table.Header>
                  <Table.Body renderEmptyState={() => <p className="px-3 py-4 text-sm text-muted">{t("暂无历史会话", "No conversations yet")}</p>}>
                    {conversations.map((conv) => {
                      const { topicId: id, updatedAt, module: mod } = conv;
                      const title = conv.title || newTitle;
                      const cur = id === topicId;
                      const metaLine = [cur ? t("当前", "Current") : "", updatedAt > 0 ? fmt.format(updatedAt) : "", mod ? settingsModuleTitle(mod) : ""]
                        .filter(Boolean).join(" · ");
                      return (
                        <Table.Row
                          key={id} id={id} isDisabled={disabled} textValue={title} aria-current={cur ? "true" : undefined}
                          aria-label={t(`加载设置对话：${title}`, `Load settings conversation: ${title}`)}
                          onAction={() => (cur ? setOpen(false) : void onSelect(id).then((ok) => { if (ok) setOpen(false); }))}
                        >
                          <Table.Cell className="min-w-0">
                            <span className="block truncate text-sm" title={title}>{title}</span>
                            <p className="truncate text-xs text-muted">{metaLine}</p>
                          </Table.Cell>
                          <Table.Cell>
                            <Button
                              size="sm" variant="ghost" isIconOnly isDisabled={disabled} ref={bindMapRef(delBtns, id)}
                              aria-label={t(`删除设置对话：${title}`, `Delete settings conversation: ${title}`)} onPress={() => setRemove(conv)}
                            ><span title={t("删除会话", "Delete conversation")}><KuloIcon name="delete" size={16} /></span></Button>
                          </Table.Cell>
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table.Content>
              </Table.ScrollContainer>
            </Table>
          </Popover.Dialog>
        </Popover.Content>
      </Popover>
      <ConfirmDialog
        open={remove !== null} confirmLabel={t("删除", "Delete")} isPending={deleting} isConfirmDisabled={disabled}
        title={t(`删除「${remove?.title || newTitle}」？`, `Delete “${remove?.title || "New conversation"}”?`)}
        description={
          <div className="space-y-2">
            <p>{t("这段会话将从历史列表移除。已应用的设置和后台任务会保留。",
              "This conversation will be removed from history. Applied settings and background tasks are kept.")}</p>
            {error && <p role="alert" className="break-words text-danger">{error}</p>}
          </div>
        }
        onCancel={() => {
          restore.current = remove?.topicId;
          setRemove(null);
        }}
        onConfirm={() => void deleteSelected()}
        onCloseComplete={() => {
          const tid = restore.current;
          restore.current = undefined;
          if (tid === undefined) return;
          focusLater(() => focusLater(() => {
            const el = tid ? delBtns.current.get(tid) : undefined;
            (el && !el.disabled ? el : dialogRef.current)?.focus();
          }));
        }}
      />
    </>
  );
}

export function SettingsAssistantPanel(p: {
  page?: SettingsPage; module: SettingsModuleId; agentName: string; settings: KuloSettingsView | null; envs: EnvNodeDescriptor[];
  tickets?: TicketCardView[]; onProjectTicket?: (ticketId: string, title?: string) => void;
  onSettingsUpdated?: (next: KuloSettingsView) => void; snapshot: Snap; loaded: boolean; connected: boolean;
  error: string | null; controls: SettingsAssistantControls; capabilityInputs?: SetupInputRequest[];
  capabilityView?: CapabilityView; capabilitiesWorkspace?: CapWs | null; imageRequest?: ImageAssistantRequest;
  onImageRequestHandled?: (id: ImageAssistantRequest["id"]) => void; onCapabilityInputsChanged?: () => void;
  connections?: ConnWs | null; connectionPreparing?: boolean; onConnectionPrepare?: ConnectionPrepare;
  onConnectionsRefresh?: () => void; memoryServiceSnapshot?: MemSnap | null;
}) {
  useI18n();
  const {
    module, settings, envs, snapshot, loaded, connected, error, controls: c,
    capabilitiesWorkspace: ws, capabilityInputs = [], tickets = [], connections: conns,
  } = p;
  const { clientId, switchingConversation: switching, pendingActionId } = c;
  const { messages, actions, live, topicId } = snapshot;
  const [ui, setUi] = useState<UiState>({});
  const [modelSt, setModelSt] = useState(() => ({
    refresh: 0, draftKey: null as string | null, saveKey: readModelSaveEnvelope(clientId)?.commandId ?? "",
  }));
  const patch = (next: Partial<UiState>) => setUi((cur) => ({ ...cur, ...next }));
  const showInfo = (title: string, text: string, extra?: { error?: boolean; scope?: SettingsModuleId; followup?: undefined }) =>
    patch({ ...(extra && "followup" in extra ? { followup: undefined } : {}), info: { title, text, error: extra?.error, scope: extra?.scope } });
  const closePanel = (next: Partial<UiState>) => {
    patch(next);
    composerRef.current?.focus();
  };
  const focusComposer = () => focusLater(() => composerRef.current?.focus());
  const focusDraftEnd = (n?: number) => focusLater(() => focusEnd(composerRef, n));
  const confirmation = (ui.confirm && actions.find((a) => a.id === ui.confirm!.id)) ?? ui.confirm ?? null;
  const scrollRef = useRef<HTMLDivElement>(null), imageCardRef = useRef<HTMLDivElement>(null), composerRef = useRef<HTMLTextAreaElement>(null), nearBottomRef = useRef(true);
  const meta = useRef({
    consumedImg: undefined as string | undefined, imageAnchor: false, prevTopic: topicId, prevStream: false,
    setDraft: c.setDraft, msgEntries: { topicId, ready: loaded, ids: new Set(messages.map((m) => m.id)) },
  });
  meta.current.setDraft = c.setDraft;

  const animateIds = new Set<number>();
  if (loaded && meta.current.msgEntries.ready && meta.current.msgEntries.topicId === topicId) {
    for (const m of messages) {
      if (!meta.current.msgEntries.ids.has(m.id) && !(m.role === "assistant" && meta.current.prevStream)) animateIds.add(m.id);
    }
  }
  useIsoLayout(() => {
    meta.current.msgEntries = { topicId, ready: loaded, ids: new Set(messages.map((m) => m.id)) };
    meta.current.prevStream = Boolean(live.busy && live.streamingText);
  }, [topicId, loaded, messages, live.busy, live.streamingText]);

  const busy = c.sending || switching || live.busy || c.unconfirmedSend, modelVal = settings?.blocks.model.value;
  const hasModel = Boolean(modelVal?.defaultModel.trim()), hasApiProvider = (modelVal?.customProviders?.length ?? 0) > 0;
  const formsOnly = !hasModel && isMainBrainProviderId(modelVal?.mainBrain?.provider);
  const hasDraft = Boolean(c.draft || c.attachments.length);
  const isDark = (c.resolvedAppearance ?? c.appearance) === "dark";
  const visibleActions = actions.filter((a) => !(a.fromMainChat && a.kind === "navigate"));
  const hasConv = messages.length > 0 || visibleActions.length > 0 || live.busy;
  const modelRecKey = modelSt.saveKey ? `save:${modelSt.saveKey}` : (modelSt.draftKey ?? "");
  const showModelCard = module === "models" && (!p.page || p.page === "api") && (Boolean(ui.model) || ((modelSt.draftKey !== null || Boolean(modelSt.saveKey)) && ui.dismissed !== modelRecKey));
  const convDisabled = !connected || !loaded || busy || pendingActionId !== null;
  const shortcuts = getSettingsAssistantShortcuts(module, hasModel, c.appearance, p.capabilityView)
    .filter((s) => !formsOnly || (s.kind !== "ask" && s.kind !== "prefill"))
    .filter((s) => p.page !== "defaultAI" && (p.page !== "background" || s.id === "recommend-local-model")
      && (p.page !== "capabilities" || s.id !== "image-routing"));
  const imageView = module === "capabilities" && (p.capabilityView ?? "image") === "image";
  const imageDraft = ws?.imageSetup?.draft?.clientId === clientId ? ws.imageSetup.draft : undefined;
  const imageDiscovery = ws?.imageSetup?.discovery?.clientId === clientId ? ws.imageSetup.discovery : undefined;
  const imageKey = `${imageDraft?.id ?? ""}:${imageDiscovery?.id ?? ""}`;
  const autoPanel: ImagePanel | null = imageDraft && (!imageDiscovery || imageDraft.updatedAt >= imageDiscovery.createdAt) ? "draft" : imageDiscovery ? "discovery" : null;
  const imagePanel = ui.imgSel?.key === imageKey ? ui.imgSel.panel : autoPanel, imageDisabled = !connected || Boolean(ui.imgPrep) || busy;
  const lastUser = [...messages].reverse().find((i) => i.role === "user");
  const activeConnInput = conns?.inputs.find((i) => i.clientId === clientId && i.status === "pending");
  const nativeConnInput = conns?.applications?.some((app) => app.id === activeConnInput?.appId && app.authentication === "macos") ? activeConnInput?.id : undefined;
  const hasForm = Boolean(
    showModelCard || (imageView && (imagePanel || ui.imgPrep || ui.imgErr))
    || (module === "workers" && ui.agent) || (ui.info && (!ui.info.scope || ui.info.scope === module))
    || (module === "connections" && (activeConnInput || ui.followup))
    || (module === "capabilities" && (visibleSetupInputs(capabilityInputs, clientId, c.target).length > 0 || (!formsOnly && c.setupCompletion))),
  );
  const hasScrollContent = hasConv || hasForm || Boolean(c.localAppearance);
  const runFailure = !live.busy && live.runFailure
    ? describeLocalizedKuloError({ reason: live.runFailure.reason, detail: live.runFailure.detail, modelId: modelVal?.defaultModel }) : null;
  const failure = runFailure?.isUserAbort ? null : runFailure, safeError = error ? redactSecrets(error) : null;
  const remaining = new Map(visibleActions.map((a) => [a.id, a]));
  const timeline = messages.map((message) => ({
    message,
    actions: message.role === "assistant" ? (message.toolCalls ?? []).flatMap((call) => {
      const a = remaining.get(call.id);
      if (a) remaining.delete(call.id);
      return a ? [a] : [];
    }) : [],
  }));

  useChatAutoScroll({ scrollRef, nearBottomRef }, [
    messages, actions, live.streamingText, live.busy, Boolean(live.streamingThinking), live.activeTools.length,
    ui.info, c.localAppearance, capabilityInputs, c.target, c.setupCompletion, conns?.inputs,
    ui.followup, imageKey, imagePanel, ui.imgPrep, ui.imgErr, ui.agent,
  ]);
  useIsoLayout(() => {
    const scroll = scrollRef.current;
    const card = imageCardRef.current;
    if (!imageView || !imagePanel || ui.imgPrep || !scroll || !card) return;
    scroll.scrollTop += card.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    nearBottomRef.current = false;
    meta.current.imageAnchor = true;
  }, [imageView, imageKey, imagePanel, ui.imgPrep]);
  useEffect(() => {
    if (!c.focusRequest || nativeConnInput) return;
    const timer = setTimeout(() => focusEnd(composerRef), 0);
    return () => clearTimeout(timer);
  }, [c.focusRequest, nativeConnInput]);
  useEffect(() => {
    if (module !== "identity") return;
    const receive = () => {
      const draft = takeMemoryAssistantPrefill();
      if (draft === null) return;
      meta.current.setDraft(draft);
      focusDraftEnd(draft.length);
    };
    const off = memoryEvents.on("prefill", receive);
    receive();
    return off;
  }, [module]);
  useEffect(() => { if (activeConnInput?.id) patch({ followup: undefined, info: undefined }); }, [activeConnInput?.id]);
  useEffect(() => { setUi((cur) => (cur.imgErr?.capabilityId || !cur.imgErr ? cur : { ...cur, imgErr: undefined })); }, [imageKey]);
  useEffect(() => {
    const saveKey = readModelSaveEnvelope(clientId)?.commandId ?? "";
    if (module !== "models" || !connected) return setModelSt((s) => ({ ...s, saveKey, draftKey: null }));
    setModelSt((s) => ({ ...s, saveKey }));
    const ctrl = new AbortController();
    void modelConfigurationApi.workspace(clientId, ctrl.signal).then((mws) => {
      if (ctrl.signal.aborted) return;
      const list = mws.drafts ?? (mws.draft ? [mws.draft] : []);
      setModelSt((s) => ({ ...s, draftKey: list.length ? list.map((i) => `${i.id}:${i.revision}`).join(",") : null }));
    }).catch((cause: unknown) => {
      if (!ctrl.signal.aborted) {
        showInfo(t("模型草稿未加载", "Model draft did not load"), redactSensitiveText(cause instanceof Error ? cause.message : String(cause)), { error: true });
      }
    });
    return () => ctrl.abort();
  }, [module, connected, clientId, messages.length, live.busy, modelSt.refresh]);
  useEffect(() => {
    const prev = meta.current.prevTopic;
    meta.current.prevTopic = topicId;
    setUi((cur) => (prev === null && cur.info?.scope === "workers" ? { info: cur.info } : {}));
    nearBottomRef.current = true;
  }, [topicId]);
  useEffect(() => { if (module !== "workers") patch({ agent: undefined }); }, [module]);

  const prepareImage = async (action: ImageAction, capabilityId?: string) => {
    if (imageDisabled || !ws) return;
    if (!capabilityId) c.clearTarget?.();
    patch({ imgErr: undefined });
    if (action === "routing") return patch({ imgSel: { key: imageKey, panel: "routing" } });
    patch({ imgPrep: action });
    try {
      if (action === "discover") {
        const discovery = await kuloRest.discoverImageModels(clientId);
        patch({ imgSel: { key: `${imageDraft?.id ?? ""}:${discovery.id}`, panel: "discovery" } });
      } else {
        const cap = capabilityId ? ws.capabilities.find((i) => i.id === capabilityId && i.kind === "image") : undefined;
        if (capabilityId && !cap) throw new Error(t("未找到图像模型，请刷新后重试。", "Image model not found. Refresh and try again."));
        if (cap && imageDraft && imageDraft.config.id !== cap.id) {
          patch({ imgSel: { key: imageKey, panel: "draft" } });
          throw new Error(t("先保存或取消当前图像配置，再编辑其他模型。", "Save or cancel the current image configuration before editing another model."));
        }
        const config = cap ? imageConfigFromCapability(ws, cap) : createImageDraftConfig(ws);
        const draft = imageDraft ?? await kuloRest.updateImageDraft({ clientId, config });
        patch({ imgSel: { key: `${draft.id}:${imageDiscovery?.id ?? ""}`, panel: "draft" } });
      }
      p.onCapabilityInputsChanged?.();
    } catch (cause) {
      const message = redactSensitiveText(cause instanceof Error ? cause.message : t("未能打开图像配置", "Unable to open image setup"));
      patch({ imgErr: { action, capabilityId, message } });
    } finally { patch({ imgPrep: undefined }); }
  };

  useEffect(function consumeImageRequest() {
    const req = p.imageRequest;
    if (!req || !imageView || imageDisabled || !ws) return;
    const key = `${clientId}:${req.id}`;
    if (meta.current.consumedImg === key) return;
    meta.current.consumedImg = key;
    p.onImageRequestHandled?.(req.id);
    nearBottomRef.current = true;
    void prepareImage(req.action, req.capabilityId);
  }, [p.imageRequest?.id, p.imageRequest?.action, p.imageRequest?.capabilityId, imageView, imageDisabled, ws, clientId, p.onImageRequestHandled]);

  const openModule = (targetModule: SettingsModuleId, idPrefix: string) => {
    void c.navigate({ id: `${idPrefix}-${Date.now()}`, module: targetModule }).catch((err) =>
      showInfo(t("未打开设置", "Settings did not open"), err instanceof Error ? err.message : t("打开设置失败", "Failed to open settings"), { error: true }));
  };
  const modelShortcut = (s: Extract<Shortcut, { kind: "model" }>) => ({
    direct: s.action === "connect" || s.action === "diagnose" || !hasModel,
    off: (s.action === "diagnose" || (s.action === "calibrate" && !hasModel)) && !hasApiProvider,
  });
  const isShortcutOff = (s: Shortcut) => {
    if (switching) return true;
    if (s.kind === "image") return imageDisabled || !ws;
    if (s.kind === "agent") return !connected;
    if (s.kind === "prefill") return !connected || !hasModel || !loaded;
    if (s.kind === "model") {
      const m = modelShortcut(s);
      if (m.direct) return !connected || m.off;
    }
    return !connected || busy || !hasModel || !loaded;
  };
  const handleShortcut = async (s: Shortcut) => {
    nearBottomRef.current = true;
    if (s.kind === "agent") patch({ info: undefined, agent: s.action });
    else if (s.kind === "model") {
      const m = modelShortcut(s);
      if (m.off) return;
      patch({ dismissed: undefined });
      if (m.direct) patch({ model: s.action });
      else if (s.prompt) await c.send(s.prompt);
    } else if (s.kind === "image") await prepareImage(s.action);
    else if (s.kind === "prefill") {
      c.setDraft(s.draft);
      focusDraftEnd(s.draft.length);
    } else if (s.kind === "ask") {
      if (module === "capabilities") c.clearTarget?.();
      await c.send(s.prompt, module === "capabilities" ? null : undefined);
    }
  };
  const decide = async (action: Act, d: DecideKind) => {
    const ok = await c.decide(action, d);
    if (ok) patch({ confirm: undefined });
    return ok;
  };
  const onConnCompleted = (conn: ConnRec) => {
    if (conn.kind === "ssh") return patch({ info: undefined, followup: conn });
    const needsOAuth = conn.kind === "mcp" && conn.mcpTransport === "http" && conn.mcpAuthMode === "oauth" && !conn.mcpOAuthAuthorized;
    const verified = (conn.kind === "app" || conn.kind === "mcp") && conn.status === "verified";
    showInfo(
      t("连接已保存", "Connection saved"),
      needsOAuth
        ? t(`「${conn.name}」已保存，请在左侧点击「授权登录」完成授权。`, `“${conn.name}” saved. Click Sign in on the left to authorize.`)
        : t(`「${conn.name}」${verified ? "已连接" : "已保存"}。`, `“${conn.name}” ${verified ? "connected" : "saved"}.`),
      { followup: undefined },
    );
    focusComposer();
  };
  const preview = (previewImage: PreviewableImage) => patch({ preview: previewImage });
  const ctxProps = { clientId, connected };
  const refreshConns = p.onConnectionsRefresh ?? noop;
  const refreshCaps = p.onCapabilityInputsChanged ?? noop;
  const renderAct = (a: Act) => (
    <AssistantActionCard key={a.id} action={a} {...ctxProps} pendingId={pendingActionId} onDecide={decide} onSelect={(confirm) => patch({ confirm })} />
  );
  const imgProps = ws ? {
    workspace: ws, ...ctxProps, disabled: imageDisabled, onChanged: refreshCaps,
    onClose: () => closePanel({ imgSel: { key: imageKey, panel: null } }),
  } : null;

  return (
    <section className="kulo-settings-assistant" aria-label={formsOnly ? t("常用设置", "Quick settings") : t("设置对话", "Settings conversation")} data-conversation-ready={loaded || undefined}>
      {module === "identity" && (!p.page || p.page === "service") && settings && (
        <MemoryServiceDialogue
          className="kulo-settings-assistant-pinned" {...ctxProps} settings={settings} initialSnapshot={p.memoryServiceSnapshot}
          refreshKey={`${settings.blocks.memory.revision}:${live.busy}:${actions.length}:${messages.length}`}
        />
      )}
      <div
        ref={scrollRef} className="kulo-settings-assistant-scroll"
        onScroll={() => {
          if (meta.current.imageAnchor) {
            meta.current.imageAnchor = false;
            return;
          }
          const el = scrollRef.current;
          if (el) nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
        }}
      >
        {formsOnly && !hasConv && !hasForm && (
          <div className="kulo-settings-assistant-intro">
            <p className="kulo-section-title">{t("常用设置", "Quick settings")}</p>
            {secBtn(isDark ? t("切换为浅色", "Switch to light") : t("切换为深色", "Switch to dark"),
              () => c.changeAppearance(isDark ? "light" : "dark"))}
            {module !== "connections" && secBtn(t("管理授权", "Manage access"), () => openModule("connections", "access"))}
          </div>
        )}
        {!formsOnly && !hasConv && !showModelCard && !(imageView && imagePanel) && !(module === "workers" && ui.agent) && (
          <div className="kulo-settings-assistant-intro">
            <p className="kulo-section-title">{settingsAssistantGreeting()}</p>
            {!hasModel && <p className="text-sm">{t("先连接一个模型，即可开始对话。", "Connect a model to start a conversation.")}</p>}
          </div>
        )}
        <div className="flex min-w-0 flex-col gap-3" role="log" aria-label={t("设置对话消息", "Settings conversation messages")} aria-relevant="additions text">
          {[...remaining.values()].map(renderAct)}
          {showModelCard && (
            <ModelConfigurationCard
              {...ctxProps} hasDefaultModel={hasModel || formsOnly} disabled={busy} initialAction={ui.model ?? "calibrate"}
              refreshKey={`${messages.length}:${live.busy}:${modelSt.refresh}`}
              onChanged={() => setModelSt((s) => ({ ...s, refresh: s.refresh + 1 }))} onClose={() => patch({ model: undefined, dismissed: modelRecKey })}
            />
          )}
          {timeline.map(({ message, actions: inline }) => {
            const body = renderMessageBody(message, {
              connected, topicKey: topicId ?? "settings", tickets, onProject: p.onProjectTicket, onPreview: preview,
              onAdjust: (d) => {
                c.setDraft(d);
                focusComposer();
              },
            });
            if (!body && inline.length === 0) return null;
            return (
              <MessageMotion key={message.id} scopeKey={topicId ?? "settings"} animateEntry={animateIds.has(message.id)}>{body}{inline.map(renderAct)}</MessageMotion>
            );
          })}
          {live.busy && (live.streamingText ? <StreamingMessage text={live.streamingText} /> : (
            <div className="flex items-center gap-2 py-1 text-xs text-muted">
              <KuloThinkingIndicator aria-label={t("设置助手思考中", "Settings assistant is thinking")} />
              {live.retrying ? t("正在重试…", "Retrying…") : t("思考中…", "Thinking…")}
            </div>
          ))}
          {c.localAppearance && (
            <NoteCard
              row footer={actionBtn(t("撤销", "Undo"), c.undoLocalAppearance)}
              content={<>{t("已切换为", "Switched to ")}{appearanceName(c.localAppearance.appearance)}</>}
            />
          )}
          {ui.info && (!ui.info.scope || ui.info.scope === module) && (
            <NoteCard label={ui.info.title} err={ui.info.error ? "self" : undefined} content={<KuloMarkdown text={ui.info.text} />} />
          )}
          {module === "workers" && ui.agent && (
            <ExternalAgentConnectCard
              key={`${clientId}:${ui.agent}`} mode={ui.agent} {...ctxProps} disabled={switching} envs={envs}
              onConnected={(res) => p.onSettingsUpdated?.(res.settings)} onClose={() => closePanel({ agent: undefined })}
            />
          )}
          {module === "connections" && conns && (
            <ConnectionSetupInputs
              inputs={conns.inputs} connections={conns.connections} {...ctxProps} available={conns.vault.available}
              localHost={conns.localHost} canManageHub={conns.canManageHub} applications={conns.applications}
              onChanged={refreshConns} onCancelled={focusComposer} onCompleted={onConnCompleted}
            />
          )}
          {module === "connections" && ui.followup && (
            <ConnectionFollowup
              key={`${ui.followup.id}:${ui.followup.revision}`} connection={ui.followup} connected={connected}
              available={conns?.vault.available ?? false} localHost={conns?.localHost} onChanged={refreshConns} onClose={() => closePanel({ followup: undefined })}
            />
          )}
          {imageView && ui.imgPrep && (
            <NoteCard role="status" content={ui.imgPrep === "discover"
              ? t("正在读取供应商图像模型…", "Loading provider image models…") : t("正在打开图像配置…", "Opening image setup…")}
            />
          )}
          {imageView && ui.imgErr && (
            <StatusAlert
              status="danger" title={t("图像配置未完成", "Image setup incomplete")}
              action={secBtn(t("重试", "Retry"), () => void prepareImage(ui.imgErr!.action, ui.imgErr!.capabilityId), { isDisabled: imageDisabled || !ws })}
            >{ui.imgErr.message}</StatusAlert>
          )}
          {imageView && imgProps && !ui.imgPrep && imagePanel !== null && (
            <div ref={imageCardRef} role="group" aria-label={t("图像配置交互", "Image setup controls")} className="flex min-w-0 flex-col gap-3">
              {imagePanel === "discovery" && imageDiscovery && <ImageProviderPicker key={clientId} {...imgProps} />}
              {imagePanel === "draft" && imageDraft && <ImageCapabilityEditor key={clientId} {...imgProps} />}
              {imagePanel === "routing" && <ImageRoutingEditor key={clientId} {...imgProps} />}
            </div>
          )}
          {module === "capabilities" && (
            <CapabilitySetupInputs
              inputs={capabilityInputs} {...ctxProps} target={c.target} envs={envs} onChanged={refreshCaps}
              onCompleted={(req) => {
                const cap = ws?.capabilities.find((i) => i.id === req.capabilityId);
                if (req.kind === "browser" && cap?.allowTaskGeneration) {
                  showInfo(t("Google Flow 已连接", "Google Flow connected"), t("Google Flow 已就绪。", "Google Flow is ready."), { scope: "capabilities" });
                } else if (formsOnly) {
                  showInfo(t("配置已保存", "Setup saved"), req.kind === "secret" ? t("密钥已保存", "API key saved") : t("Flow 标签页已连接", "Flow tab connected"), { scope: "capabilities" });
                } else void c.sendSetupCompletion?.(req);
              }}
            />
          )}
          {!formsOnly && module === "capabilities" && c.setupCompletion && (
            <NoteCard
              label={t("继续能力配置", "Continue capability setup")} footerEnd err={c.setupCompletion.error}
              content={c.setupCompletion.request.kind === "secret" ? t("密钥已保存", "API key saved") : t("Flow 标签页已连接", "Flow tab connected")}
              footer={secBtn(t("继续配置", "Continue setup"), () => void c.sendSetupCompletion?.(c.setupCompletion!.request), {
                isPending: c.setupCompletion.sending, isDisabled: !connected || c.setupCompletion.sending || busy,
              })}
            />
          )}
        </div>
      </div>
      <div className="kulo-settings-assistant-footer flex shrink-0 flex-col gap-3" data-separated={hasScrollContent || undefined}>
        {(safeError || failure || !connected) && (
          <Alert status={connected ? "danger" : "warning"} className="flex flex-col gap-2 rounded-2xl p-3">
            <Alert.Content className="flex flex-col gap-1 break-words text-xs">
              {safeError || !connected
                ? (safeError || t("与中枢连接已断开，草稿已保留。", "Disconnected from the hub. Your draft is preserved."))
                : failure && (
                  <>
                    <Alert.Title className="font-semibold">{failure.title}</Alert.Title>
                    <Alert.Description className="text-xs">{failure.hint}</Alert.Description>
                  </>
                )}
            </Alert.Content>
            <div className="flex flex-wrap gap-1.5">
              {c.unconfirmedSend && secBtn(t("重试确认", "Retry confirmation"), () => void c.retrySend(), { isDisabled: !connected || c.sending })}
              {!loaded && connected && secBtn(t("重新加载", "Reload"), () => void c.subscribe())}
              {failure && lastUser && secBtn(t("恢复上次输入", "Restore previous input"), () => {
                c.restoreInput(lastUser);
                composerRef.current?.focus();
              })}
              {!formsOnly && failure?.suggestModelSettings && actionBtn(t("模型", "Models"), () => openModule("models", "repair"))}
            </div>
          </Alert>
        )}
        {shortcuts.length > 0 && (
          <div
            className="kulo-settings-assistant-suggestions"
            aria-label={imageView ? t("图像配置", "Image configuration") : t("可以交给 Kulo 的任务", "Tasks for Kulo")}
          >
            {shortcuts.map((s) => (
              <Button
                key={s.id} variant="secondary" size="sm" className="kulo-settings-assistant-suggestion"
                isPending={s.kind === "image" && ui.imgPrep === s.action} isDisabled={isShortcutOff(s)} onPress={() => void handleShortcut(s)}
              >{s.label}</Button>
            ))}
          </div>
        )}
        {(!formsOnly || snapshot.conversations.length > 0) && <div className="flex items-center justify-end gap-2">
          {!formsOnly && <Button
            size="sm" variant="ghost" isIconOnly aria-label={t("新建设置对话", "New settings conversation")} isDisabled={convDisabled} isPending={switching}
            onPress={() => void c.createConversation().then((ok) => { if (ok) composerRef.current?.focus(); })}
          ><span title={t("新建对话", "New conversation")}><KuloIcon name="chat-add" size={18} /></span></Button>}
          <SettingsAssistantHistory
            snapshot={snapshot} loaded={loaded} disabled={convDisabled}
            error={safeError} onSelect={c.selectConversation} onDelete={c.deleteConversation}
          />
        </div>}
        {formsOnly && hasDraft && connected && !safeError && (
          <p className="text-xs text-muted">{t("设置对话已暂停，草稿已保留。", "Settings chat is paused. Your draft is preserved.")}</p>
        )}
        {(!formsOnly || hasDraft || live.busy) && <KuloComposer
          textareaRef={composerRef} draftText={c.draft} onDraftTextChange={c.setDraft} attachments={c.attachments}
          onEnqueueFiles={c.enqueueFiles} onRemoveAttachment={c.removeAttachment} onRetryAttachment={c.retryAttachment}
          onCancelAttachment={c.cancelAttachment} onPreviewImage={preview} uploadMenuKinds={UPLOAD_MENU_KINDS}
          allowVoice={false} allowAttachments={!formsOnly} busy={live.busy} connected={connected} placeholder={composerPlaceholder()} isSendDisabled={!loaded || busy || formsOnly}
          onSubmit={() => {
            if (formsOnly) return;
            nearBottomRef.current = true;
            void c.send();
          }}
          onAbort={() => void c.abort()}
          onConfigure={hasModel || formsOnly ? undefined : () => (module === "models" && (!p.page || p.page === "api") ? patch({ dismissed: undefined, model: "connect" }) : openModule("models", "connect"))}
        />}
      </div>
      <AttachmentLightbox image={ui.preview ?? null} onClose={() => patch({ preview: undefined })} />
      <ConfirmDialog
        open={confirmation !== null} confirmLabel={t("确认修改", "Confirm changes")} status="warning"
        title={confirmation?.title ?? t("确认修改设置？", "Confirm settings changes?")}
        description={
          <div className="space-y-2">
            <p className="whitespace-pre-line">{[confirmation?.description, ...(confirmation?.changes ?? [])].filter(Boolean).join("\n")}</p>
            {safeError && <p role="alert" className="text-danger">{safeError}</p>}
          </div>
        }
        isPending={pendingActionId === confirmation?.id}
        onCancel={() => patch({ confirm: undefined })} onConfirm={() => confirmation && void decide(confirmation, "confirm")}
      />
    </section>
  );
}
