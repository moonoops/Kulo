import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { modelTimedOut } from "./ambient-inference.js";
import { AssistantDoc } from "./assistant-state.js";
import type { BackgroundQuery } from "./background-evidence.js";
import type { InferenceReceipt } from "./background-observation.js";
import { groupLink, groupOutcome } from "./conversation-links.js";
import { canonicalFingerprint as fingerprint } from "./capability-helpers.js";
import * as CAD from "./chat-attachment-deliveries.js";
import { activeMember } from "./workspace-run-state.js";
import { chatWorkspaceMentions, KuloUserEntry, WorkspaceReceived, type GroupInput } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import * as DR from "./delivery-receipts.js";
import type { ChatDraft, HubChatPipelineDeps } from "./hub-chat-pipeline.js";
import type { WatchedTopicCache as Cache } from "./hub-topic-manager.js";
import { nativeMemoryScopeInTx } from "./native-memory-scope.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import * as S from "./state.js";
import { BuiltinMemoryDoc, historySearchEnabled } from "./summary-source-doc.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { assistantConflict } from "./topic-assistant.js";
import { prepareWorkspaceAssignment, priorAssignmentCategories } from "./workspace-assignment.js";
import { greetingOnly } from "./workspace-assignment-intent.js";
import { memberGrantKey } from "./workspace-binding.js";
import { WORKSPACE_INTERRUPTED, workspaceAuthor, workspaceTurnId } from "./workspace-context.js";
import { captureWorkspaceEffort, planWorkspaceMessage, routeWorkspaceMessage, workspaceAtEffort, type Route, type WorkspacePlan } from "./workspace-routing.js";
import { workspaceDirectories } from "./workspace-rules.js";
import { routedPassages, workspaceRoutingBatch, workspaceRoutingEvidence } from "./workspace-routing-evidence.js";

export type { GroupInput } from "./chat-submissions.js";

type State = S.KuloDurableState;
type Hooks = {
  busy(tx: D.Tx, cid: number): Promise<boolean>;
  route(st: Readonly<State>, t: P.TopicSummary, readNames: boolean): Route | undefined;
  validate(member: Route["members"][number]): Promise<boolean>;
  submit(c: Cache, draft: ChatDraft): Promise<unknown>;
};
type Job = { input: GroupInput; controller: AbortController; cache: Cache; routing?: InferenceReceipt; authority?: string };

// Keep the authorization for a decision stable across reads and model calls.
// New messages do not revoke it. Neither transcript excerpts nor queries are
// stored in the durable queue or diagnostic receipts.
async function routingAuthority(tx: D.Tx, st: State, cid: number) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  const member = st.workspaceAgents?.orchestrator;
  return fingerprint([
    await nativeMemoryScopeInTx(tx), memory.pendingRevokeAll, memory.historyFloors?.[cid],
    memory.historyConsent?.grants[cid], historySearchEnabled(memory), st.workspaceMemory?.replayRevision?.[cid],
    (await tx.doc(AssistantDoc)).backgroundModel, member?.bindingRevision, member?.assistant,
  ]);
}

function failureMessage(error: unknown) {
  const code = asRecord(error)?.code;
  switch (code) {
    case "workspace_mention_required": return "暂时无法判断该由谁回复，请用 @ 点名希望回复的成员。";
    case "assistant_model_disabled": return "潜意识模型已关闭，无法自动分配回复。请开启潜意识模型或用 @ 点名。";
    case "assistant_model_unavailable":
    case "ambient_cloud_fallback_disallowed":
    case "assistant_model_thinking_configuration": return "潜意识模型不可用，无法自动分配回复。请检查模型设置或用 @ 点名。";
    case "assistant_model_input_length": return "消息超过潜意识模型的输入上限，请缩短内容或用 @ 点名。";
    case "assistant_model_output_length": return "潜意识模型的选人结果被截断，请用 @ 点名需要回复的成员。";
    case "assistant_model_invalid_response": return "潜意识模型返回了无效的成员信息，请重新发送或用 @ 点名。";
    case "workspace_review_invalid_response": return "主模型复核未返回有效成员，请重新发送或用 @ 点名。";
    case "workspace_review_failed": return "主模型复核失败，请重新发送或用 @ 点名。";
    case "assistant_model_request_failed": return "潜意识模型请求失败，请重新发送或用 @ 点名。";
    case "topic_assistant_unavailable":
    case "model_not_selected": return "成员的模型不可用，请检查 Agent 设置后重新发送。";
    case "workspace_agent_disabled":
    case "topic_assistant_changed":
    case "project_binding_changed":
    case "target_device_busy":
    case "attachment_forbidden": return "群成员、模型或授权已变更，请核对后重新发送。";
  }
  if (modelTimedOut(error)) return "潜意识模型分拣超时，请重新发送或用 @ 点名。";
  return "未能安排成员回复，请稍后重新发送。";
}

