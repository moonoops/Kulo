import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import * as D from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { assertChatDraft } from "./chat-attachment-deliveries.js";
import { abortConversationSafely } from "./conversation-abort.js";
import { reserveExternal, retryInputs, submissionRequest } from "./conversation-links.js";
import { chatProjectScope } from "./chat-project-scope.js";
import { KuloUserEntry, WorkspaceReceived } from "./chat-submissions.js";
import { asRecord, compact } from "./core/validation.js";
import * as DR from "./delivery-receipts.js";
import type { ChatDraft, HubChatPipelineDeps as Deps } from "./hub-chat-pipeline.js";
import type { WatchedTopicCache as Cache } from "./hub-topic-manager.js";
import { KuloProjectsDoc, ProjectError } from "./projects.js";
import { KuloStateDoc, type KuloDurableState as State } from "./state.js";
import { cloneDurable as clone } from "./ticket-card-view.js";
import { assistantConflict } from "./topic-assistant.js";
import { recordWorkspaceAssignment } from "./workspace-assignment.js";
import { workspaceAnchor, workspaceAuthor, workspaceTurnId, WORKSPACE_INTERRUPTED } from "./workspace-context.js";
import type { WorkspaceInbox } from "./workspace-inbox.js";
import { groupContext, publishRun } from "./workspace-publication.js";
import { workspaceAtEffort, type Route } from "./workspace-routing.js";
import { activeMember, registerWorkspaceRun, type WorkspaceWake } from "./workspace-run-state.js";
import { workspaceDirectories } from "./workspace-rules.js";
import { workspaceTopic } from "./workspace-topic.js";
import { cancelWorkspaceWaitInTx, cancelWorkspaceWatches, workspaceWatches, workspaceWatchId } from "./workspace-watch.js";

type Live = P.LiveStreamState;
type Observer = { group: number; tid: string; conv: D.Conversation; watch: D.ConversationWatch; live?: Live; turn?: string };
type Hooks = {
  route(st: Readonly<State>, topic: P.TopicSummary): Route | undefined;
  validate(a: P.TopicAssistant, memberId: string): Promise<boolean>;
};
const stale = () => new ProjectError(409, "workspace_turn_changed", "当前回复已更改，请刷新对话后重试。");
const sameWake = (w: WorkspaceWake, b: WorkspaceWake) => w.groupCid === b.groupCid && w.sourceEntryId === b.sourceEntryId
  && w.memberId === b.memberId && w.cursor === b.cursor;

/** One public conversation. Only overlapping members need another execution
 * conversation. The public receipt, not the last speaker, owns every result. */
export class WorkspaceSessions {
  readonly #observers = new Map<number, Observer>();
  readonly #waiting = new Map<number, P.WorkspaceLiveTurn[]>();
  readonly #primary = new Map<number, { tid: string; source: number }>();
  readonly #settling = new Set<number>();
  #closed = false;
  constructor(readonly deps: Deps, readonly inbox: WorkspaceInbox, readonly hooks: Hooks) {}
  #brain = () => this.deps.mainBrainRunner ?? this.deps.getMainBrainRunner?.();
  #red = (s: string) => this.deps.connectionManager.redact(s);
  #warn = (e: unknown) => {
    if (!this.#closed) console.warn("[KuloChat] Group execution", this.#red(e instanceof Error ? e.message : String(e)));
  };

