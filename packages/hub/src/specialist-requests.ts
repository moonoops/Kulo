import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { AssistantEntry, type ConversationId, type EntryId, type Tx } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import { safeJsonParse } from "./core/tool-helpers.js";
import { compact, isRecord } from "./core/validation.js";
import { planError } from "./ongoing-plan.js";
import { KuloMainCheckinsDoc, type CheckinsState } from "./recurring-calendar.js";
import { parseApprovedRecurringPlan, requireApproval } from "./recurring-plan.js";
import {
  attachScheduleDecisionAuthEpoch, canControlScheduleTarget, canInspectScheduleTarget,
  computeScheduleTargetAuthEpoch, detectAutomaticTurnFromDescendingEntries,
  ROOT_SCHEDULE_PLAN_GATE, type ScheduleCaller,
} from "./schedule-authority.js";
import { KuloSettingsDoc } from "./settings.js";
import { reviewExpansion, ServiceFeedbackDoc } from "./specialist-execution.js";
import { agentSelection } from "./specialist-models.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { memberBindingBlock, memberTicketInScope } from "./workspace-binding.js";
import { assertWorkspaceAgentEnabled, isSystemSpecialist, isWorkspaceAgentEnabled } from "./workspace-system-agents.js";

export interface ServiceSource {
  conversationId: number; sourceEntryId?: number;
  ticket?: { id: string; runEpoch: number };
}
type Origin = {
  cid: number; topicId: string; caller: string; entryId: number;
  worker: boolean; management: boolean; viaRootSchedule: boolean; source: ServiceSource;
};
type Params = { service: string; action: string; id?: string; plan_json?: string; text?: string; viaRootSchedule?: boolean };
const ROOT_SCHEDULE_ACTIONS = new Set(["list", "history", "create", "change", "pause_until"]);
const denied = () => new KuloHttpError(403, "specialist_denied", "请从有权办理这件事的原对话发起申请。");
const malformed = () => new KuloHttpError(400, "invalid_specialist_request", "请核对服务、时间、成员和计划内容。");
const parse = (v: unknown): Params => {
  if (!isRecord(v) || !Object.hasOwn(v, "service") || !Object.hasOwn(v, "action") ||
      Object.entries(v).some(([k, s]) => !["service", "action", "id", "plan_json", "text"].includes(k) ||
        typeof s !== "string" || !s.trim() || s.length > (k === "plan_json" ? 30_000 : k === "text" ? 4000 : 256))) throw malformed();
  const viaRootSchedule = (v as Record<symbol, unknown>)[ROOT_SCHEDULE_PLAN_GATE] === true;
  if (viaRootSchedule && (v.service !== "orchestrator" || !ROOT_SCHEDULE_ACTIONS.has(String(v.action)))) throw denied();
  return { ...(v as Omit<Params, "viaRootSchedule">), ...(viaRootSchedule ? { viaRootSchedule: true } : {}) };
};