async function consumeInput(tx: D.Tx, st: State, job: Job) {
  const { conversationId: cid, entryId, selected: [member] } = job.input;
  const q = st.workspaceInbox?.[String(cid)];
  const idx = q?.findIndex(i => i.entryId === entryId && (!member || i.selected.includes(member)));
  if (!q || idx === undefined || idx < 0) throw assistantConflict();
  q.splice(idx, 1);
  if (!q.length) delete st.workspaceInbox![String(cid)];
  if (job.routing) (await groupLink(tx, cid, entryId)).routing = job.routing;
}

export class WorkspaceInbox {
  readonly #d: HubChatPipelineDeps;
  readonly #hooks: Hooks;
  readonly #pending = new Set<number>();
  readonly #active = new Map<number, Job>();
  #closed = false;

  constructor(deps: HubChatPipelineDeps, hooks: Hooks) {
    this.#d = deps;
    this.#hooks = hooks;
  }

  binding(st: Readonly<State>, route: Route) {
    const cfg = this.#d.settingsStore.get();
    return fingerprint([route.revision, route.adminId, route.members.map(({ id, name, assistant }) =>
      [id, name, assistant, st.workspaceAgents?.[id]?.bindingRevision, memberGrantKey(assistant, cfg.externalClients, cfg.model)])]);
  }

