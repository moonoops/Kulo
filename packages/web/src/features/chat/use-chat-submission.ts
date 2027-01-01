import { useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import {
  parseBtwCommand, parseStandaloneDeviceInvitation, redactDeviceInvitationText, redactSecrets,
  SENSITIVE_TEXT_REDACTION, type ChatAttachment, type ChatReplyReference, type ClientToHubMessage,
  type DeviceInterconnectionView, type TicketCardView, type TopicSummary, type WorkspaceAgent,
} from "@kulo/protocol";
import { KuloApiError, KuloWsDisconnectedError, type TicketDetailSnapshot } from "../../kulo-api";
import type { DraftAttachment } from "../../kulo-composer";
import { translate as t } from "../../kulo-i18n";
import { deviceApi, newDeviceTransitionId } from "../settings/device-api";
import { copyDeviceTextWhenReady } from "../settings/device-clipboard";
import { composerDraftKey } from "../tasks/task-model";
import { deriveDraftTopicTitle, type TopicDraftStore } from "../topics/topic-drafts";
import { consumeReplyDraft, type ReplyDrafts } from "./message-actions";
import { getFrozenTargetUnavailableReason, resolveModalComposerRoute, type ModalFooterComposerTarget } from "./modal-footer-composer";
import type { CheckChatTarget } from "./project-delivery";
import {
  newDeliveryId, redactChatInvitation, submissionKey,
  type PendingSubmissionBackup, type ReliableOutboxMetadata, type ReliableOutboxRecord, type SubmissionBackupInput,
} from "./reliable-outbox";
import { resolveFailedChatRetryEnvelope } from "./target-device-menu";
import { transcribeVoiceRecording, uploadVoiceRecording, type SendVoice, type TranscribeVoice } from "./voice-recorder";
import { verifyDraftTargets, workspaceDraft, type DraftMention, type WorkspaceDraft } from "./workspace-draft";

export interface IssuedInvitation { instruction: string; expiresAt: number }
type CopyState = { status: "idle" | "copying" | "copied" } | { status: "manual"; invitation: IssuedInvitation } | { status: "failed"; message: string };
interface CopyOperation { controller: AbortController; state: CopyState; timer?: ReturnType<typeof setTimeout> }
const IDLE_COPY: CopyState = { status: "idle" };

export class DeviceInvitationCopies {
  readonly #ops = new Map<string, CopyOperation>();
  readonly #listeners = new Set<() => void>();
  #scope?: string;
  constructor(private readonly write = copyDeviceTextWhenReady) {}

  setScope(scope: string) {
    if (this.#scope === scope) return;
    this.#scope = scope;
    for (const op of this.#ops.values()) {
      op.controller.abort();
      clearTimeout(op.timer);
    }
    this.#ops.clear();
    this.#notify();
  }
  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  get = (scope: string | undefined, partId: string): CopyState => (scope && scope === this.#scope ? this.#ops.get(partId)?.state ?? IDLE_COPY : IDLE_COPY);
  async copy(scope: string, partId: string, issue: (signal: AbortSignal) => Promise<IssuedInvitation>): Promise<void> {
    if (scope !== this.#scope || this.get(scope, partId).status === "copying") return;
    clearTimeout(this.#ops.get(partId)?.timer);
    const op: CopyOperation = { controller: new AbortController(), state: { status: "copying" } };
    this.#ops.set(partId, op);
    this.#notify();
    const { signal } = op.controller;
    let keepFor = 30_000;
    try {
      const req = issue(signal);
      const write = this.write(req.then(({ instruction }) => (signal.throwIfAborted(), instruction)), signal);
      const [invitation, written] = await Promise.all([req, write.then(() => true, () => false)]);
      if (signal.aborted) return;
      op.state = written ? { status: "copied" } : { status: "manual", invitation };
      if (!written) keepFor = Math.max(0, invitation.expiresAt - Date.now());
    } catch (e) {
      if (signal.aborted) return;
      op.state = { status: "failed", message: e instanceof Error ? e.message : t("未能生成接入指令。", "Could not create a connection instruction.") };
    }
    op.timer = setTimeout(() => {
      this.#ops.delete(partId);
      this.#notify();
    }, keepFor);
    this.#notify();
  }
  #notify() {
    for (const fn of this.#listeners) fn();
  }
}
export const deviceInvitationCopies = new DeviceInvitationCopies();

type Invitation = NonNullable<ReturnType<typeof parseStandaloneDeviceInvitation>>;
type JoinPhase = "preview" | "joining" | "conflict" | "retry" | "blocked";
export interface ComposerDeviceJoin { preview: string; sameHost?: boolean; phase: JoinPhase; message?: string; submit: () => void; confirmStop: () => void; cancel: () => void }
type JoinAttempt = { key: string; input: string; id: string; source?: string; forced?: boolean; phase: JoinPhase; message?: string; unconfirmed?: boolean };

function targetLabel(inv: Invitation): string {
  const addr = new URL(inv.hubUrl).host;
  return inv.hubName && inv.hubName !== addr ? t(`${inv.hubName}（${addr}）`, `${inv.hubName} (${addr})`) : addr;
}
export function previewChatDeviceJoin(inv: Invitation, view?: DeviceInterconnectionView) {
  const label = targetLabel(inv);
  if (view?.currentDeviceKnown && view.hubUrls.some((u) => u.replace(/\/$/u, "") === inv.hubUrl)) {
    if (view.role === "hub") return { kind: "self", text: t("这是本机的邀请，请在另一台 Kulo 发送。", "This invitation is from this device. Send it in the other Kulo.") } as const;
    const name = targetLabel({ ...inv, hubName: view.hubName });
    return view.hubError ? ({ kind: "reconnect", text: t(`重新连接 ${name}`, `Reconnect to ${name}`) } as const) : ({ kind: "same", text: t(`已连接到 ${name}`, `Already connected to ${name}`) } as const);
  }
  if (view?.role === "joined") {
    const from = view.hubName || view.hubUrls[0] || t("当前主机", "current host");
    return { kind: "switch", text: t(`将本机从 ${from} 切换到 ${label}`, `Switch this device from ${from} to ${label}`) } as const;
  }
  return { kind: "join", text: t(`将本机接入 ${label}`, `Join this device to ${label}`) } as const;
}

const localClientRequired = () => t("请在要接入的电脑上打开本机 Kulo 并发送这条邀请。", "Open the local Kulo on the computer you want to join and send this invitation there.");
const deviceId = (v: DeviceInterconnectionView) => JSON.stringify([v.role, v.hubId, v.currentDeviceId]);

export function deviceJoinFeedback(err: unknown, token?: string): { phase: JoinPhase; message: string; unconfirmed?: boolean } {
  const hide = (m: string) => (token ? redactDeviceInvitationText(m).replaceAll(token, SENSITIVE_TEXT_REDACTION) : redactDeviceInvitationText(m));
  if (err instanceof KuloApiError) {
    if (err.code === "local_tasks_running") return { phase: "conflict", message: hide(err.message) };
    if (err.code === "device_invitation_invalid") return { phase: "blocked", message: t("邀请已失效，请在主 Kulo 重新复制。", "This invitation is invalid or expired. Copy a new one from the host Kulo.") };
    if (err.code === "device_tls_error") return { phase: "blocked", message: hide(err.message) };
    if (err.code === "role_transition_unconfirmed") return { phase: "retry", message: hide(err.message), unconfirmed: true };
  }
  return {
    phase: "retry",
    message: err instanceof TypeError ? t("暂时无法连接本机 Kulo，请重试。", "The local Kulo is unreachable. Try again.")
      : err instanceof Error ? hide(err.message) : t("接入失败，请重试。", "Could not join the host. Try again."),
  };
}
export const requiresNewSwitchPreview = (inv: Invitation, actual: DeviceInterconnectionView, shown?: DeviceInterconnectionView): boolean =>
  previewChatDeviceJoin(inv, actual).kind === "switch" && (!shown || deviceId(shown) !== deviceId(actual) || previewChatDeviceJoin(inv, shown).kind !== "switch");

export function useChatDeviceJoin(opts: {
  enabled: boolean; draftKey: string; draft: string;
  onSource: (view: DeviceInterconnectionView) => void; onConsume: (draftKey: string, input: string) => void; onJoined: (target: string) => void;
}): ComposerDeviceJoin | undefined {
  const { enabled, draftKey, draft } = opts;
  const inv = useMemo(() => (enabled ? parseStandaloneDeviceInvitation(draft) : undefined), [enabled, draft]);
  const [attempt, setAttempt] = useState<JoinAttempt>();
  const [lookup, setLookup] = useState<{ key: string; input: string; view?: DeviceInterconnectionView; error?: string }>();
  const flight = useRef<AbortController | undefined>(undefined);
  const previewReq = useRef<AbortController | undefined>(undefined);
  const cb = useRef(opts);
  cb.current = opts;
  useEffect(() => () => flight.current?.abort(), []);
  const cur = attempt?.key === draftKey && attempt.input === draft ? attempt : undefined;
  const loc = lookup?.key === draftKey && lookup.input === draft ? lookup : undefined;

  useEffect(() => {
    if (!inv) return setLookup(undefined);
    const ac = new AbortController();
    previewReq.current = ac;
    void deviceApi.get(ac.signal).then(
      (view) => void (!ac.signal.aborted && setLookup({ key: draftKey, input: draft, view })),
      (e: unknown) => void (!ac.signal.aborted && setLookup({ key: draftKey, input: draft, error: deviceJoinFeedback(e, inv.inviteToken).message })),
    );
    return () => ac.abort();
  }, [draftKey, draft, inv]);
  useEffect(() => void (attempt && !cur && !flight.current && setAttempt(undefined)), [attempt, cur]);
  if (!inv) return undefined;

  const preview = previewChatDeviceJoin(inv, loc?.view);
  const forbidden = loc?.view && (!loc.view.currentDeviceKnown || !loc.view.canSwitchRole);
  const submit = async (force: boolean) => {
    if (flight.current || forbidden || preview.kind === "self" || cur?.phase === "blocked" || force !== (cur?.phase === "conflict")) return;
    const ac = new AbortController();
    flight.current = ac;
    previewReq.current?.abort();
    const id = cur?.unconfirmed ? cur.id : newDeviceTransitionId();
    const next: JoinAttempt = { key: draftKey, input: draft, id, phase: "joining" };
    setAttempt(next);
    let source: string | undefined;
    let forced = force;
    let posted = false;
    try {
      const view = await deviceApi.get(ac.signal);
      if (ac.signal.aborted) return;
      setLookup({ key: draftKey, input: draft, view });
      if (!view.currentDeviceKnown || !view.canSwitchRole) return setAttempt({ ...next, phase: "blocked", message: localClientRequired() });
      source = deviceId(view);
      if (previewChatDeviceJoin(inv, view).kind === "self" || (force && cur?.source !== source) || requiresNewSwitchPreview(inv, view, loc?.view)) return setAttempt(undefined);
      cb.current.onSource(view);
      forced ||= Boolean(cur?.unconfirmed && cur.forced && cur.source === source);
      posted = true;
      await deviceApi.join(draft, forced, undefined, ac.signal, id);
      if (ac.signal.aborted) return;
      cb.current.onConsume(draftKey, draft);
      cb.current.onJoined(targetLabel(inv));
      setAttempt(undefined);
    } catch (e) {
      if (!ac.signal.aborted) {
        setAttempt({
          ...next, source: source ?? cur?.source, forced: posted ? forced : cur?.forced,
          ...(!posted && cur?.unconfirmed ? { unconfirmed: true } : {}), ...deviceJoinFeedback(e, inv.inviteToken),
        });
      }
    } finally {
      if (flight.current === ac) flight.current = undefined;
    }
  };
  return {
    preview: preview.text, sameHost: preview.kind === "same",
    phase: cur?.phase ?? (forbidden || preview.kind === "self" ? "blocked" : loc?.error ? "retry" : "preview"),
    message: cur?.message ?? (forbidden ? localClientRequired() : loc?.error),
    submit: () => void submit(false), confirmStop: () => void submit(true),
    cancel: () => {
      if (flight.current) return;
      setAttempt(undefined);
      cb.current.onConsume(draftKey, draft);
    },
  };
}

export interface UseChatSubmissionParams {
  workspaceAgents?: readonly Pick<WorkspaceAgent, "id" | "name" | "enabled">[];
  connected: boolean; outboxReady: boolean; deliveryScope?: string; clientId: string;
  activeTopicId: string; activeTopic?: TopicSummary; topics?: readonly TopicSummary[]; rootConversationId?: number; workspaceTurnId?: string;
  projectedTicketId?: string; projectedTicketRef: MutableRefObject<string | undefined>;
  ticketById: Map<string, TicketCardView>; inspectedTicket: TicketDetailSnapshot | null;
  topicDrafts: TopicDraftStore; currentDraftKey: string; currentConversationDraftKey: string;
  currentDraft?: string; getCurrentDraft?: () => string; currentReply?: ChatReplyReference; currentAttachments: DraftAttachment[];
  draftEditRevisionRef: MutableRefObject<number>;
  editingSubmissionRef: MutableRefObject<Map<string, { id: string; sequence: number; scope: string }>>;
  selectedTargetDeviceId: string; persistedTargetDeviceId: string;
  topicTargetOverrides: Record<string, string>; setTopicTargetOverrides: Dispatch<SetStateAction<Record<string, string>>>;
  waitForPendingTargetDevice?: (topicId: string) => Promise<void>;
  checkTarget?: CheckChatTarget;
  viewingHistory: boolean; clearMessageWindow: () => void;
  captureSeenSpeech?: () => number[];
  nearBottomRef: MutableRefObject<boolean>; setShowToBottom: Dispatch<SetStateAction<boolean>>;
  getCurrentMentions?: () => DraftMention[] | undefined;
  consumeDraft: (key: string, text: string) => void; setReplyDrafts: Dispatch<SetStateAction<ReplyDrafts>>;
  removeAttachment: (draftKey: string, localId: string) => void;
  setActionError: Dispatch<SetStateAction<string | null>>; clearError: () => void;
  closeProjection: () => void; selectTopic: (topicId: string) => void;
  enqueueWs: (message: ClientToHubMessage, metadata?: ReliableOutboxMetadata, expectedScope?: string) => Promise<ReliableOutboxRecord>;
  retryQueuedWs: (id: string, scope?: string) => Promise<ReliableOutboxRecord>;
  waitForQueuedAck: (record: ReliableOutboxRecord) => Promise<unknown>;
  discardFailedWs?: (id: string, scope?: string) => Promise<void>;
  sendWsWithAck: (message: ClientToHubMessage) => Promise<unknown>;
  deviceJoin?: { submit: () => void };
  onSideQuestionSubmit?: (question: string) => Promise<boolean> | boolean;
}

const notReady = () => t("待发队列尚未就绪，输入草稿已保留", "The send queue is not ready. Your draft is saved.");
const errMsg = (e: unknown, fb: string) => (e instanceof Error ? e.message : fb);
const chatEnv = (topicId: string, content: string, ex?: { expectedConversationId?: number; expectedAssistantRevision?: number; replyTo?: ChatReplyReference; seenSpeechIds?: number[]; attachments?: ChatAttachment[]; targetDeviceId?: string; workspace?: WorkspaceDraft }) => ({
  ...ex?.workspace,
  type: "chat.send" as const, topicId, content, requestId: newDeliveryId("web"), whenBusy: "steer" as const,
  ...(ex?.expectedConversationId !== undefined ? { expectedConversationId: ex.expectedConversationId } : {}),
  ...(ex?.expectedAssistantRevision !== undefined ? { expectedAssistantRevision: ex.expectedAssistantRevision } : {}),
  ...(ex?.seenSpeechIds?.length ? { seenSpeechIds: ex.seenSpeechIds } : {}),
  ...(ex?.replyTo ? { replyTo: ex.replyTo } : {}),
  ...(ex?.attachments?.length ? { attachments: ex.attachments } : {}),
  ...(ex?.targetDeviceId !== undefined ? { targetDeviceId: ex.targetDeviceId } : {}),
});
const steerEnv = (ticketId: string, text: string, ex?: { replyTo?: ChatReplyReference; attachments?: ChatAttachment[] }) => ({
  type: "ticket.steer" as const, ticketId, text, commandId: newDeliveryId("steer"),
  ...(ex?.replyTo ? { replyTo: ex.replyTo } : {}),
  ...(ex?.attachments?.length ? { attachments: ex.attachments } : {}),
});
const draftMeta = (topicId: string, rawUserText: string, draftKey = composerDraftKey(topicId), draftAttachments: DraftAttachment[] = []) =>
  ({ topicId, draftKey, rawUserText, draftAttachments });

export function useChatSubmission(p: UseChatSubmissionParams) {
  const refs = useRef({ flight: false, intent: undefined as string | undefined, resuming: new Set<string>() });
  const [resumingQueuedTopic, setResumingQueuedTopic] = useState<string>();
  const { setActionError, enqueueWs, waitForQueuedAck } = p;
  const projectedTicket = () => (p.projectedTicketId ? (p.ticketById.get(p.projectedTicketId) ?? (p.inspectedTicket?.ticket.id === p.projectedTicketId ? p.inspectedTicket.ticket : undefined)) : undefined);
  const ensureTopic = async (topicId: string, rawText: string, files: string[] = []) => {
    p.checkTarget?.(topicId);
    if (!p.topicDrafts.isLocal(topicId)) return topicId;
    const title = deriveDraftTopicTitle(redactSecrets(rawText), files);
    const topic = await p.topicDrafts.ensure(topicId, { ...(title ? { title } : {}), draft: true });
    p.checkTarget?.(topicId);
    return topic.id;
  };
  const clearDraft = (key: string, text: string, reply?: ChatReplyReference, atts: DraftAttachment[] = []) => {
    p.consumeDraft(key, text);
    p.setReplyDrafts((cur) => consumeReplyDraft(cur, key, reply));
    atts.forEach((a) => p.removeAttachment(key, a.localId));
  };
  const dispatchSubmissionWithAck = async (input: SubmissionBackupInput | PendingSubmissionBackup) => {
    await p.waitForPendingTargetDevice?.(input.topicId);
    if (input.envelope.type === "ticket.steer") p.checkTarget?.(input.topicId, input.envelope.ticketId);
    else p.checkTarget?.(p.topicDrafts.draftTopicId(input.topicId) === p.activeTopicId ? p.activeTopicId : input.topicId);
    const key = submissionKey(input), backup = "localMessageId" in input ? input : undefined;
    const repl = backup ? resolveFailedChatRetryEnvelope({
      backup, activeTopicId: p.activeTopicId, isProjectTopic: Boolean(p.activeTopic?.projectId),
      selectedTargetDeviceId: p.selectedTargetDeviceId, persistedTargetDeviceId: p.persistedTargetDeviceId,
    }) : null;
    const replacesFailed = backup && repl ? { id: key, sequence: backup.localSequence!, scope: backup.outboxScope! }
      : backup ? undefined : p.editingSubmissionRef.current.get(p.currentDraftKey);
    const record = backup && !repl ? await p.retryQueuedWs(key, backup.outboxScope) : await enqueueWs(
      repl ?? input.envelope,
      { ...draftMeta(input.topicId, input.rawUserText, input.draftKey, input.draftAttachments), ...(replacesFailed ? { replacesFailed } : {}) },
      backup && repl ? backup.outboxScope : p.deliveryScope,
    );
    if (replacesFailed && !repl) p.editingSubmissionRef.current.delete(p.currentDraftKey);
    void waitForQueuedAck(record).catch((err: unknown) => {
      if (err && typeof err === "object" && "isDisconnect" in err) return;
      if (input.envelope.type === "ticket.steer") setActionError(errMsg(err, t("任务指令被中枢拒绝", "The hub rejected the task instruction")));
    });
    return record;
  };
  const resumeQueuedMessages = (topicId: string) => {
    if (!p.outboxReady || refs.current.resuming.has(topicId)) return;
    refs.current.resuming.add(topicId);
    setResumingQueuedTopic(topicId);
    void (async () => {
      await p.waitForPendingTargetDevice?.(topicId);
      await p.sendWsWithAck({
        type: "chat.retry", topicId,
        ...(topicId === "root" && p.rootConversationId !== undefined ? { expectedConversationId: p.rootConversationId } : {}),
        ...(topicId === p.activeTopicId && p.workspaceTurnId ? { expectedWorkspaceTurnId: p.workspaceTurnId } : {}),
      });
    })()
      .catch((e) => setActionError(errMsg(e, t("继续处理失败", "Could not resume processing"))))
      .finally(() => {
        refs.current.resuming.delete(topicId);
        setResumingQueuedTopic((cur) => (cur === topicId ? undefined : cur));
      });
  };
  const submitMessage = async (overrideText?: string) => {
    const isDraft = overrideText === undefined;
    if (isDraft && p.deviceJoin) return p.deviceJoin.submit();
    if (refs.current.flight) return;
    setActionError(null);
    p.clearError();
    const srcReply = isDraft ? p.currentReply : undefined;
    const liveDraft = isDraft ? (p.getCurrentDraft?.() ?? p.currentDraft ?? "") : "";
    const mentions = isDraft && !p.projectedTicketId ? p.getCurrentMentions?.() : undefined;
    // Attribution is a local preview until the Hub resolves the source message.
    const reference = srcReply && { ...srcReply };
    if (reference) delete reference.authorName;
    const { content, replyTo } = redactChatInvitation(overrideText ?? liveDraft, reference), raw = content.trim();
    const readyDrafts = isDraft ? p.currentAttachments.filter((a) => a.status === "ready" && Boolean(a.attachment)) : [];
    const attachments = readyDrafts.map((a) => a.attachment!);
    if ((isDraft && p.currentAttachments.some((a) => a.status === "uploading" || a.status === "error")) || (!raw && !attachments.length)) return;
    const btw = !p.projectedTicketId && isDraft && p.onSideQuestionSubmit ? parseBtwCommand(content) : { matched: false as const };
    if (btw.matched) {
      if (attachments.length) return setActionError(t("支线提问暂不支持附件，请移除附件后再试", "Side questions do not support attachments yet."));
      refs.current.flight = true;
      const key = p.currentDraftKey;
      try {
        p.checkTarget?.(p.activeTopicId);
        if (await p.onSideQuestionSubmit!(btw.question)) clearDraft(key, liveDraft, srcReply);
      }
      catch (e) { setActionError(errMsg(e, t("开启支线提问失败", "Could not start the side question"))); }
      finally { refs.current.flight = false; }
      return;
    }
    const intent = JSON.stringify([p.currentDraftKey, p.draftEditRevisionRef.current, isDraft ? null : raw, readyDrafts.map((i) => i.localId), replyTo ?? null, p.selectedTargetDeviceId]);
    if (refs.current.intent === intent) return;
    if (!p.outboxReady) return setActionError(notReady());
    // Capture before scrolling, switching topics or waiting on any network work.
    const seenSpeechIds = isDraft && p.activeTopicId === "root" && !p.projectedTicketId && !p.viewingHistory
      ? p.captureSeenSpeech?.() : undefined;
    if (!p.projectedTicketId) {
      if (p.viewingHistory) p.clearMessageWindow();
      p.nearBottomRef.current = true;
      p.setShowToBottom(false);
    }
    refs.current.flight = true;
    const srcKey = p.currentDraftKey;
    const consume = () => {
      refs.current.intent = intent;
      if (isDraft) clearDraft(srcKey, liveDraft, srcReply, readyDrafts);
    };
    const sendChat = (topicId: string, text: string, expectedConversationId?: number, targetDeviceId?: string) => {
      const topic = topicId === p.activeTopicId ? p.activeTopic : p.topics?.find(t => t.id === topicId);
      const draft = mentions?.length ? workspaceDraft(content, topic, mentions) : workspaceDraft(text, topic);
      const workspace = verifyDraftTargets(draft, topic, p.workspaceAgents);
      return dispatchSubmissionWithAck({ ...draftMeta(topicId, text, composerDraftKey(topicId), readyDrafts), state: "sending", envelope: chatEnv(topicId, text, { expectedConversationId, replyTo, seenSpeechIds, attachments, targetDeviceId,
        workspace, expectedAssistantRevision: topic?.assistantRevision ?? 0,
      }) });
    };
    try {
      const ticket = projectedTicket();
      if (p.projectedTicketId && isDraft) p.checkTarget?.(p.activeTopicId, p.projectedTicketId);
      const targetTopic = p.projectedTicketId && isDraft ? (ticket?.originTopicId ?? "root") : await ensureTopic(p.activeTopicId, raw, attachments.map((a) => a.name));
      if (p.projectedTicketId && isDraft) {
        if (ticket?.status === "stopped" || ticket?.status === "closed") {
          await sendChat(targetTopic, `[关于任务「${ticket.title}」]${raw ? `\n${raw}` : ""}`, targetTopic === "root" ? p.rootConversationId : undefined);
          consume();
          if (p.projectedTicketRef.current === p.projectedTicketId) {
            p.closeProjection();
            if (targetTopic !== p.activeTopicId) p.selectTopic(targetTopic);
          }
          return;
        }
        await dispatchSubmissionWithAck({ ...draftMeta(targetTopic, raw, p.currentConversationDraftKey, readyDrafts), state: "sending", envelope: steerEnv(p.projectedTicketId, raw, { replyTo, attachments }) });
        return consume();
      }
      const convId = targetTopic === "root" ? (p.activeTopic?.id === "root" ? p.activeTopic.conversationId : p.rootConversationId) : undefined;
      const devId = !p.activeTopic?.projectId && (p.selectedTargetDeviceId !== "" || p.persistedTargetDeviceId !== "") ? p.selectedTargetDeviceId : undefined;
      await sendChat(targetTopic, raw, convId, devId);
      if (targetTopic !== p.activeTopicId && Object.hasOwn(p.topicTargetOverrides, p.activeTopicId)) {
        p.setTopicTargetOverrides((cur) => {
          const { [p.activeTopicId]: _old, ...rest } = cur;
          return p.selectedTargetDeviceId ? { ...rest, [targetTopic]: p.selectedTargetDeviceId } : rest;
        });
      }
      consume();
    } catch (e) { setActionError(errMsg(e, t("无法保存待发消息，草稿已保留", "Could not save the pending message. Your draft is saved."))); }
    finally { requestAnimationFrame(() => void (refs.current.flight = false)); }
  };
  const transcribeVoice: TranscribeVoice = async (recording, options) => {
    if (!p.connected) throw new KuloWsDisconnectedError(t("当前与中枢连接已断开，录音已保留", "Disconnected from the hub. Your recording is saved."));
    const ticket = projectedTicket();
    const topicId = p.projectedTicketId ? (ticket?.originTopicId ?? "root") : p.topicDrafts.isLocal(p.activeTopicId) ? undefined : p.activeTopicId;
    const topic = p.projectedTicketId ? p.topics?.find((x) => x.id === topicId) : p.activeTopic;
    const projectId = ticket?.projectId ?? topic?.projectId ?? undefined;
    return transcribeVoiceRecording(recording, { topicId, projectId, clientId: p.clientId }, options, () => p.checkTarget?.(p.activeTopicId, p.projectedTicketId));
  };
  const sendVoice: SendVoice = async (recording, options) => {
    if (!p.connected) throw new KuloWsDisconnectedError(t("当前与中枢连接已断开，录音已保留", "Disconnected from the hub. Your recording is saved."));
    if (!p.outboxReady) throw new Error(notReady());
    const srcTopicId = p.activeTopicId;
    const srcTicketId = p.projectedTicketId;
    const srcDraftKey = p.currentDraftKey;
    const srcReply = p.currentReply;
    const reference = srcReply ? { ...srcReply } : undefined;
    if (reference) delete reference.authorName;
    const checkTarget = () => p.checkTarget?.(srcTopicId, srcTicketId);
    checkTarget();
    const ticket = projectedTicket();
    const uploadTopicId = srcTicketId ? (ticket?.originTopicId ?? "root") : p.topicDrafts.isLocal(srcTopicId) ? undefined : srcTopicId;
    const uploadTopic = srcTicketId ? p.topics?.find((x) => x.id === uploadTopicId) : p.activeTopic;
    const projectId = ticket?.projectId ?? uploadTopic?.projectId ?? undefined;
    const asset = await uploadVoiceRecording(recording, { topicId: uploadTopicId, projectId }, options, checkTarget);
    options.signal.throwIfAborted();
    checkTarget();
    const seenSpeechIds = srcTopicId === "root" && !srcTicketId && !p.viewingHistory ? p.captureSeenSpeech?.() : undefined;
    if (!srcTicketId) {
      if (p.viewingHistory) p.clearMessageWindow();
      p.nearBottomRef.current = true;
      p.setShowToBottom(false);
    }
    const targetTopic = srcTicketId ? (ticket?.originTopicId ?? "root") : await ensureTopic(srcTopicId, "", [asset.name]);
    options.signal.throwIfAborted();
    const attachments = [asset];
    const consumeReply = () => {
      if (srcReply) p.setReplyDrafts((cur) => consumeReplyDraft(cur, srcDraftKey, srcReply));
    };
    if (srcTicketId) {
      if (ticket?.status === "stopped" || ticket?.status === "closed") {
        const topic = targetTopic === p.activeTopicId ? p.activeTopic : p.topics?.find((x) => x.id === targetTopic);
        const content = `[关于任务「${ticket.title}」]`;
        await dispatchSubmissionWithAck({
          ...draftMeta(targetTopic, content, composerDraftKey(targetTopic), []),
          state: "sending",
          envelope: chatEnv(targetTopic, content, {
            expectedConversationId: targetTopic === "root" ? p.rootConversationId : undefined,
            replyTo: reference,
            attachments,
            workspace: verifyDraftTargets(workspaceDraft(content, topic), topic, p.workspaceAgents),
            expectedAssistantRevision: topic?.assistantRevision ?? 0,
          }),
        });
        consumeReply();
        if (p.projectedTicketRef.current === srcTicketId) {
          p.closeProjection();
          if (targetTopic !== p.activeTopicId) p.selectTopic(targetTopic);
        }
        return;
      }
      await dispatchSubmissionWithAck({
        ...draftMeta(targetTopic, "", p.currentConversationDraftKey, []),
        state: "sending",
        envelope: steerEnv(srcTicketId, "", { replyTo: reference, attachments }),
      });
      consumeReply();
      return;
    }
    const topic = targetTopic === p.activeTopicId ? p.activeTopic : p.topics?.find((x) => x.id === targetTopic);
    const convId = targetTopic === "root" ? (p.activeTopic?.id === "root" ? p.activeTopic.conversationId : p.rootConversationId) : undefined;
    const devId = !p.activeTopic?.projectId && (p.selectedTargetDeviceId !== "" || p.persistedTargetDeviceId !== "") ? p.selectedTargetDeviceId : undefined;
    await dispatchSubmissionWithAck({
      ...draftMeta(targetTopic, "", composerDraftKey(targetTopic), []),
      state: "sending",
      envelope: chatEnv(targetTopic, "", {
        expectedConversationId: convId,
        replyTo: reference,
        seenSpeechIds,
        attachments,
        targetDeviceId: devId,
        workspace: verifyDraftTargets(workspaceDraft("", topic), topic, p.workspaceAgents),
        expectedAssistantRevision: topic?.assistantRevision ?? 0,
      }),
    });
    if (targetTopic !== srcTopicId && Object.hasOwn(p.topicTargetOverrides, srcTopicId)) {
      p.setTopicTargetOverrides((cur) => {
        const { [srcTopicId]: _old, ...rest } = cur;
        return p.selectedTargetDeviceId ? { ...rest, [targetTopic]: p.selectedTargetDeviceId } : rest;
      });
    }
    consumeReply();
  };
  const sendFrozen = async (
    target: ModalFooterComposerTarget, rawText: string, check: { topics?: readonly TopicSummary[]; tickets?: readonly TicketCardView[] },
    build: (raw: string) => Promise<{ envelope: ClientToHubMessage; metadata: ReliableOutboxMetadata }>,
  ) => {
    const unavailable = getFrozenTargetUnavailableReason(target, { connected: p.connected, ...check });
    if (unavailable) throw new Error(unavailable);
    if (!p.outboxReady) throw new Error(notReady());
    p.checkTarget?.(target.topicId, check.tickets ? target.ticketId : undefined);
    const raw = redactChatInvitation(rawText, undefined).content.trim();
    if (!raw) return;
    const { envelope, metadata } = await build(raw);
    p.checkTarget?.(target.topicId, check.tickets ? target.ticketId : undefined);
    const record = await enqueueWs(envelope, metadata, p.deliveryScope);
    try { await waitForQueuedAck(record); }
    catch (err) {
      void p.discardFailedWs?.(record.id, record.scope).catch(() => {});
      throw err;
    }
  };
  const sendToFrozenTopic = (target: ModalFooterComposerTarget, rawText: string) =>
    sendFrozen(target, rawText, { topics: p.topics }, async (raw) => {
      const topicId = await ensureTopic(target.topicId, raw);
      await p.waitForPendingTargetDevice?.(topicId);
      const label = target.targetKind === "file" ? target.fileLabel?.trim() : "";
      const text = label ? t(`[关于文件「${label}」]\n${raw}`, `[About file "${label}"]\n${raw}`) : raw;
      const topic = p.topics?.find(t => t.id === topicId);
      return { envelope: chatEnv(topicId, text, { expectedConversationId: target.conversationId, expectedAssistantRevision: topic?.assistantRevision ?? 0,
        workspace: verifyDraftTargets(workspaceDraft(text, topic), topic, p.workspaceAgents) }), metadata: draftMeta(topicId, text) };
    });
  const steerFrozenTicket = async (target: ModalFooterComposerTarget, rawText: string) => {
    if (resolveModalComposerRoute(target, "message") === "send_to_topic") return sendToFrozenTopic(target, rawText);
    if (!target.ticketId) throw new Error(t("原任务已不存在，输入草稿已保留", "The original task is no longer available. Your draft is saved."));
    return sendFrozen(target, rawText, { tickets: [...p.ticketById.values()] }, async (raw) => {
      const topicId = target.topicId || "root";
      return { envelope: steerEnv(target.ticketId!, raw), metadata: draftMeta(topicId, raw, composerDraftKey(topicId, target.ticketId)) };
    });
  };
  return { resumingQueuedTopic, dispatchSubmissionWithAck, resumeQueuedMessages, submitMessage, sendToFrozenTopic, steerFrozenTicket, transcribeVoice, sendVoice };
}