  async primary(tid: string, cid: number, sub: D.Submission, ctx: Context) {
    const sr = await sub.status(ctx);
    if (!sr.entry) return;
    const source = await this.deps.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const run = st.workspaceRuns?.[String(cid)];
      if (!run || run.submissionId !== sub.id) return;
      if (!run.sourceEntryId) run.sourceEntryId = Number(sr.entry);
      return run.sourceEntryId;
    }, ctx);
    if (source) {
      this.#primary.set(cid, { tid, source });
      if (sr.type !== "write") void sub.wait(BG).then(() => this.idle(tid, cid), this.#warn);
    }
  }

  retryPrimary(tid: string, cid: number, source: number) {
    this.#primary.set(cid, { tid, source });
    this.idle(tid, cid);
  }

  async #observe(tid: string, group: number, conv: D.Conversation) {
    const cid = Number(conv.id);
    if (this.#observers.has(cid)) return;
    const watch = await conv.watch(BG, { min: 40, max: 96 });
    if (this.#closed) { await watch.stop(); return; }
    this.#observers.set(cid, { group, tid, conv, watch });
    watch.start(async event => {
      if (event.kind === "value") this.refresh(cid, event.value);
    });
  }
  refresh(cid: number, view?: D.ConversationView) {
    const obs = this.#observers.get(cid);
    if (!obs || this.#closed) return;
    const was = obs.live?.busy;
    const live = this.deps.memberLive?.(view ?? obs.watch.value, cid, obs.conv);
    obs.live = live;
    if (live?.busy && live.workspaceTurnId) obs.turn = live.workspaceTurnId;
    this.deps.topics.refreshTopic(obs.tid);
    if (was && !live?.busy) this.idle(obs.tid, cid);
  }
  overlay(cid: number, base: Live): Live {
    const primary = this.#primary.get(cid);
    // The group can stay busy after its original speaker has published.
    if (primary && !base.busy) this.idle(primary.tid, cid);
    const turns: P.WorkspaceLiveTurn[] = [];
    if (base.author && base.workspaceTurnId && (base.busy || base.runFailure)) {
      turns.push({ ...base, author: base.author, workspaceTurnId: base.workspaceTurnId, sourceMessageId: primary?.source });
    }
    for (const lane of this.#observers.values()) {
      const l = lane.live;
      if (lane.group !== cid || !l?.author || !l.workspaceTurnId || (!l.busy && !l.runFailure)) continue;
      const input = lane.watch.value.entries.findLast(e => KuloUserEntry.is(e));
      turns.push({ ...l, author: l.author, workspaceTurnId: l.workspaceTurnId, sourceMessageId: Number(asRecord(input?.data)?.workspaceSourceEntryId) || undefined });
    }
    const waits = this.#waiting.get(cid);
    if (waits?.length) turns.push(...waits);
    if (!turns.length || (!primary && turns.length === 1 && turns[0]?.workspaceTurnId === base.workspaceTurnId)) return base;
    const representative = base.busy ? base : turns.find(l => l.busy) ?? turns.find(l => l.runFailure) ?? base;
    return { ...representative, workspaceTurns: turns };
  }
  #setWaiting(st: Readonly<State>, group: number) {
    const turns = workspaceWatches(st, group).flatMap(w => {
      const actor = st.workspaceReplies?.[String(w.laneCid)]?.author;
      const record = st.workspaceAgents?.[w.memberId];
      const author = actor?.id === w.memberId ? actor : record && workspaceAuthor(record);
      if (!author) return [];
      const id = w.ref.slice(w.ref.indexOf(":") + 1);
      return [{ author, workspaceTurnId: workspaceTurnId(group, w.sourceEntryId, undefined, workspaceWatchId(w)),
        waitingFor: "等待 " + (st.workspaceAgents?.[id]?.name ?? id), sourceMessageId: w.sourceEntryId,
        busy: false, queuedCount: 0, activeTools: [] }];
    });
    if (turns.length) this.#waiting.set(group, turns);
    else this.#waiting.delete(group);
  }

  async submit(c: Cache, d: ChatDraft, entry: { kind: string; data: D.JsonObject }, prompt: string, ctx: Context, wake?: WorkspaceWake) {
    const { harness: h, topics, uploads } = this.deps;
    const { topicId: tid, conversationId: group, workspaceAuthor: author, assistant, workspaceReceivedId: source } = d;
    if (!author || !assistant || !source) throw assistantConflict();
    const mb = await this.hooks.validate(assistant, author.id);
    const state = await h.snapshot(KuloStateDoc, ctx), t = state?.topics?.[tid];
    if (!t || t.conversationId !== group || !topics.createMemberConversation) throw assistantConflict();
    const revision = t.assistantRevision ?? 0;
    const existing = Object.entries(state?.workspaceLanes ?? {}).find(([,l]) => l.groupCid === group && l.memberId === author.id
      && l.revision === revision && DR.sameDeliveryValue(l.assistant, assistant));
    const conv = existing ? await h.conversation(Number(existing[0]) as D.ConversationId, ctx) : await topics.createMemberConversation(t, assistant, ctx);
    if (!conv) throw assistantConflict();
    const cid = Number(conv.id), k = String(cid);
    const admission = await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      await assertChatDraft(tx, d);
      const topic = st.topics![tid]!;
      if (topic.collaboration?.directories?.length) workspaceDirectories(topic.collaboration.directories, await tx.doc(KuloProjectsDoc));
      const candidate = this.hooks.route(st, topic)?.members.find(m => m.id === author.id);
      if (!candidate || activeMember(st, group, author.id) || this.#brain()?.isBusy(cid) || (await tx.doc(D.LiveDoc, conv.id)).run) throw assistantConflict();
      const pinned = workspaceAtEffort(candidate, { ...author, thinkingLevel: assistant.thinkingLevel });
      if (!DR.sameDeliveryValue(workspaceAuthor(pinned), author) || !DR.sameDeliveryValue(pinned.assistant, assistant)) throw assistantConflict();
      if (wake) {
        if (!st.workspaceWakes?.some(w => sameWake(wake, w)) || wake.revision !== revision) throw assistantConflict();
        st.workspaceWakes = st.workspaceWakes.filter(w => !sameWake(wake, w));
      } else await this.inbox.consume(tx, st, d, false);
      const facts = await groupContext(tx, st, group, author.id, d.projectScope ?? null, this.#red, source, wake, d.passages);
      const text = [facts, prompt].filter(Boolean).join("\n\n");
      const { content } = uploads.buildMultimodalContent(text, d.attachmentIds);
      const data = { ...entry.data, workspaceSourceEntryId: source, workspaceAuthor: author } as unknown as D.JsonObject;
      delete data.workspaceParallel;
      delete data.workspaceReceivedId;
      st.workspaceLanes ??= {};
      st.workspaceLanes[k] = { topicId: tid, groupCid: group, memberId: author.id, revision, assistant };
      st.conversationToTopic ??= {};
      st.conversationToTopic[k] = tid;
      const requestId = wake ? `kulo:workspace-resume:${source}:${wake.cursor}` : d.requestId;
      const ref = submissionRequest(data, requestId);
      if (requestId && requestId !== data.requestId) data.admissionRef = requestId;
      const id = await conv.admit(tx, mb
        ? { type: "write", ...ref, entry: { kind: KuloUserEntry.kind, data, model: [{ role: "user", content, timestamp: d.receivedAt }] } }
        : { type: "input", ...ref, content, entry: { kind: KuloUserEntry.kind, data }, whenBusy: "reject" });
      st.workspaceReplies ??= {};
      st.workspaceReplies[k] = { author, revision, sourceSubmissionId: +id, cursor: 0, remaining: [] };
      registerWorkspaceRun(st, cid, source, +id);
      if (d.assignment) recordWorkspaceAssignment(st, group, +id, d.assignment);
      return { id, requestId, text, handoffs: mb ? await reserveExternal(tx, cid, [+id]) : undefined };
    }, ctx);
    await this.#observe(tid, group, conv);
    const sub = await h.submission(admission.id, ctx);
    if (!sub) throw new Error("Missing member submission");
    if (mb) {
      const record = await sub.status(ctx);
      this.#brain()!.enqueueTurn({ topicId: tid, conversationId: cid, expectedAssistantRevision: revision, expectedProjectScope: d.projectScope ?? null,
        handoffs: admission.handoffs, inputEntryId: Number(record.entry), requestId: admission.requestId, promptText: admission.text, receivedAt: d.receivedAt,
        attachmentIds: d.attachmentIds.length ? d.attachmentIds : undefined, whenBusy: "followUp", source: d.source, sourceDeviceId: d.source?.deviceId });
    } else void sub.wait(BG).then(() => this.idle(tid, cid), this.#warn);
    this.deps.runtimeGates.resumeIfNotRecovering();
    this.refresh(cid);
    topics.refreshContent(c);
    return sub;
  }

  idle(tid: string, cid: number) {
    if (this.#closed || this.#settling.has(cid)) return;
    this.#settling.add(cid);
    void this.deps.delivery.queueChat(tid, async () => {
      this.#settling.delete(cid);
      if (this.#closed || this.#brain()?.isBusy(cid)) return;
      const h = this.deps.harness;
      const group = await h.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const run = st.workspaceRuns?.[String(cid)];
        if (!run || run.failed || !run.sourceEntryId) return;
        const live = await tx.doc(D.LiveDoc, cid as D.ConversationId);
        if (live.run || (await tx.doc(D.InboxDoc, cid as D.ConversationId)).items.length) return;
        const topic = workspaceTopic(st, cid), r = clone(run);
        const author = st.workspaceReplies?.[String(cid)]?.author;
        if (topic?.id === tid && !topic.archived && !topic.deletedAt && author?.id === r.memberId) {
          const failed = !!(live.runFailure || this.#brain()?.getLiveOverlay?.(cid)?.runFailure);
          if (failed || r.stopped) cancelWorkspaceWatches(st, r.groupCid, r.memberId, r.sourceEntryId);
          await publishRun(tx, st, cid, r, author, this.#observers.get(cid)?.turn, failed, this.#red);
          if (failed && !r.stopped) { run.failed = true; return r.groupCid; }
        }
        delete st.workspaceRuns![String(cid)];
        return r.groupCid;
      }, BG);
      const root = group ?? this.#observers.get(cid)?.group ?? cid;
      if (group === cid) this.#primary.delete(cid);
      if (!group && !this.#observers.has(cid) && this.#primary.has(cid)) return;
      await this.#drain(tid, root);
    }).catch(this.#warn);
  }
  async #drain(tid: string, group: number) {
    const { harness: h, topics } = this.deps;
    const st = await h.snapshot(KuloStateDoc, BG);
    const topic = st?.topics?.[tid];
    if (!st || !topic || topic.conversationId !== group || this.#closed) return;
    this.#setWaiting(st, group);
    this.inbox.kick(tid, group);
    topics.refreshTopic(tid);
    // Other requests for the same member stay queued until this one yields.
    const started = new Set<string>();
    for (const w of st.workspaceWakes ?? []) {
      if (w.groupCid !== group || started.has(w.memberId) || activeMember(st, group, w.memberId) ||
        st.workspaceInbox?.[String(group)]?.some(i => i.selected.includes(w.memberId))) continue;
      try {
        const draft = await h.commit(async tx => {
          const state = await tx.doc(KuloStateDoc), t = state.topics?.[tid];
          const e = await tx.entry(w.sourceEntryId as D.EntryId);
          if (!t || t.archived || t.deletedAt || t.conversationId !== group || (t.assistantRevision ?? 0) !== w.revision
            || !e || e.conversationId !== group || !(KuloUserEntry.is(e) || WorkspaceReceived.is(e))) throw assistantConflict();
          const current = this.hooks.route(state, t)?.members.find(m => m.id === w.memberId);
          const data = e.data;
          if (!current || (data.assistantRevision ?? 0) !== w.revision) throw assistantConflict();
          const scope = await chatProjectScope(tx, t, undefined, typeof data.projectScope === "string" ? data.projectScope : null);
          const lane = state.workspaceLanes?.[String(w.laneCid)];
          if (lane && (lane.memberId !== w.memberId || lane.groupCid !== group || !DR.sameDeliveryValue(lane.assistant, current.assistant))) throw assistantConflict();
          return clone({ data, scope, author: workspaceAuthor(current), assistant: current.assistant });
        }, BG);
        const cache = await topics.resolveWatchedTopic(tid, BG);
        const { data, author, assistant, scope } = draft;
        await this.submit(cache, { topicId: tid, conversationId: group, workspaceReceivedId: w.sourceEntryId,
          workspaceAuthor: author, assistant, assistantRevision: w.revision, receivedAt: Date.now(), content: data.text,
          principalId: this.deps.envManager.localEnvId, projectScope: scope, targetDeviceId: String(data.targetDeviceId ?? ""),
          attachmentIds: [], whenBusy: "followUp" }, { kind: KuloUserEntry.kind, data },
          "[KULO_RESUME] Revisit this original request using the public update and any later corrections. Do not repeat a completed action.\n" + data.text, BG, w);
        started.add(w.memberId);
      } catch (err) {
        this.#warn(err);
        if (this.#closed) return;
        await h.commit(async tx => {
          const st = await tx.doc(KuloStateDoc);
          if (!st.workspaceWakes?.some(x => sameWake(x, w))) return;
          st.workspaceWakes = st.workspaceWakes.filter(x => !sameWake(x, w));
          await tx.appendEntry(group as D.ConversationId, { kind: WORKSPACE_INTERRUPTED,
            data: { text: "无法继续原来的请求，请核对成员与授权后重试。", createdAt: Date.now() } });
        }, BG);
      }
    }
  }

  async control(cache: Cache, intent: DR.DeliveryIntent | undefined, ctx: Context, retry = false) {
    const expected = intent?.expectedWorkspaceTurnId, group = Number(cache.conversation.id);
    if (!expected || !intent) return false;
    const h = this.deps.harness, tid = cache.topicId;
    const receipt = { topicId: tid, conversationId: group };
    if (!retry && this.#waiting.get(group)?.some(t => t.workspaceTurnId === expected)) {
      await h.commit(async tx => {
        const st = await tx.doc(KuloStateDoc);
        const watch = workspaceWatches(st, group).find(w =>
          workspaceTurnId(group, w.sourceEntryId, undefined, workspaceWatchId(w)) === expected);
        if (!watch || !await cancelWorkspaceWaitInTx(tx, st, group, watch.memberId, watch.sourceEntryId, workspaceWatchId(watch))) throw stale();
        await DR.writeDeliveryReceipt(tx, intent, receipt);
      }, ctx);
      await this.#drain(tid, group);
      return true;
    }
    const obs = [...this.#observers.values()].find(o => o.group === group && o.live?.workspaceTurnId === expected);
    if (!obs) return false;
    const cid = obs.conv.id, k = String(cid), brain = this.#brain();
    const decision = await h.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const t = workspaceTopic(st, +cid), run = st.workspaceRuns?.[k], lane = st.workspaceLanes?.[k];
      const live = await tx.doc(D.LiveDoc, cid);
      const marker = await workspaceAnchor(tx, cid);
      if (!t || t.id !== tid || !lane || !run || run.stopped || run.groupCid !== group || !marker ||
        workspaceTurnId(+cid, +marker.id, live, brain?.getLiveOverlay?.(+cid)?.responseId) !== expected) throw stale();
      const native = !!lane.assistant.mainBrain;
      if (retry) {
        if (!run.failed || live.run || brain?.isBusy(+cid)) throw stale();
        const m = this.hooks.route(st, t)?.members.find(m => m.id === run.memberId);
        const source = await tx.entry(run.sourceEntryId as D.EntryId);
        if (!m || !source || source.conversationId !== group || !DR.sameDeliveryValue(m.assistant, lane.assistant)) throw assistantConflict();
        const original = asRecord(source.data);
        await chatProjectScope(tx, t, undefined, typeof original?.projectScope === "string" ? original.projectScope : null);
        if (t.collaboration?.directories?.length) workspaceDirectories(t.collaboration.directories, await tx.doc(KuloProjectsDoc));
        await this.hooks.validate(lane.assistant, m.id);
        if (!native) {
          delete run.failed;
          run.submissionId = +await retryInputs(tx, obs.conv, intent.id);
          await DR.writeDeliveryReceipt(tx, intent, receipt, "complete", { retried: true });
        }
      } else {
        if (!live.run && !brain?.isBusy(+cid)) throw stale();
        run.stopped = true;
        cancelWorkspaceWatches(st, group, run.memberId, run.sourceEntryId);
        await DR.writeDeliveryReceipt(tx, intent, receipt);
      }
      return { native, task: live.run?.taskId, submissionId: run.submissionId };
    }, ctx);
    if (retry) {
      if (decision.native) {
        const retried = await brain!.retryConversation(tid, +cid, ctx, async tx => {
          const st = await tx.doc(KuloStateDoc), run = st.workspaceRuns?.[k];
          if (!run?.failed || run.stopped || run.submissionId !== decision.submissionId) throw stale();
          delete run.failed;
          await DR.writeDeliveryReceipt(tx, intent, receipt, "complete", { retried: true });
        });
        if (!retried) {
          await h.commit(tx => DR.writeDeliveryReceipt(tx, intent, receipt, "complete", { retried: false }), ctx);
          throw stale();
        }
      } else this.deps.runtimeGates.resumeIfNotRecovering();
    } else {
      if (decision.task) {
        await h.abortTask(decision.task, ctx);
        await h.waitForTask(decision.task, ctx);
      }
      if (decision.native) await brain!.abortConversation(+cid);
      this.idle(tid, +cid);
    }
    this.refresh(+cid);
    return true;
  }

  async context(d: ChatDraft, ctx: Context) {
    const member = d.workspaceAuthor;
    if (!member || d.parallel || d.voiceDelegation) return "";
    return this.deps.harness.commit(async tx => {
      const st = await tx.doc(KuloStateDoc);
      const t = st.topics?.[d.topicId];
      if (!t?.collaboration || t.collaboration.kind === "direct" || t.conversationId !== d.conversationId) return "";
      // An automatic selection has a public snapshot at receipt time. Other
      // primary turns only need this for parallel contributions or open work.
      if (!d.passages && !Object.values(st.workspaceLanes ?? {}).some(l => l.groupCid === d.conversationId)
        && !Object.values(st.tickets).some(t => t.originConversationId === d.conversationId)
        && !st.workspaceWatches?.[String(d.conversationId)]?.watching.length) return "";
      return groupContext(tx, st, d.conversationId, member.id, d.projectScope ?? null, this.#red, d.workspaceReceivedId, undefined, d.passages);
    }, ctx);
  }

  async recover(suspended: boolean) {
    const h = this.deps.harness;
    const st = await h.snapshot(KuloStateDoc, BG);
    if (!st || suspended) return;
    for (const [k,l] of Object.entries(st.workspaceLanes ?? {})) {
      if (!workspaceTopic(st, +k) || (!st.workspaceRuns?.[k] && !Object.values(st.tickets).some(t => t.originConversationId === +k))) continue;
      const conv = await h.conversation(+k as D.ConversationId, BG);
      if (conv) { await this.#observe(l.topicId, l.groupCid, conv); this.refresh(+k); }
    }
    for (const [k,r] of Object.entries(st.workspaceRuns ?? {})) {
      const tid = st.conversationToTopic?.[k];
      if (tid && !r.failed) {
        if (r.groupCid === +k) {
          const sub = await h.submission(r.submissionId as D.SubmissionId, BG);
          if (sub) await this.primary(tid, +k, sub, BG);
        }
        this.idle(tid, +k);
      }
    }
    const groups = new Set([...Object.keys(st.workspaceWatches ?? {}).map(Number), ...(st.workspaceWakes ?? []).map(x => x.groupCid)]);
    for (const group of groups) {
      const tid = st.conversationToTopic?.[String(group)];
      if (tid) await this.deps.delivery.queueChat(tid, () => this.#drain(tid, group));
    }
  }
  async reconcile(ctx: Context) {
    if (!this.#observers.size && !this.#waiting.size) return;
    const st = await this.deps.harness.snapshot(KuloStateDoc, ctx);
    if (!st) return;
    for (const group of this.#waiting.keys()) {
      this.#setWaiting(st, group);
      const tid = st.conversationToTopic?.[String(group)];
      if (tid) this.deps.topics.refreshTopic(tid);
    }
    for (const [cid, obs] of this.#observers) {
      if (workspaceTopic(st, cid)) continue;
      this.#observers.delete(cid);
      await obs.watch.stop();
      if (this.#brain()?.isBusy(cid)) await this.#brain()?.abortConversation(cid);
      await abortConversationSafely(this.deps.harness, obs.conv, ctx);
      this.deps.topics.refreshTopic(obs.tid);
    }
  }

  async close() {
    this.#closed = true;
    await Promise.all([...this.#observers.values()].map(o => o.watch.stop()));
    this.#observers.clear();
  }
}
