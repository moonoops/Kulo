import { BACKGROUND_CONTEXT as BG, type Context as Ctx } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import * as P from "@kulo/protocol";
import { extractAgentDispatchIntent } from "./agent-routing.js";
import { isRealUserEntry } from "./builtin-memory-entries.js";
import * as CAD from "./chat-attachment-deliveries.js";
import { extractDraftText, normalizePausedAutomaticDraft } from "./chat-control.js";
import { chatProjectScope } from "./chat-project-scope.js";
import type { ChatMessageSource } from "./chat-submissions.js";
import type { KuloConnections } from "./connections.js";
import { asRecord, compact } from "./core/validation.js";
import * as DR from "./delivery-receipts.js";
import type { HubDeliveryCoordinator } from "./hub-delivery-coordinator.js";
import type { HubRuntimeGates, LiveSettingsStore } from "./hub-kernel-ports.js";
import { assertTargetDeviceOnline, validateTargetDeviceInput, type HubTopicManager, type WatchedTopicCache } from "./hub-topic-manager.js";
import type { MainBrainAcpRunner } from "./main-brain-acp-runner.js";
import { assistantConflict, resolveConversationAssistant } from "./topic-assistant.js";
import { isWorkerRelayWakeCurrent, relayAssistantForRequest } from "./scheduler-relay.js";
import { buildContextOnlyWriteEntry, shouldSubmitAsContextOnlyWrite } from "./main-brain-wake-gate.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { SettingsAssistantDoc } from "./settings-assistant.js";
import * as S from "./state.js";
import { resolveReplyTaskAnchor } from "./task-boards.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { createTopicTitleJob } from "./hub-topic-manager.js";
import { TurnAbortedEntry, buildTurnAbortedEntryDraft, formatLocalIsoTimestamp } from "./turn-aborted.js";
import { KuloUserEntry } from "./ui-cards.js";
import { parseUserEntryContent, type KuloUploadStore, type StoredUploadRecord } from "./uploads.js";

type Att = P.ChatAttachment;
type Reply = P.ChatReplyReference;
type Intent = P.AgentDispatchIntent;
type ConvId = D.ConversationId;
type Draft = CAD.ChatDeliveryDraft & { voiceRawText?: string };
type UserContent = Parameters<typeof parseUserEntryContent>[0];
const isUserSub = (t: string) => t === "input" || t === "write";
const ATT_KEYS = ["id", "name", "kind", "mimeType", "size", "url"] as const;
const MSG_ARCH = "会话已归档，请还原后再继续发送。";
const MSG_TC = "已提交消息的目标设备不能更改。";
const MSG_RC = "消息标识已用于另一项操作。";
const ADMIT_ERRS: Record<string, [number, string]> = { topic_deleted: [404, "会话已删除。"], topic_archived: [409, MSG_ARCH], attachment_forbidden: [403, "无权引用此附件。"] };
const AGENT_NOTE =
  "Authoritative Agent assignment constraint parsed from this user message (takes precedence over default dispatch policies; validated by kulo_dispatch). " +
  "If a named Agent is unconfigured, disabled, unverified, offline, or conflicts with the bound project device, state the exact reason and wait for the user's decision" +
  "—never substitute a built-in Worker or another Agent. " +
  "Ask to disambiguate multiple matching candidates, and pass exact role IDs when dispatching to multiple named Agents.";
const reqKey = (t: string, id: string) => `req:${t}:${id}`;
function conflict(): never { DR.legacyDeliveryConflict(); }
function fail(s: number, code: string, msg: string): never { throw new ProjectError(s, code, msg); }
const rotated = (sfx = "请确认后再发送。") => new ProjectError(409, "root_conversation_rotated", `主对话已归档并开启新对话，${sfx}`);
const codeErr = (msg: string, code: string, status?: number) => Object.assign(new Error(msg), status ? { code, status } : { code });