async function origin(tx: Tx, source: ServiceSource, viaRootSchedule = false): Promise<Origin> {
  const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc), key = String(source.conversationId);
  let cid = source.conversationId, entryId = source.sourceEntryId, worker: string | undefined;
  if (st.conversationToSubagent?.[key]) throw denied();
  if (source.ticket) {
    if (viaRootSchedule) throw denied();
    const t = st.tickets[source.ticket.id], m = t?.memberExecution;
    if (!t || !m || t.parentTicketId || t.schedule || t.status !== "running" || t.runEpoch !== source.ticket.runEpoch ||
      !t.originConversationId || t.workerConversationId !== cid || t.waiting || t.cleanupPending ||
      memberBindingBlock(t, cfg.externalClients, cfg.model) || !memberTicketInScope(st, t) || !m.sourceEntryId || isSystemSpecialist(m.memberId)) throw denied();
    worker = m.memberId;
    cid = t.originConversationId;
    entryId = m.sourceEntryId;
  } else if (st.conversationToTicket[key]) throw denied();
  const tid = st.conversationToTopic?.[String(cid)], t = tid && st.topics?.[tid];
  if (!tid || !t || t.conversationId !== cid || t.deletedAt || t.archived || t.archivedFromRoot || !entryId) throw denied();
  if (viaRootSchedule && tid !== "root") throw denied();
  const direct = t.collaboration?.kind === "direct" && t.collaboration.members.length === 1 ? t.collaboration.members[0] : undefined;
  const caller = worker ?? (isActiveRootConversation(cid, st) ? "kulo" : direct);
  if (!caller || !st.workspaceAgents?.[caller] || !worker && st.workspaceAgents[caller]!.topicId !== tid) throw denied();
  assertWorkspaceAgentEnabled(st, caller);
  const isExternalRoot = tid === "root" && Boolean(agentSelection(st, cfg, "kulo")?.mainBrain);
  if (isExternalRoot && !viaRootSchedule) throw denied();
  const e = await tx.entry(entryId as EntryId);
  if (!e || !KuloUserEntry.is(e) || Number(e.conversationId) !== cid || e.data.kuloContentVersion !== 1 ||
      typeof e.data.text !== "string" || e.data.text.startsWith('{"type":"kulo.ui.action"')) throw denied();
  if (!worker) {
    const last = await tx.scanEntries({ conversationId: cid as ConversationId, order: "descending" }, 80);
    if (detectAutomaticTurnFromDescendingEntries(last.items)) throw denied();
    const latestUser = last.items.find(x => KuloUserEntry.is(x) && !(typeof x.data.text === "string" && x.data.text.startsWith('{"type":"kulo.ui.action"')));
    if (latestUser?.id !== e.id) throw denied();
    if (viaRootSchedule && last.items.some(x => x.id > e.id && AssistantEntry.is(x))) throw denied();
  }
  return {
    cid, topicId: tid, caller, entryId, worker: !!worker,
    management: !worker && caller === "orchestrator",
    viaRootSchedule, source,
  };
}

const toScheduleCaller = (o: Readonly<Origin>): ScheduleCaller => ({
  conversationId: o.cid,
  topicId: o.topicId,
  callerId: o.caller,
  isWorker: o.worker,
  isManagement: o.management,
  isAutomaticTurn: false,
});

function resolveTaskExplicitOwner(task: Pick<P.OngoingTask, "source" | "sourceId">, checkins?: Readonly<CheckinsState>): string | undefined {
  if (task.source !== "checkin") return undefined;
  const rec = checkins?.checkins?.[task.sourceId];
  const customOwner = (rec as { ownerId?: unknown } | undefined)?.ownerId;
  return typeof customOwner === "string" && customOwner.trim() ? customOwner.trim() : undefined;
}

function canInspectPlan(
  st: Readonly<KuloDurableState> | undefined,
  o: Origin,
  task: P.OngoingTask,
  checkins?: Readonly<CheckinsState>,
): boolean {
  if (!o.management && !o.viaRootSchedule && o.caller !== "kulo") {
    return !o.worker && task.topicId === o.topicId;
  }
  return canInspectScheduleTarget(st, toScheduleCaller(o), {
    topicId: task.topicId,
    explicitOwnerId: resolveTaskExplicitOwner(task, checkins),
  });
}

function canControlPlan(
  st: Readonly<KuloDurableState> | undefined,
  o: Origin,
  task: P.OngoingTask,
  checkins?: Readonly<CheckinsState>,
): boolean {
  const target = {
    topicId: task.topicId,
    explicitOwnerId: resolveTaskExplicitOwner(task, checkins),
  };
  if (!o.management && !o.viaRootSchedule && o.caller !== "kulo") {
    return !o.worker && task.topicId === o.topicId && canControlScheduleTarget(st, toScheduleCaller(o), target);
  }
  return canControlScheduleTarget(st, toScheduleCaller(o), target);
}

export type ServiceHandler = (from: Readonly<Origin>, params: Readonly<Params>) => Promise<unknown>;
type Access = (from: Readonly<Origin>, action: string) => boolean;
export class SpecialistRegistry {
  readonly #handlers = new Map<string, { actions: Map<string, ServiceHandler>; allow: Access }>();
  register(id: string, handlers: Readonly<Record<string, ServiceHandler>>, allow: Access) {
    if (!/^[a-z][a-z_]{0,48}$/.test(id) || id === "directory" || this.#handlers.has(id)) throw malformed();
    this.#handlers.set(id, { actions: new Map(Object.entries(handlers)), allow });
  }
  directory(from: Origin, enabled: (id: string) => boolean) {
    return Object.fromEntries([...this.#handlers].flatMap(([id, { actions, allow }]) => {
      const visible = enabled(id) && [...actions.keys()].filter(action => allow(from, action));
      return visible && visible.length ? [[id, visible]] : [];
    }));
  }
  async invoke(from: Origin, params: Params) {
    const service = this.#handlers.get(params.service);
    const handler = service?.actions.get(params.action);
    if (!handler || !service?.allow(from, params.action)) throw denied();
    return handler(Object.freeze({ ...from }), Object.freeze({ ...params }));
  }
}