  async #check(tx: D.Tx, st: State, d: CAD.ChatDeliveryDraft, binding: string, efforts?: GroupInput["efforts"]) {
    const { uploads } = this.#d;
    if (d.attachmentIds.length) await CAD.assertChatAttachmentSources(tx, uploads, d);
    else await CAD.assertChatDraft(tx, d);
    const t = CAD.assertChatDestination(st, d);
    if (t.collaboration?.directories?.length) workspaceDirectories(t.collaboration.directories, await tx.doc(KuloProjectsDoc));
    const route = this.#hooks.route(st, t, !greetingOnly(d.content));
    if (!route || route.direct) throw assistantConflict();
    if (efforts) route.members = route.members.map(m => workspaceAtEffort(m, efforts.find(e => e.id === m.id)));
    if (binding !== this.binding(st, route)) throw assistantConflict();
    return route;
  }

  async receive(c: Cache, d: ChatDraft, binding: string, plan: WorkspacePlan, ctx: Context) {
    const { harness, topics, uploads } = this.#d;
    const { topicId, conversationId: cid, attachmentIds, requestId, receivedAt, projectScope, targetDeviceId, source, principalId } = d;
    const preview = S.summarizeTopicPreview([{ role: "user", text: this.#d.connectionManager.redact(d.content), createdAt: receivedAt }]);
    const { id, all } = await harness.commit(async tx => {
      const st = await tx.doc(S.KuloStateDoc);
      const route = await this.#check(tx, st, d, binding);
      const attachments = uploads.resolveAttachments(attachmentIds).map(a => uploads.toChatAttachment(a.record));
      const data = compact({
        kuloContentVersion: 1, text: d.content, attachments, replyTo: d.replyTo, source, requestId, createdAt: receivedAt,
        projectScope, targetDeviceId, workspaceGroup: d.workspaceGroup, assistantRevision: d.assistantRevision,
        workspaceParallel: d.parallel, workspaceRecipients: plan.recipients.map(m => m.id),
        workspaceAuthor: d.parallel && plan.recipients.length === 1 ? d.workspaceAuthor : undefined,
        workspaceAssignment: d.workspaceGroup ? { mentions: plan.request.mentions } : undefined,
      });
      const conversationId = c.conversation.id;
      const inbox = await tx.doc(D.InboxDoc, conversationId);
      if (inbox.items.some(i => i.mode === "write" && i.entry.head === "self")) throw assistantConflict();
      if (attachmentIds.length) await CAD.bindChatAttachments(tx, uploads, d, attachmentIds, principalId, d);
      // Both ids are needed in this transaction. Durable disallows reading
      // a submission back after its table write.
      const entry = await tx.appendEntry(conversationId, { kind: d.parallel ? KuloUserEntry.kind : WorkspaceReceived.kind, data: data as unknown as D.JsonObject });
      const { id } = await tx.createSubmission({ type: "write", status: "done", conversationId, requestId, entry: entry.id });
      if (requestId) S.recordProcessedCommand(st, `req:${topicId}:${requestId}`, topicId, "chat.send");
      const t = st.topics![topicId]!;
      t.updatedAt = Date.now();
      S.applyTopicPreview(t, preview, t.updatedAt);
      st.workspaceInbox ??= {};
      st.workspaceInbox[String(cid)] ??= [];
      const members = plan.recipients.map(m => m.id);
      const efforts = d.parallel ? route.members.map(captureWorkspaceEffort) : undefined;
      for (const selected of d.parallel ? members.map(m => [m]) : [members]) st.workspaceInbox[String(cid)]!.push(compact({
        parallel: d.parallel, entryId: Number(entry.id), binding, selected, efforts, requestKey: fingerprint(plan.request),
        topicId, conversationId: cid, attachmentIds, requestId, receivedAt, projectScope, targetDeviceId, source, principalId,
        clientInput: d.clientInput, seenSpeechIds: d.seenSpeechIds, assistantRevision: d.assistantRevision,
        sourceScopes: d.sourceScopes, sourceProjectScopes: d.sourceProjectScopes, whenBusy: d.whenBusy,
      }));
      await DR.writeDeliveryReceipt(tx, d.receipt, { topicId, conversationId: cid, submissionId: Number(id), delivery: "accepted" },
        "complete", attachmentIds.length ? { attachmentsBound: true } : {});
      return { id, all: S.listSortedTopics(st) };
    }, ctx);
    this.#pending.add(cid);
    this.kick(topicId, cid);
    topics.emitTopics(all);
    topics.refreshContent(c);
    const sub = await harness.submission(id, ctx);
    if (!sub) throw new Error("Missing group receipt");
    return sub;
  }

  // Consume and admit the model turn atomically. A crash can repeat selection
  // but can never deliver a second user turn for the same receipt.
  async consume(tx: D.Tx, st: State, d: ChatDraft, busy: boolean) {
    const cid = d.conversationId;
    const job = this.#active.get(cid);
    if (!job || job.controller.signal.aborted || job.input.entryId !== d.workspaceReceivedId) throw assistantConflict();
    if (busy) throw new ProjectError(409, "workspace_busy", "已有成员正在回复。");
    await this.#check(tx, st, d, job.input.binding, job.input.efforts);
    if (job.authority && job.authority !== await routingAuthority(tx, st, cid)) throw assistantConflict();
    await consumeInput(tx, st, job);
  }

  overlay(cid: number, live: P.LiveStreamState): P.LiveStreamState {
    const job = this.#active.get(cid);
    if (!job || live.busy) return live;
    return { ...live, busy: true, author: undefined, runFailure: undefined, workspaceTurnId: workspaceTurnId(cid, job.input.entryId) };
  }

  kick(tid: string, cid: number) {
    if (this.#closed || !this.#pending.has(cid)) return;
    void this.#d.delivery.queueChat(tid, async () => {
      if (this.#closed || this.#active.has(cid) || !this.#pending.has(cid)) return;
      const cache = await this.#d.topics.resolveWatchedTopic(tid, BG);
      const input = await this.#d.harness.commit(async tx => {
        const st = await tx.doc(S.KuloStateDoc);
        const queue = st.workspaceInbox?.[String(cid)];
        if (!queue?.length) return null;
        const head = queue.find(row => !row.selected.some(id => activeMember(st, cid, id)));
        if (!head) return;
        if (head.topicId !== tid || Number(cache.conversation.id) !== cid) return null;
        if (!head.parallel && ((st.workspaceReplies?.[String(cid)]?.remaining.length && !cache.live.runFailure) || await this.#hooks.busy(tx, cid))) return;
        return clone(head);
      }, BG);
      if (input === null) this.#pending.delete(cid);
      if (!input || this.#closed) return;
      const job = { input, cache, controller: new AbortController() };
      this.#active.set(cid, job);
      this.#d.topics.refreshContent(cache);
      // Neither the topic lock nor the originating socket owns inference.
      setImmediate(() => void this.#run(job).catch(() => this.#warn()));
    }).catch(() => this.#warn());
  }

  #warn() {
    if (!this.#closed) console.warn("[KuloChat] Failed to process the durable group inbox");
  }

  async #run(job: Job) {
    const { cache, input, controller: { signal } } = job;
    const { topicId, conversationId: cid, entryId } = input;
    const { delivery, harness, topics } = this.#d;
    try {
      signal.throwIfAborted();
      const redact = (s: string) => this.#d.connectionManager.redact(s);
      const project = input.projectScope ?? null;
      const { draft, route, plan, scope, review } = await harness.commit(async tx => {
        const st = await tx.doc(S.KuloStateDoc);
        const entry = await tx.entry(entryId as D.EntryId);
        if (!entry || entry.conversationId !== cid || !(WorkspaceReceived.is(entry) || input.parallel && KuloUserEntry.is(entry)) ||
          !st.workspaceInbox?.[String(cid)]?.some(i => i.entryId === entryId)) throw assistantConflict();
        const draft = compact({ ...input, content: entry.data.text, replyTo: entry.data.replyTo, workspaceReceivedId: entryId });
        const route = await this.#check(tx, st, draft, input.binding, input.efforts);
        const plan = planWorkspaceMessage(route, draft.content, undefined, {
          workspaceMentions: chatWorkspaceMentions(entry.data, draft.content),
        });
        if (fingerprint(plan.request) !== input.requestKey) throw assistantConflict();
        plan.recipients = input.selected.map(id => {
          const member = route.members.find(m => m.id === id);
          if (!member) throw assistantConflict();
          return member;
        });
        const scope = !plan.recipients.length && plan.body.trim() ? {
          authority: await routingAuthority(tx, st, cid),
          context: await workspaceRoutingEvidence(tx, st, cid, project, entryId, redact),
          searchable: historySearchEnabled(await tx.doc(BuiltinMemoryDoc)),
        } : undefined;
        const review = scope && route.members.some(m => m.id === "kulo")
          ? await this.#d.prepareRoutingReview?.(tx, topicId, cid) : undefined;
        return { ...clone({ draft, route, plan, scope }), review };
      }, BG);
      job.authority = scope?.authority;
      const checked = (batch?: readonly BackgroundQuery[]) => harness.commit(async tx => {
        signal.throwIfAborted();
        const st = await tx.doc(S.KuloStateDoc);
        if (!st.workspaceInbox?.[String(cid)]?.some(i => i.entryId === entryId)) throw assistantConflict();
        await this.#check(tx, st, draft, input.binding, input.efforts);
        if (job.authority !== await routingAuthority(tx, st, cid)) throw assistantConflict();
        return batch ? workspaceRoutingBatch(tx, st, cid, project, entryId, redact, batch) : [];
      }, BG);
      let passages: S.WorkspacePassage[] | undefined;
      const { recipients, request } = await routeWorkspaceMessage(route, plan, this.#d.completeBackgroundJson, signal,
        input.requestId, async () => { await checked(); }, receipt => { job.routing = receipt; },
        scope && { review, context: scope.context, evidence: { sources: scope.searchable && scope.context ? ["history", "work"] : [], queryBatch: checked },
          onEvidence: rows => { passages = routedPassages(rows); } });
      for (const member of recipients) {
        signal.throwIfAborted();
        await this.#hooks.validate(member);
      }
      await delivery.queueChat(topicId, async () => {
        signal.throwIfAborted();
        const st = await harness.snapshot(S.KuloStateDoc, BG);
        if (!st || !st.workspaceInbox?.[String(cid)]?.some(i => i.entryId === entryId)) return;
        const assignment = prepareWorkspaceAssignment(st, cid, request, recipients.map(m => m.id),
          priorAssignmentCategories(cache.watch.value.entries, draft.replyTo), !input.requestId?.startsWith("kulo:"));
        const [first, ...rest] = recipients;
        if (!first) throw assistantConflict();
        await this.#hooks.submit(cache, compact({
          ...draft, passages, assignment, agentDispatchIntent: assignment.intent, assistant: first.assistant, workspaceAuthor: workspaceAuthor(first),
          workspaceGroup: request.mentions.length ? true as const : undefined, remaining: rest.map(m => m.id),
          remainingEfforts: rest.length ? rest.map(captureWorkspaceEffort) : undefined,
        }));
      });
    } catch (error) {
      if (signal.aborted || this.#closed) return;
      if (asRecord(error)?.code !== "workspace_busy") {
        await delivery.queueChat(topicId, async () => {
          if (!signal.aborted) await this.#settle(job, failureMessage(error), BG, undefined, "routing_failed");
        });
      }
    } finally {
      if (this.#active.get(cid) === job) {
        this.#active.delete(cid);
        topics.refreshContent(cache);
        this.kick(topicId, cid);
      }
    }
  }

  async #settle(job: Job, text: string, ctx: Context, intent?: DR.DeliveryIntent, reason = "aborted") {
    const { input: { topicId, conversationId: cid, entryId }, cache } = job;
    await this.#d.harness.commit(async tx => {
      if (intent && await tx.submissionByRequest(cache.conversation.id, intent.id)) DR.legacyDeliveryConflict();
      const st = await tx.doc(S.KuloStateDoc);
      await consumeInput(tx, st, job);
      for (const member of job.input.selected.length ? job.input.selected : [undefined]) {
        await groupOutcome(tx, cid, entryId, member, undefined, reason);
      }
      await tx.appendEntry(cache.conversation.id, { kind: WORKSPACE_INTERRUPTED, data: { text, createdAt: Date.now(), workspaceReceivedId: entryId } });
      await DR.writeDeliveryReceipt(tx, intent, { topicId, conversationId: cid });
    }, ctx);
  }

  async abort(cache: Cache, intent: DR.DeliveryIntent | undefined, ctx: Context) {
    const cid = Number(cache.conversation.id);
    const job = this.#active.get(cid);
    if (!job || cache.live.workspaceTurnId !== workspaceTurnId(cid, job.input.entryId)) return false;
    if (intent && intent.expectedWorkspaceTurnId !== cache.live.workspaceTurnId) {
      throw new ProjectError(409, "workspace_turn_changed", "当前回复已更改，请刷新对话后重试。");
    }
    await this.#settle(job, "已停止分拣，消息已保留。", ctx, intent);
    this.#active.delete(cid);
    job.controller.abort();
    this.#d.topics.refreshContent(cache);
    this.kick(cache.topicId, cid);
    return true;
  }

  async recover(suspended: boolean) {
    const { harness } = this.#d;
    const pending = (await harness.snapshot(S.KuloStateDoc, BG))?.workspaceInbox;
    if (!pending) return;
    if (suspended) {
      await harness.commit(async tx => {
        const st = await tx.doc(S.KuloStateDoc);
        for (const [cid, items] of Object.entries(st.workspaceInbox ?? {})) {
          for (const item of items) for (const member of item.selected.length ? item.selected : [undefined]) {
            await groupOutcome(tx, +cid, item.entryId, member, undefined, "routing_paused");
          }
          if (items.length) await tx.appendEntry(Number(cid) as D.ConversationId, {
            kind: WORKSPACE_INTERRUPTED, data: { text: "恢复后已暂停自动分拣，请确认后重新发送。", createdAt: Date.now() },
          });
        }
        delete st.workspaceInbox;
      }, BG);
      return;
    }
    for (const [cid, items] of Object.entries(pending)) {
      if (!items[0]) continue;
      this.#pending.add(Number(cid));
      this.kick(items[0].topicId, Number(cid));
    }
  }

  cancel(cid: number) {
    this.#pending.delete(cid);
    const job = this.#active.get(cid);
    this.#active.delete(cid);
    job?.controller.abort();
  }

  close() {
    this.#closed = true;
    for (const cid of this.#pending) this.cancel(cid);
  }
}