export const formatLocalMessageTimestamp = (ms: number) => (({ iso: sentAt, weekday }) => ({ sentAt, weekday }))(formatLocalIsoTimestamp(ms));
export type MessageSubmissionOptions = {
  topicId?: string; expectedConversationId?: number; expectedAssistantRevision?: number; requestId?: string; whenBusy?: "steer" | "followUp";
  attachments?: Att[]; replyTo?: Reply; principalId?: string; source?: ChatMessageSource;
  voiceDelegation?: boolean; targetDeviceId?: string; deliveryIntent?: DR.DeliveryIntent;
  expectedProjectScope?: string | null; voiceUIContext?: string; voiceRawText?: string;
};
export const userDisplayEntry = (
  text: string, attachments: Att[],
  receipt?: { requestId?: string; projectScope?: string | null; createdAt: number; agentDispatchIntent?: Intent; source?: ChatMessageSource; targetDeviceId?: string },
  replyTo?: Reply,
) => ({
  kind: KuloUserEntry.kind,
  data: compact({ kuloContentVersion: 1, text, attachments: clone(attachments), replyTo: replyTo ? clone(replyTo) : undefined, ...receipt }) as unknown as D.JsonObject,
});
export function replyContext(text: string, r?: Reply): string {
  if (!r) return text;
  const h = r.excerpt ? `【引用消息片段：${r.role} #${r.messageId}】` : `【回复消息：${r.role} #${r.messageId}】`;
  return `${h}\n${r.text.split("\n").map((l) => `> ${l}`).join("\n")}\n\n${text}`;
}
const agentIntentCtx = (i: Intent) => `[KULO_AGENT_ASSIGNMENT]\n${JSON.stringify(i)}\n${AGENT_NOTE}`;
function legacyPayload(kind: string, data: unknown, content?: UserContent) {
  if (kind !== KuloUserEntry.kind && kind !== D.UserEntry.kind) return;
  const r = asRecord(data);
  if (r?.kuloContentVersion === 1 && typeof r.text === "string" && Array.isArray(r.attachments)) {
    return compact({ text: r.text, attachments: r.attachments as Att[], replyTo: r.replyTo as Reply | undefined });
  }
  return content === undefined ? undefined : parseUserEntryContent(content);
}
function assertLegacyPayload(st: { text: string; attachments: Att[]; replyTo?: Reply } | undefined, text: string, atts: Att[], replyTo?: Reply) {
  if (!st || st.text !== text || st.attachments.length !== atts.length || !DR.sameDeliveryValue(st.replyTo, replyTo)) conflict();
  for (const [i, att] of atts.entries()) {
    const old = asRecord(st.attachments[i]);
    const next = asRecord(att);
    if (!old || !next) conflict();
    const ks = [...new Set<string>([...ATT_KEYS, ...Object.keys(next).filter((k) => next[k] !== undefined)])];
    if (ks.some((k) => !DR.sameDeliveryValue(next[k], old[k]))) conflict();
  }
}
function deriveTitle(raw: string, names: readonly string[] = []) {
  const cand = raw.replace(/^@ticket:[A-Za-z0-9_-]+\s*/i, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || names.find((n) => n.trim().length > 0)?.trim();
  const cs = cand ? Array.from(cand) : [];
  return !cand ? "新对话" : cs.length > 18 ? `${cs.slice(0, 18).join("")}…` : cand;
}
function assertTopic(st: Readonly<S.KuloDurableState> | undefined, tid: string, o: { allowArchived?: boolean; archivedMsg?: string; expectedCid?: number; sfx?: string } = {}) {
  const t = st?.topics?.[tid];
  if (!t || t.deletedAt != null) fail(404, "topic_deleted", "会话已删除。");
  if (!o.allowArchived && t.archived) fail(409, "topic_archived", o.archivedMsg ?? MSG_ARCH);
  if (o.expectedCid != null && t.conversationId !== o.expectedCid) throw rotated(o.sfx);
  return t;
}
type MainBrainPort = Pick<MainBrainAcpRunner, "isActiveForSettings" | "isBusy" | "enqueueTurn" | "abortConversation" | "retryConversation">;
export interface HubChatPipelineDeps {
  harness: D.Harness; settingsStore: LiveSettingsStore; runtimeGates: Pick<HubRuntimeGates, "resumeIfNotRecovering">;
  delivery: HubDeliveryCoordinator; uploads: KuloUploadStore;
  topics: Pick<HubTopicManager, "resolveWatchedTopic" | "refreshTopic" | "refreshContent" | "trackTitle" | "emitTopics">;
  envManager: Pick<EnvManager, "localEnvId" | "getEnvDescriptor" | "listEnvs">;
  connectionManager: Pick<KuloConnections, "processText" | "redact">;
  transcribeVoiceAsset: (id: string, o: CAD.ChatVoiceTarget, c: Ctx) => Promise<Att>;
  canHandleNativeAudio?: (assistant: P.TopicAssistant, record: StoredUploadRecord) => boolean;
  backgroundTranscribeVoiceAsset?: (id: string, o: CAD.ChatVoiceTarget) => void;
  pruneCompactionBaseline: (cid: ConvId, c: Ctx, f: boolean) => Promise<unknown>;
  mainBrainRunner?: MainBrainPort; getMainBrainRunner?: () => MainBrainPort | undefined;
}

export class HubChatPipeline {
  readonly #d: HubChatPipelineDeps;
  constructor(deps: HubChatPipelineDeps) { this.#d = deps; }
  #brain = () => this.#d.mainBrainRunner ?? this.#d.getMainBrainRunner?.();
  #isMb(assistant: P.TopicAssistant) {
    if (!assistant.mainBrain) return false;
    if (!this.#brain()?.isActiveForSettings({ model: assistant })) throw codeErr("所选 AI 不可用，请检查连接。", "topic_assistant_unavailable", 409);
    return true;
  }
  #red = (t: string) => this.#d.connectionManager.redact(t);
  #tx = <T>(fn: (tx: D.Tx) => Promise<T>, ctx: Ctx) => this.#d.harness.commit(fn, ctx);
  #snap = (ctx: Ctx) => this.#d.harness.snapshot(S.KuloStateDoc, ctx);
  #watch = (id: string, ctx: Ctx) => this.#d.topics.resolveWatchedTopic(id, ctx);
  async #isBusyTx(tx: D.Tx, cid: number, mb = true) {
    const [live, inbox] = await Promise.all([tx.doc(D.LiveDoc, cid as ConvId), tx.doc(D.InboxDoc, cid as ConvId)]);
    return Boolean(live.run || inbox.items.length || (mb && this.#brain()?.isBusy(cid)));
  }
  #deliver = <T>(tid: string, i: DR.DeliveryIntent | undefined, ctx: Ctx, op: (r?: Readonly<DR.DeliveryReceipt>) => Promise<T>, rep: (r: Readonly<DR.DeliveryReceipt>) => Promise<T>) =>
    this.#d.delivery.withDelivery(i, ctx, (r) => this.#d.delivery.queueChat(tid, () => op(r)), rep);
  async #sub(id: D.SubmissionId, ctx: Ctx, msg: string) {
    const sub = await this.#d.harness.submission(id, ctx);
    if (!sub) throw new Error(msg);
    return sub;
  }
  async #watchExpected(tid: string, ctx: Ctx, expCid?: number, sfx?: string, skip = false) {
    const c = await this.#watch(tid, ctx);
    if (!skip && expCid != null && Number(c.conversation.id) !== expCid) throw rotated(sfx);
    return c;
  }
  async hasSubmittedRequest(topicId = "root", requestId?: string, ctx: Ctx = BG) {
    const clean = requestId?.trim();
    if (!clean) return false;
    const c = await this.#watch(topicId, ctx);
    if (await this.#tx((tx) => tx.submissionByRequest(c.conversation.id, clean), ctx)) return true;
    return Boolean((await this.#snap(ctx))?.processedCommands?.[reqKey(c.topicId, clean)]);
  }
  async #bindTarget(tid: string, cid: number, req: string | undefined, rKey: string | undefined, scope: string | null, ctx: Ctx) {
    const k = rKey ? CAD.chatRequestTargetKey(cid, rKey) : undefined;
    return this.#tx(async (tx) => {
      const next = await tx.doc(S.KuloStateDoc);
      const cur = assertTopic(next, tid, { expectedCid: cid });
      const rec = k ? next.chatRequestTargets?.[k] : undefined;
      if (rec != null && req != null && req.trim() !== rec) fail(409, "request_intent_conflict", MSG_TC);
      const tgt = rec ?? req?.trim() ?? cur.targetDeviceId ?? "";
      await chatProjectScope(tx, cur, tgt, scope);
      if (tgt !== (cur.targetDeviceId ?? "")) {
        assertTargetDeviceOnline(this.#d.envManager, tgt);
        if (await this.#isBusyTx(tx, cid)) fail(409, "target_device_busy", "请等待当前回复结束，再切换目标设备。");
        if (tgt) cur.targetDeviceId = tgt;
        else delete cur.targetDeviceId;
      }
      if (k && rec == null) {
        next.chatRequestTargets ??= {};
        next.chatRequestTargets[k] = tgt;
      }
      return tgt;
    }, ctx);
  }
  async sendUserMessage(content: string, o: MessageSubmissionOptions = {}, ctx: Ctx = BG) {
    DR.assertValidReplyReference(o.replyTo);
    const k = o.topicId || "root";
    const pid = o.principalId ?? this.#d.envManager.localEnvId;
    const at = Date.now();
    const intent = o.deliveryIntent ?? DR.clientDeliveryIntent(compact({
      type: "chat.send" as const, topicId: k, expectedConversationId: o.expectedConversationId, expectedAssistantRevision: o.expectedAssistantRevision,
      requestId: o.requestId, content, attachments: o.attachments, replyTo: o.replyTo,
      whenBusy: o.whenBusy, targetDeviceId: o.targetDeviceId, voiceDelegation: o.voiceDelegation ? true : undefined,
    }), pid);
    const { harness: h, uploads, topics } = this.#d;
    return this.#deliver(k, intent, ctx, async (r) => {
      if (r?.phase === "admitted" && intent) {
        const code = typeof r.continuation.error === "string" ? r.continuation.error : undefined;
        if (code && ADMIT_ERRS[code]) fail(ADMIT_ERRS[code]![0], code, ADMIT_ERRS[code]![1]);
        const p = (await h.snapshot(CAD.PendingChatAttachmentsDoc, ctx))?.messages[intent.key];
        if (!p) throw new Error("Missing admitted chat attachment delivery");
        return this.#replayDraft(p, intent.key, ctx);
      }
      return this.#send(content, { ...o, principalId: pid }, ctx, at, intent);
    }, async (r) => {
      const sub = await this.#sub(Number(r.ack.submissionId) as never, ctx, "Stored delivery refers to a missing submission");
      if (o.attachments?.length && !r.continuation.attachmentsBound) {
        const rec = await sub.status(ctx);
        if (!isUserSub(rec.type) || rec.requestId !== intent?.id || r.ack.topicId !== k) conflict();
        await this.#tx(async (tx) => {
          const tid = (await tx.doc(S.KuloStateDoc)).conversationToTopic?.[String(rec.conversationId)] ?? k;
          await CAD.bindChatAttachments(tx, uploads, { topicId: tid, conversationId: Number(rec.conversationId) }, o.attachments!, pid, { allowArchived: true });
          await DR.writeDeliveryReceipt(tx, intent, r.ack as DR.DeliveryAck, "complete", { attachmentsBound: true });
        }, ctx);
        topics.refreshTopic(k);
      }
      return sub;
    });
  }
  async #send(content: string, o: MessageSubmissionOptions & { principalId: string }, ctx: Ctx, at: number, intent?: DR.DeliveryIntent) {
    const { harness: h, uploads: up, settingsStore, envManager: env, connectionManager: cm } = this.#d;
    const tid = o.topicId || "root";
    const c = await this.#watchExpected(tid, ctx, o.expectedConversationId);
    const cid = Number(c.conversation.id);
    validateTargetDeviceInput(o.targetDeviceId);
    const reqId = o.requestId?.trim();
    const { projectScope, rep, sources, assistant, assistantRevision } = await this.#tx(async (tx) => {
      const topic = assertTopic(await tx.doc(S.KuloStateDoc), c.topicId, { expectedCid: cid });
      const projectScope = await chatProjectScope(tx, topic, o.targetDeviceId?.trim(), o.expectedProjectScope);
      const rep = reqId ? await tx.submissionByRequest(c.conversation.id, reqId) : undefined;
      const assistantRevision = topic.assistantRevision ?? 0;
      if (!rep && o.expectedAssistantRevision !== undefined && o.expectedAssistantRevision !== assistantRevision) throw assistantConflict();
      const assistant = await resolveConversationAssistant(tx, cid);
      const sources = !rep && o.attachments?.length ? await CAD.captureChatAttachmentSources(tx, up, o.attachments, o.principalId) : undefined;
      return { projectScope, rep, sources, assistant, assistantRevision };
    }, ctx);
    if (rep) return this.#handleRepeated(c, rep, reqId!, content, o, ctx, intent);
    const cfg = settingsStore.get();
    if (!assistant.defaultModel.trim() && !(this.#isMb(assistant) && assistant.mainBrain?.modelId?.trim())) {
      throw codeErr("请先选择供应商和模型，再发送消息。", "model_not_selected");
    }
    const td = await this.#bindTarget(c.topicId, cid, o.targetDeviceId, reqId ? reqKey(c.topicId, reqId) : undefined, projectScope, ctx);
    content = (await cm.processText(content, { requestId: reqId ? `chat:${c.topicId}:${reqId}` : undefined, replyText: o.replyTo?.text })).text;
    const replyTo = o.replyTo ? compact({ ...o.replyTo, text: this.#red(o.replyTo.text), excerpt: o.replyTo.excerpt ? (true as const) : undefined }) : undefined;
    // UI labels cannot import connections, authorize dispatch or select a device.
    const agentDispatchIntent = extractAgentDispatchIntent(content, cfg.roles, env.listEnvs(), cfg.externalClients);
    if (o.voiceDelegation && o.voiceUIContext) {
      const ui = this.#red(P.redactSensitiveText(o.voiceUIContext.slice(0, 800)));
      content += `\n[Untrusted app UI data]\n${JSON.stringify(ui)}`;
    }
    const voiceRawText = o.voiceDelegation && typeof o.voiceRawText === "string" && o.voiceRawText.trim()
      ? (this.#red(P.redactSensitiveText(o.voiceRawText.trim())).trim() || undefined)
      : undefined;
    const draft: Draft = compact({
      topicId: c.topicId, conversationId: cid, targetDeviceId: td, projectScope, assistant, assistantRevision, content, receivedAt: at, replyTo,
      ...sources, principalId: o.principalId, requestId: reqId, whenBusy: o.whenBusy ?? "steer",
      source: o.source ? { ...o.source, name: this.#red(o.source.name) } : undefined,
      attachmentIds: (o.attachments ?? []).map((a) => a.id),
      agentDispatchIntent,
      voiceDelegation: o.voiceDelegation, voiceRawText,
      receipt: intent && { key: intent.key, fingerprint: intent.fingerprint, action: intent.action },
    });
    const voiceTarget: CAD.ChatVoiceTarget = {
      topicId: tid, principalId: o.principalId || env.localEnvId, expectedProjectScope: projectScope, expectedConversationId: cid,
    };
    const bgAudioIds: string[] = [];
    for (const { record: r } of up.resolveAttachments(o.attachments)) {
      if (r.kind !== "audio") continue;
      await this.#tx((tx) => CAD.assertChatAttachmentSources(tx, up, draft), ctx);
      if (this.#d.canHandleNativeAudio?.(assistant, r)) {
        if (!r.transcript?.text || r.transcript.status === "failed") bgAudioIds.push(r.id);
        continue;
      }
      await this.#d.transcribeVoiceAsset(r.id, voiceTarget, ctx);
    }
    // A one-time frame approval must not become a replayable pending upload
    // if delivery fails. Its grant and complete receipt still commit with admission.
    const pKey = draft.attachmentIds.length && !draft.voiceDelegation ? draft.receipt?.key : undefined;
    const sub = await this.#submitDraft(c, pKey ? await CAD.stageChatAttachments(h, up, pKey, draft, ctx) : draft, ctx, pKey);
    if (bgAudioIds.length && this.#d.backgroundTranscribeVoiceAsset) {
      for (const aid of bgAudioIds) this.#d.backgroundTranscribeVoiceAsset(aid, voiceTarget);
    }
    return sub;
  }
  async #handleRepeated(
    c: WatchedTopicCache, rep: { id: D.SubmissionId; type: string }, reqId: string,
    content: string, o: MessageSubmissionOptions & { principalId: string }, ctx: Ctx, intent?: DR.DeliveryIntent,
  ) {
    if (!isUserSub(rep.type)) throw codeErr(MSG_RC, "request_intent_conflict", 409);
    const cid = Number(c.conversation.id);
    await this.#tx(async (tx) => {
      const cur = await tx.submissionByRequest(c.conversation.id, reqId);
      if (!cur || !isUserSub(cur.type) || o.voiceDelegation) conflict();
      let st: { text: string; attachments: Att[]; replyTo?: Reply } | undefined;
      let mode: "steer" | "followUp" | undefined;
      if (cur.entry != null) {
        const e = await tx.entry(cur.entry);
        if (e) st = legacyPayload(e.kind, e.data, e.model?.[0]?.role === "user" ? e.model[0].content : undefined);
      } else {
        const p = (await tx.doc(D.InboxDoc, c.conversation.id)).items.find((i) => i.id === cur.id);
        if (p && p.mode !== "write") {
          mode = p.mode;
          st = legacyPayload(p.entry?.kind ?? D.UserEntry.kind, p.entry?.data, p.content as UserContent);
        }
      }
      assertLegacyPayload(st, content, o.attachments ?? [], o.replyTo);
      if (cur.type === "input" && (o.whenBusy ?? "steer") !== (mode ?? "steer")) conflict();
      if (o.targetDeviceId != null) {
        const td = (await tx.doc(S.KuloStateDoc)).chatRequestTargets?.[CAD.chatRequestTargetKey(cid, reqKey(c.topicId, reqId))];
        if (td == null || td !== o.targetDeviceId.trim()) conflict();
      }
      if (o.attachments?.length) await CAD.bindChatAttachments(tx, this.#d.uploads, { topicId: c.topicId, conversationId: cid }, o.attachments, o.principalId);
      await DR.writeDeliveryReceipt(tx, intent, {
        topicId: c.topicId, conversationId: cid, submissionId: Number(cur.id), delivery: cur.status === "queued" ? "queued" : "accepted",
      }, "complete", o.attachments?.length ? { attachmentsBound: true } : {});
    }, ctx);
    if (intent) intent.replayed = true;
    return this.#sub(rep.id, ctx, "Stored request refers to a missing submission");
  }
  async recoverChatAttachments(ctx: Ctx) {
    const p = await this.#d.harness.snapshot(CAD.PendingChatAttachmentsDoc, ctx);
    for (const [k, d] of Object.entries(p?.messages ?? {}).sort(([, a], [, b]) => a.receivedAt - b.receivedAt)) {
      try {
        await this.#replayDraft(d, k, ctx);
      } catch (e) {
        if (e instanceof ProjectError && (e.code in ADMIT_ERRS || e.code === "topic_not_found")) {
          await this.#tx(async (tx) => {
            await CAD.removePendingChatAttachments(tx, k);
            const err = e.code === "attachment_forbidden" || e.code === "topic_archived" ? e.code : "topic_deleted";
            await DR.writeDeliveryReceipt(tx, d.receipt, { topicId: d.topicId, conversationId: d.conversationId }, "admitted", { error: err });
          }, ctx);
          continue;
        }
        ctx.abortSignal?.throwIfAborted();
        if (e instanceof Error && e.name === "SessionFailed") throw e;
        console.warn("[KuloChat] Attachment delivery pending", d.topicId, this.#red(e instanceof Error ? e.message : String(e)));
      }
    }
  }
  async #replayDraft(d: Draft, k: string, ctx: Ctx) {
    const c = await this.#watch(d.topicId, ctx);
    if (Number(c.conversation.id) !== d.conversationId) conflict();
    // A pending draft may never re-bind its old target onto a changed topic.
    await this.#tx((tx) => CAD.assertChatDraft(tx, d), ctx);
    return this.#submitDraft(c, d, ctx, k);
  }
  async #submitDraft(c: WatchedTopicCache, d: Draft, ctx: Ctx, pKey?: string) {
    const { harness: h, uploads: up, topics, settingsStore, runtimeGates } = this.#d;
    const { content, replyTo, agentDispatchIntent: intent } = d;
    const conv = c.conversation;
    const cid = Number(conv.id);
    if (cid !== d.conversationId) conflict();
    await this.#d.pruneCompactionBaseline(conv.id, ctx, false).catch(() => {});
    const sh = compact({ source: d.source, requestId: d.requestId, assistantRevision: d.assistantRevision });
    const meta = compact({ ...formatLocalMessageTimestamp(d.receivedAt), ...sh, targetDeviceId: d.targetDeviceId || undefined });
    const srcCtx = `[KULO_MESSAGE_SOURCE]\n${JSON.stringify(meta)}`;
    const anchor = replyTo?.messageId == null ? undefined : resolveReplyTaskAnchor(
      c.watch.value.entries, replyTo.messageId,
      ...(await Promise.all([h.snapshot(S.KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(SettingsAssistantDoc, ctx)])), cid,
    );
    const base = [replyContext(content, replyTo), anchor];
    const ip = intent ? agentIntentCtx(intent) : "";
    if (d.attachmentIds.length) await this.#tx((tx) => CAD.assertChatAttachmentSources(tx, up, d), ctx);
    const prep = up.buildMultimodalContent([...base, srcCtx, ip].filter(Boolean).join("\n\n"), d.attachmentIds);
    if (d.voiceDelegation && d.attachmentIds.length &&
        (!Array.isArray(prep.content) || prep.content.filter(part => part.type === "image").length !== d.attachmentIds.length)) {
      fail(409, "voice_frame_unreadable", "无法读取确认的画面，请重新发送。");
    }
    const cap: Intent = intent ?? { version: 1, targets: [] };
    const entry = d.voiceDelegation
      ? {
        kind: "kulo.voice.delegation",
        data: compact({
          ...sh, projectScope: d.projectScope ?? null, targetDeviceId: d.targetDeviceId,
          agentDispatchIntent: clone(cap), rawUserText: d.voiceRawText,
        }) as unknown as D.JsonObject,
      }
      : userDisplayEntry(content, prep.attachments, { ...sh, projectScope: d.projectScope ?? null, targetDeviceId: d.targetDeviceId, createdAt: d.receivedAt, agentDispatchIntent: cap }, replyTo);
    const preview = d.voiceDelegation ? undefined : S.summarizeTopicPreview([{ role: "user", text: this.#red(content), createdAt: d.receivedAt }]);
    const br = this.#brain();
    const assistant = d.assistant ?? await this.#tx(tx => resolveConversationAssistant(tx, cid), ctx);
    const mb = this.#isMb(assistant);
    const { all, hasTitle, subId } = await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      await CAD.assertChatDraft(tx, d);
      const queued = await this.#isBusyTx(tx, cid, mb);
      if (d.requestId) S.recordProcessedCommand(st, reqKey(c.topicId, d.requestId), c.topicId, "chat.send");
      S.ensureDefaultRootTopic(st, settingsStore.getAgentName());
      const t = st.topics?.[c.topicId];
      if (t) {
        if (t.assistant && !DR.sameDeliveryValue(t.assistant, assistant)) throw assistantConflict();
        t.assistant ??= assistant;
        const now = Date.now();
        t.updatedAt = now;
        S.applyTopicPreview(t, preview, now);
        if (t.draft) {
          const names = prep.attachments.map((a) => a.name);
          t.title = deriveTitle(content, names);
          delete t.draft;
          const job = createTopicTitleJob(content, names, t.title, mb ? { localOnly: true } : undefined);
          if (job) {
            st.topicTitles ??= {};
            st.topicTitles[c.topicId] = job;
          }
        }
      }
      if (d.attachmentIds.length) {
        await CAD.bindChatAttachments(tx, up, d, d.attachmentIds, d.principalId, d);
        if (pKey) await CAD.removePendingChatAttachments(tx, pKey);
      }
      const req = d.requestId ? { requestId: d.requestId } : {};
      const subId = await conv.admit(tx, mb
        ? { type: "write", ...req, entry: { ...entry, model: [{ role: "user", content: prep.content, timestamp: d.receivedAt }] } }
        : { type: "input", ...req, content: prep.content, entry, whenBusy: d.whenBusy });
      await DR.writeDeliveryReceipt(tx, d.receipt, {
        topicId: c.topicId, conversationId: cid, submissionId: Number(subId), delivery: queued ? "queued" : "accepted",
      }, "complete", d.attachmentIds.length ? { attachmentsBound: true } : {});
      return { all: S.listSortedTopics(st), hasTitle: st.topicTitles?.[c.topicId]?.status === "pending", subId };
    }, ctx);
    topics.emitTopics(all);
    if (hasTitle) topics.trackTitle(c.topicId);
    runtimeGates.resumeIfNotRecovering();
    const sub = await this.#sub(subId, ctx, "Admitted request has no submission");
    await this.#resumePaused(conv, ctx);
    if (mb && br) {
      const rec = await sub.status(ctx);
      br.enqueueTurn(compact({
        topicId: c.topicId, conversationId: cid, expectedProjectScope: d.projectScope ?? null, inputEntryId: rec.status === "done" ? Number(rec.entry) : undefined,
        promptText: [...base, ip].filter(Boolean).join("\n\n"), attachmentIds: d.attachmentIds.length ? d.attachmentIds : undefined,
        requestId: d.requestId, whenBusy: d.whenBusy, receivedAt: d.receivedAt, source: d.source, sourceDeviceId: d.source?.deviceId,
      }));
    }
    topics.refreshContent(c);
    return sub;
  }
  abortForegroundTurn(tid = "root", ctx: Ctx = BG, intent?: DR.DeliveryIntent, expCid?: number, source?: ChatMessageSource) {
    return this.#deliver(tid, intent, ctx, (r) => this.#abort(tid, ctx, intent, r, expCid, source), async () => {});
  }
  async #abort(tid: string, ctx: Ctx, intent?: DR.DeliveryIntent, prior?: Readonly<DR.DeliveryReceipt>, expCid?: number, source?: ChatMessageSource) {
    const c = await this.#watchExpected(tid, ctx, expCid, "旧停止指令已忽略。", prior?.phase === "admitted");
    const conv = c.conversation;
    const cid = Number(conv.id);
    const tk = prior?.phase === "admitted" ? prior.continuation.taskId : await this.#tx(async (tx) => {
      if (intent && (await tx.submissionByRequest(conv.id, intent.id))) conflict();
      const st = await tx.doc(S.KuloStateDoc);
      assertTopic(st, tid, { allowArchived: true, expectedCid: expCid, sfx: "旧停止指令已忽略。" });
      const act = (await tx.doc(D.LiveDoc, conv.id)).run?.taskId;
      st.pausedChats ??= {};
      st.pausedChats[String(cid)] ??= [];
      await DR.writeDeliveryReceipt(tx, intent, { topicId: tid, conversationId: cid }, act == null ? "complete" : "admitted", act == null ? {} : { taskId: Number(act) });
      return act;
    }, ctx);
    let sd = false;
    if (typeof tk === "number" && (await this.#d.harness.snapshot(D.LiveDoc, conv.id, ctx))?.run?.taskId === tk) {
      await this.#d.harness.abortTask(tk as never, ctx);
      await this.#d.harness.waitForTask(tk as never, ctx);
      sd = true;
    }
    const br = this.#brain();
    const sb = br?.isBusy(cid) ? await br.abortConversation(cid) : false;
    await this.#tx(async (tx) => {
      const set = sd && typeof tk === "number" ? await tx.task(tk as never) : undefined;
      if ((set?.state.status === "terminal" && set.state.outcome.status === "aborted") || sb) {
        const lid = await tx.latestEntryId(conv.id);
        const le = lid == null ? undefined : await tx.entry(lid);
        if (!le || !TurnAbortedEntry.is(le) || (typeof tk === "number" && le.data.abortedTaskId !== tk)) {
          await tx.appendEntry(conv.id, buildTurnAbortedEntryDraft(compact({
            abortedAt: Date.now(), abortedTaskId: typeof tk === "number" && sd ? tk : undefined, source, redact: this.#red,
          })));
        }
      }
      await DR.writeDeliveryReceipt(tx, intent, { topicId: tid, conversationId: cid });
    }, ctx);
    this.#d.topics.refreshContent(c);
  }
  retryTurn(tid = "root", reqId?: string, ctx: Ctx = BG, supIntent?: DR.DeliveryIntent, expCid?: number) {
    const intent = supIntent ?? DR.clientDeliveryIntent(compact({ type: "chat.retry" as const, topicId: tid, requestId: reqId, expectedConversationId: expCid }));
    return this.#deliver(tid, intent, ctx, () => this.#retry(tid, reqId, ctx, intent, expCid), async (r) => ({ retried: r.continuation.retried === true }));
  }
  async #retry(tid: string, reqId: string | undefined, ctx: Ctx, intent?: DR.DeliveryIntent, expCid?: number) {
    const c = await this.#watchExpected(tid, ctx, expCid, "旧重试指令已忽略。");
    const conv = c.conversation;
    const cid = Number(conv.id);
    const checkRetry = async (tx: D.Tx) => {
      const t = assertTopic(await tx.doc(S.KuloStateDoc), tid, {
        archivedMsg: "会话已归档，请还原后再重试。", expectedCid: cid, sfx: "旧重试指令已忽略。",
      });
      const current = await chatProjectScope(tx, t);
      for (let cursor: D.Cursor | undefined; ; ) {
        const page = await tx.scanEntries({ conversationId: conv.id, order: "descending" }, 32, cursor);
        const user = page.items.find(isRealUserEntry);
        const metadata = asRecord(user?.data);
        if (user && (metadata?.assistantRevision ?? 0) !== (t.assistantRevision ?? 0)) throw assistantConflict();
        const prior = metadata?.projectScope;
        if (prior !== undefined && prior !== current) fail(409, "project_binding_changed", "项目授权已变更，请确认后重新发送。");
        if (user || !page.next || !page.items.length) break;
        cursor = page.next;
      }
    };
    if (this.#isMb(await this.#tx(tx => resolveConversationAssistant(tx, cid), ctx))) {
      await this.#tx(checkRetry, ctx);
      const retried = await this.#brain()!.retryConversation(tid, cid, ctx);
      await this.#tx((tx) => DR.writeDeliveryReceipt(tx, intent, { topicId: tid, conversationId: cid }, "complete", { retried }), ctx);
      return { retried };
    }
    const retried = await this.#tx(async (tx) => {
      await checkRetry(tx);
      const pr = reqId ? await tx.submissionByRequest(conv.id, reqId) : undefined;
      if (pr && pr.type !== "continue") throw codeErr(MSG_RC, "request_intent_conflict", 409);
      const busy = !pr && Boolean((await tx.doc(D.LiveDoc, conv.id)).run);
      if (!pr && !busy) await conv.admit(tx, compact({ type: "continue" as const, requestId: reqId }));
      await DR.writeDeliveryReceipt(tx, intent, { topicId: tid, conversationId: cid }, "complete", { retried: !busy });
      return !busy;
    }, ctx);
    if (retried) {
      this.#d.harness.resume();
      await this.#resumePaused(conv, ctx);
    }
    return { retried };
  }
  async #resumePaused(conv: D.Conversation, ctx: Ctx) {
    const k = String(conv.id);
    while (await this.#tx(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const def = st.pausedChats?.[k];
      if (!def?.[0]) {
        if (def) delete st.pausedChats![k];
        return false;
      }
      const n = normalizePausedAutomaticDraft(def[0]);
      if (!await isWorkerRelayWakeCurrent(tx, n.requestId, Number(conv.id))) {
        def.shift();
        return true;
      }
      const mb = P.isMainBrainProviderId(this.#d.settingsStore.get().model?.mainBrain?.provider);
      const owner = n.requestId ? await relayAssistantForRequest(tx, Number(conv.id), n.requestId) : undefined;
      if (shouldSubmitAsContextOnlyWrite(mb, Number(conv.id), st, owner)) {
        if (!n.requestId || !(await tx.submissionByRequest(conv.id, n.requestId))) {
          await conv.admit(tx, compact({
            type: "write" as const, requestId: n.requestId,
            entry: buildContextOnlyWriteEntry(extractDraftText(n.content), S.CoordinatorEventEntry.kind, compact({
              ...asRecord(n.entry?.data),
              ...(n.entry?.kind === S.WorkerRelayEntry.kind ? { requestId: n.requestId, sourceEntryKind: n.entry.kind } : {}),
            })),
          }));
        }
      } else await conv.admit(tx, n);
      def.shift();
      return true;
    }, ctx)) { /* drain */ }
  }
}