const describeSchedule = (s: P.ApprovedRecurringPlan["schedule"]) => {
  if (s.kind === "interval") return `每 ${s.everySeconds / 60} 分钟`;
  if (s.kind === "once") return new Date(s.at).toLocaleString("zh-CN") + " 仅一次";
  if (s.kind === "cron") return s.expr + " " + s.timezone;
  const days = s.kind === "daily" ? "每天" : s.daysOfWeek.map(n => "周" + "日一二三四五六"[n]).join("、");
  return days + " " + [s.hour, s.minute].map(v => String(v).padStart(2, "0")).join(":") + " " + s.timezone;
};
const verbs = { pause: "暂停", resume: "恢复", stop: "停止", cancel: "取消", skip: "跳过本次",
  reschedule: "改期", archive: "归档", restore: "还原" };

export class SpecialistRequests {
  readonly registry = new SpecialistRegistry();
  constructor(private readonly hub: HubRuntime, private readonly redact: (s: string) => string) {
    this.registry.register("orchestrator", {
      list: async o => ({ tasks: await this.#tasks(o) }),
      history: async (o, a) => {
        const { row, canReadHistory } = await this.#row(o, a.id, false);
        if (!canReadHistory || row.source !== "checkin" || !row.topicId) return { task: row };
        try { return { task: row, runs: await hub.ongoingTasks.approvedHistory(row.id, row.topicId) }; }
        catch (e) { if (e instanceof KuloHttpError && e.code === "ongoing_not_found") return { task: row }; throw e; }
      },
      create: (o, a) => this.#create(o, a),
      change: (o, a) => this.#change(o, a),
      pause_until: (o, a) => this.#pauseUntil(o, a),
    }, (o, action) => o.caller !== "evolver" && (action === "pause_until"
      ? (o.management || o.viaRootSchedule || (!o.worker && o.caller === "kulo" && o.topicId === "root"))
      : !o.worker || action === "create"));
    this.registry.register("evolver", {
      submit: async (o, a) => {
        if (!a.text || isSystemSpecialist(o.caller)) throw malformed();
        const text = this.redact(P.redactSensitiveText(a.text));
        const state = await hub.harness.snapshot(KuloStateDoc, BG);
        assertWorkspaceAgentEnabled(state, "evolver");
        const revision = state!.workspaceAgents!.evolver!.bindingRevision;
        return this.#offer(o, () => this.hub._rt.specialists.cards.show(o.cid,
          { kind: "feedback", topicId: o.topicId, sourceEntryId: o.entryId, memberId: o.caller, text, revision: revision ?? 1 },
          "将这条案例交给 Evolver？", text + "\n只提交上述文字，不附带原私聊或启动试验。", ["approve", "reject"], this.#validator(o)));
      },
      cases: async o => {
        if (o.worker || o.viaRootSchedule || !["kulo", "evolver"].includes(o.caller)) throw denied();
        const doc = await hub.harness.snapshot(ServiceFeedbackDoc, BG);
        return { cases: Object.values(doc?.cases ?? {}).sort((a, b) => b.recordedAt - a.recordedAt).slice(0, 10)
          .map(c => ({ id: c.id, text: c.text, recordedAt: c.recordedAt })) };
      },
    }, (o, action) => !o.viaRootSchedule && (action === "cases" ? !o.worker && ["kulo", "evolver"].includes(o.caller) : !isSystemSpecialist(o.caller)));
  }

  async call(source: ServiceSource, raw: unknown) {
    const a = parse(raw);
    const o = await this.hub.harness.commit(async tx => {
      const from = await origin(tx, source, Boolean(a.viaRootSchedule));
      const st = await tx.doc(KuloStateDoc);
      if (a.service === "directory" && a.action === "list") return {
        services: this.registry.directory(from, id => isWorkspaceAgentEnabled(st, id)),
      };
      assertWorkspaceAgentEnabled(st, a.service);
      return from;
    }, BG);
    if ("services" in o) return o;
    return this.registry.invoke(o, a);
  }

  #validator(o: Origin) {
    return async (tx: Tx) => {
      const from = await origin(tx, o.source, o.viaRootSchedule);
      if (from.entryId !== o.entryId || from.caller !== o.caller || from.topicId !== o.topicId) throw denied();
    };
  }

  async #tasksWithState(o: Origin) {
    const [{ tasks }, st, checkins] = await Promise.all([
      this.hub.ongoingTasks.list(),
      this.hub.harness.snapshot(KuloStateDoc, BG),
      this.hub.harness.snapshot(KuloMainCheckinsDoc, BG),
    ]);
    const visible = tasks.filter(t => canInspectPlan(st, o, t, checkins)).map(t => {
      if (t.topicId === o.topicId) return t;
      // Global management / root query may inspect execution metadata, never another private thread's content.
      const { lastResult, ...safe } = t;
      return safe;
    });
    return { tasks: visible, st, checkins };
  }
  async #tasks(o: Origin) {
    return (await this.#tasksWithState(o)).tasks;
  }
  async #row(o: Origin, id: string | undefined, requireControl: boolean) {
    const { tasks, st, checkins } = await this.#tasksWithState(o);
    const row = tasks.find(t => t.id === id);
    if (!row || (requireControl && !canControlPlan(st, o, row, checkins))) throw denied();
    const canReadHistory = o.management || row.topicId === o.topicId || canControlPlan(st, o, row, checkins);
    return { row, canReadHistory, st, checkins };
  }
  #data(a: Params) {
    if (!a.plan_json || this.redact(P.redactSensitiveText(a.plan_json)) !== a.plan_json) throw malformed();
    const obj = safeJsonParse(a.plan_json, () => { throw malformed(); }, 96_000);
    if (!isRecord(obj)) throw malformed();
    return obj;
  }
  async #offer(o: Origin, work: () => Promise<string>) {
    const cardId = await work();
    const card = await this.hub.uiCards.get(cardId);
    if (!card || card.originConversationId !== o.cid) throw denied();
    if (card.status !== "ready") return { status: card.status, cardId, originalEntry: o.entryId, message: card.resultSummary };
    return { status: "awaiting_user_decision", cardId, originalEntry: o.entryId, message: "请在原对话确认。当前尚未执行。" };
  }
  async #change(o: Origin, a: Params) {
    const parsed = P.OngoingTaskActionInputSchema.safeParse(this.#data(a));
    if (!parsed.success) throw malformed();
    const change = parsed.data;
    const { row: t, st } = await this.#row(o, change.id, true);
    if (t.version !== change.version || !t.actions.includes(change.action)) throw planError("计划版本或授权已变化，请重新查询。");
    const asst = await this.hub.harness.snapshot(AssistantDoc, BG);
    const authEpoch = computeScheduleTargetAuthEpoch(st, asst, { topicId: o.topicId, callerId: o.caller }, [t.topicId]);
    const when = change.at ? new Date(change.at).toLocaleString("zh-CN") : change.time ?? "";
    const validate = this.#validator(o);
    return this.#offer(o, () => this.hub._rt.specialists.cards.show(o.cid,
      attachScheduleDecisionAuthEpoch({ kind: "change" as const, change, origin: o.topicId, caller: o.caller }, authEpoch),
      verbs[change.action] + "计划？",
      [t.title, t.trigger, when].filter(Boolean).join("\n"), ["approve", "reject"], validate));
  }
  async #pauseUntil(o: Origin, a: Params) {
    if (!o.management && !o.viaRootSchedule && !(!o.worker && o.caller === "kulo" && o.topicId === "root")) throw denied();
    const parsed = P.OngoingPauseUntilSchema.safeParse(this.#data(a));
    if (!parsed.success || parsed.data.until <= Date.now()) throw malformed();
    const { changes, until } = parsed.data;
    const { tasks: rows, st, checkins } = await this.#tasksWithState(o);
    const selected = changes.map(change => {
      const row = rows.find(t => t.id === change.id);
      if (!row || !canControlPlan(st, o, row, checkins)) throw denied();
      if (row.version !== change.version || row.status !== "active" || !row.actions.includes("pause")) {
        throw planError("部分计划已变化，需重新核对。");
      }
      return row;
    });
    const asst = await this.hub.harness.snapshot(AssistantDoc, BG);
    const authEpoch = computeScheduleTargetAuthEpoch(st, asst, { topicId: o.topicId, callerId: o.caller }, selected.map((r) => r.topicId));
    const summary = [`暂停至 ${new Date(until).toLocaleString("zh-CN")}，仅恢复期间未变更且授权仍有效的计划。`,
      ...selected.map(t => t.title + " · " + t.trigger)].join("\n");
    const validate = this.#validator(o);
    return this.#offer(o, () => this.hub._rt.specialists.cards.show(o.cid,
      attachScheduleDecisionAuthEpoch(
        { kind: "pause" as const, changes: selected.map(({ id, version }) => ({ id, version })), until, origin: o.topicId, caller: o.caller },
        authEpoch,
      ),
      `暂时停用 ${selected.length} 项计划？`, summary, ["approve", "reject"], validate));
  }
  async #create(o: Origin, a: Params) {
    const body = this.#data(a);
    if (["requestId", "version", "sourceEntryId", "topicId", "boundConversationId", "evolverId"].some(k => k in body)) throw denied();
    const requestId = "plan-" + canonicalFingerprint([o.cid, o.entryId, o.caller, body]);
    const plan = parseApprovedRecurringPlan({ ...body, requestId, version: 1, topicId: o.topicId,
      boundConversationId: o.cid, sourceEntryId: o.entryId });
    const hub = this.hub;
    const account = plan.source || plan.target ? await hub.larkConnector.recurringAccount(plan.profile) : undefined;
    if (account) plan.profile = account.profile;
    const { grants, handoffGrant, details, external, authEpoch } = await hub.harness.commit(async tx => {
      const grants = await requireApproval(tx, { ...hub._rt.specialists.recurring, lark: hub.larkConnector }, plan, Date.now());
      const [st, cfg, asst] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(AssistantDoc)]);
      let external = false;
      const details = plan.steps.map((s, i) => {
        const model = agentSelection(st, cfg, s.memberId);
        if (!model) throw denied();
        if (model.mainBrain) external = true;
        const target = model.mainBrain ? model.mainBrain.clientId + "/" + model.mainBrain.modelId : model.defaultProvider + "/" + model.defaultModel;
        return [`${i + 1}. ${st.workspaceAgents?.[s.memberId]?.name}（${target}）`, s.once ? "仅首轮" : "", s.optional ? "可选" : "",
          i ? "仅收前序稿件" : plan.source ? "由 Kulo 按需交接所选群增量" : "", s.instruction].filter(Boolean).join(" · ");
      });
      return {
        grants,
        handoffGrant: plan.source ? await hub._rt.specialists.recurring.handoffGrant?.(tx) : undefined,
        details,
        external,
        authEpoch: computeScheduleTargetAuthEpoch(st, asst, { topicId: o.topicId, callerId: o.caller }, [plan.topicId]),
      };
    }, BG);
    const expansion = !o.management && plan.steps.some(s => s.memberId !== o.caller);
    const cards = hub._rt.specialists.cards;
    const existing = await cards.planCard(requestId, o.cid);
    if (existing) return this.#offer(o, async () => existing);
    const validate = this.#validator(o);
    const review = expansion && o.worker && o.topicId === "root"
      ? await reviewExpansion(hub, plan, o.caller, validate) : undefined;
    const summary = [describeSchedule(plan.schedule), review ?? (expansion && "新增参与者需你授权，未向其他私聊转发原话。"),
      plan.profile && "飞书账号 " + plan.profile, plan.source && "仅读取飞书群 " + plan.source.chatId, ...details,
      plan.target && "由 Kulo 追加至飞书文档 " + plan.target.documentId + " 并回读核实",
      plan.notify === "failure" ? "仅失败提醒" : "每次提醒", plan.expiresAt && "截止 " + new Date(plan.expiresAt).toLocaleString("zh-CN"),
      external && "外部客户端可能自带工具和账号。Kulo 只能限制通过自身执行的操作。"].filter(Boolean).join("\n");
    return this.#offer(o, () => hub._rt.specialists.cards.show(o.cid,
      attachScheduleDecisionAuthEpoch(compact({ kind: "create" as const, plan, grants, handoffGrant, account: account?.fingerprint }), authEpoch),
      "确认计划 · " + plan.title, summary,
      ["approve", "reject"], validate));
  }
}
