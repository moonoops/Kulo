import type { EntryRecord } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { asRecord, compact } from "./core/validation.js";
import type { KuloDurableState } from "./state.js";
import { changedSelection, greetingOnly, memberName, readWorkspaceRequest, type WorkspaceDirective, type WorkspaceMention, type WorkspaceRequest } from "./workspace-assignment-intent.js";
import { workspaceTopic } from "./workspace-context.js";
import { assertWorkspaceAgentEnabled, isSystemSpecialist, isWorkspaceAgentEnabled } from "./workspace-system-agents.js";
import { isVerificationAcceptedForCurrentTicket } from "./work-verification.js";

type State = Readonly<KuloDurableState>;
type Origin = { cid: number; submissionId: number };
type Scope = { topicId?: string };
type Change = Scope & { category: string; action: "assign" | "exclude" | "clear" | "remove"; memberId?: string; remove?: "assign" | "exclude" };
type Rule = Scope & {
  category: string; action: "assign" | "exclude"; memberId: string; version: number;
  source: Origin; revoked?: Origin & { version: number };
};
export type WorkspaceAssignmentState = { revision: number; rules: Rule[]; suspendedThrough?: number };
type Snapshot = {
  version: 1; revision: number; categories: string[]; recipients: string[]; mentions: WorkspaceMention[];
  required: string[]; excluded: string[]; selfOnly: boolean; blocked?: string; sequential?: boolean;
};
export type AssignmentDraft = {
  snapshot: Snapshot; changes: Change[]; intent?: P.AgentDispatchIntent; note?: string;
  names: { id: string; name: string }[];
  /** Queued attachments can outlive a disable/re-enable or rebind cycle. */
  specialistBindings?: { id: string; revision: number }[];
};

const flow = "操作流程对比";
const coding = "编程实现";
const general = "全部工作";
const design = "界面布局设计";
const known = new Set([flow, coding, design, general]);
const unique = <T>(v: T[]) => [...new Set(v)];
const programming = /编程|编码|程序开发|代码(?:实现|开发|编写|修改)|写代码|开发功能|\b(?:programming|coding|software development)\b/iu;
const explicitWork = /(?:实现(?:\s*一下|下|了|吧|刚才|刚刚|这个|功能|方案|代码|页面|版本|需求|\s*$)|(?:方案|功能|页面|需求).{0,8}实现|(?:修改|写|编写|开发|重构|改|修复|调试|新增).{0,12}(?:代码|程序|模块|功能|接口|源码|组件|脚本|bug|\.tsx?\b|\.py\b)|\b(?:implement|code|build|refactor|debug|fix)\s+(?:the|it|this|that|a|an|my|our)\b)/iu;
const discussion = /(?:讲解|解释|讨论|聊聊|介绍|分析原理|先别|不(?:用|要)|禁止|只(?:读|看|问)|别|无需|暂不|怎么|如何|为什么|\b(?:without|don't|do not|explain|discuss|how to)\b).{0,20}(?:代码|源码|编程|功能|实现|修改|code|implement|programming)/iu;
const comparative = /(?:比较|对比|对照|变化|哪个|哪个更|哪边|哪版|哪一|差异|少了|省了|省事|省几|节省|compare|versus|easier|difference)/iu;
const variants = /(?:新旧|旧版|新版|老版|改前|改后|前后|两个版本|两版|两种|两套|v\d.*v\d|old.*new|before.*after|both versions)/iu;
const operation = /(?:操作|点击|步骤|流程|路径|要走|几步|多少步|几次|省事|省力|怎么|如何|设置|交互|关掉|打开|关闭|导出|体验|steps?|taps?|clicks?|workflows?|interactions?)/iu;
const reference = /(?:这类|这[一种些个]+|刚才|刚刚|上次|类似|同类|同样|这样的|此类|这种|\b(?:that kind|this kind|such|similar|these|last)\b)/iu;
const correction = /(?:以后|从现在起|今后|往后|未来|默认|长期|每次|一律)\s*(.{2,48}?)\s*(?:的工作|的任务|的事情|的需求)?(?:一律|都|只|全部)?(?:不要再?|别|不再|禁止|不用)?(?:安排|让|转交给?|转给|交给|交由|指定|给|委托给?|指派给?|由)/u;

function categories(text: string, changing = false) {
  const found = new Set<string>();
  const clauses = text.split(/[,。!?！？;；\n]/).map(s => s.trim()).filter(Boolean);
  if (clauses.some(s => comparative.test(s) && operation.test(s) && (variants.test(s) || /流程|操作|步骤|路径|点击|workflow|steps?/iu.test(s)))) found.add(flow);
  if (clauses.some(s => !discussion.test(s) && (explicitWork.test(s) || (programming.test(s) &&
    (changing || /(?:帮我|请|开始|现在|动手|动工|写|实现|开发|修复|do|start|please)/iu.test(s)))))) found.add(coding);
  if (clauses.some(s => /(?:布局|界面|页面|界面稿|排版|layout|\bUI\b)/iu.test(s) &&
    /(?:设计|定布局|绘制|画|定稿|出稿|排版|design)/iu.test(s) && !discussion.test(s))) found.add(design);
  if (changing && !found.size) {
    const label = correction.exec(text)?.[1]?.trim();
    if (label && /^(?:所有(?:的)?|全部|一切)(?:工作|任务|事情|需求)?$/u.test(label)) found.add(general);
    else if (label && !reference.test(label) && /^[\p{L}\p{N} \-]{2,40}$/u.test(label)) found.add(label);
  }
  return [...found];
}

// Use a referenced entry in this conversation, never the client's supplied
// excerpt. A single turn with multiple different kinds of work is ambiguous.
export function priorAssignmentCategories(entries: readonly EntryRecord[], reply?: P.ChatReplyReference) {
  let index = reply ? entries.findIndex(e => Number(e.id) === reply.messageId) : entries.length - 1;
  for (; index >= 0; index--) {
    const e = entries[index]!;
    if (e.kind !== "kulo.user") continue;
    const snap = readSnapshot(e.data);
    if (snap?.categories.length) return snap.categories;
    if (reply || (snap && !snap.blocked)) return [];
  }
  return [];
}

function scopeFor(st: State, cid: number) {
  const topic = workspaceTopic(st, cid);
  const scope = topic?.collaboration;
  return !topic || topic.id === "root" || scope?.kind === "direct" ? undefined : topic.id;
}

function rulesAt(st: State, cid: number, revision = st.workspaceAssignments?.revision ?? 0) {
  const tid = scopeFor(st, cid);
  const parent = tid && st.topics?.[tid]?.collaboration?.parentId;
  const suspended = st.workspaceAssignments?.suspendedThrough ?? 0;
  return (st.workspaceAssignments?.rules ?? []).filter(rule => rule.version > suspended && rule.version <= revision && (!rule.revoked || rule.revoked.version > revision)
    && (!rule.topicId || rule.topicId === tid || rule.topicId === parent));
}

function visibleRule(scope: P.TopicSummary["collaboration"], r: Rule) {
  return !scope || scope.kind === "direct" || (scope.members.includes(r.memberId) && (!!r.topicId || known.has(r.category)));
}

export function workspaceAssignmentRules(st: State, cid: number) {
  const scope = workspaceTopic(st, cid)?.collaboration;
  return rulesAt(st, cid)
    .filter(r => visibleRule(scope, r) && isWorkspaceAgentEnabled(st, r.memberId))
    .map(({ category, action, memberId, version, topicId }) => ({
      category, action, memberId, version, scope: topicId ? "topic" as const : "personal" as const,
    }));
}

function readSnapshot(data: unknown) {
  const s = asRecord(asRecord(data)?.workspaceAssignment);
  if (s?.version !== 1 || !Number.isSafeInteger(s.revision) || !Array.isArray(s.categories) ||
    !Array.isArray(s.recipients) || !Array.isArray(s.required) || !Array.isArray(s.excluded)) return;
  return s as unknown as Snapshot;
}

type Source = {
  entryId?: number; text?: string; intent?: P.AgentDispatchIntent; data?: unknown; assignmentVersions?: readonly number[];
  guidingActiveMember?: boolean;
};
type Policy = { requiredMemberIds: string[]; excludedMemberIds: string[]; selfOnly: boolean; blocked?: string; ruleVersions: number[] };

function applies(category: string, kinds: Set<string>, text: string) {
  if (kinds.has(category)) return true;
  if (category === general) return !discussion.test(text);
  return !known.has(category) && memberName(text).includes(memberName(category))
    && /请|帮我|做|找|查|生成|输出|给我|写|改|安排|处理|整理|制作|翻译|\b(?:please|make|write|create|prepare|generate)\b/iu.test(text);
}

// Both the preflight and the committing transaction use this function. Kulo
// may identify a semantic match. That only adds applicable constraints, never
// cancels constraints already established by the verified user message.
export function workspaceDispatchPolicy(st: State, cid: number, source: Source): Policy {
  const topic = workspaceTopic(st, cid), scope = topic?.collaboration;
  if (st.workspaceLanes?.[cid] && !topic) return policyFor(st, cid, source);
  const actor = !scope || topic?.id === "root" ? "kulo" : scope.kind === "direct" ? scope.members[0] : st.workspaceReplies?.[String(cid)]?.author.id;
  return policyFor(st, cid, source, actor);
}

function policyFor(st: State, cid: number, source: Source, actor?: string): Policy {
  const scope = workspaceTopic(st, cid)?.collaboration;
  const snap = readSnapshot(source.data);
  const policy: Policy = { requiredMemberIds: [], excludedMemberIds: [], selfOnly: actor !== "kulo", ruleVersions: [] };
  const blocked = (reason: string): Policy => ({ requiredMemberIds: [], excludedMemberIds: [], selfOnly: true, ruleVersions: [], blocked: reason });
  if (snap?.blocked) return blocked(snap.blocked);
  if (!actor || (snap && !snap.recipients.includes(actor))) return blocked("原消息所属成员已改变，请重新确认。");
  const text = source.text ?? "";
  if (greetingOnly(text)) return blocked("这是问候，直接回复，不派工。");
  const parsed = snap ? undefined : readWorkspaceRequest(text, Object.values(st.workspaceAgents ?? {}), false);
  // A question sent to a specific running ticket can refine its deliverable.
  // It cannot create work, restart a settled task or change the recipient.
  if (asRecord(source.data)?.workspaceAnswer || (parsed && (parsed.revoking || parsed.memory || parsed.missing ||
    (parsed.changing && parsed.directives.length) || (parsed.asks && !source.guidingActiveMember) || parsed.opinions || parsed.voidCommand))) {
    return blocked("查询、引用和纠正分工不能创建新工作。");
  }
  if (actor !== "kulo" || (snap && snap.recipients.length > 1)) return { ...policy, selfOnly: true };
  const explicit = source.intent?.targets ?? [];
  if (explicit.some(t => !t.agentId)) return blocked("原消息缺少成员标识，请重新点名。");
  const required = snap?.required ?? (explicit.length ? explicit.map(t => t.agentId!) :
    (parsed?.directives ?? []).filter(d => d.action === "assign").map(d => d.id));
  const excluded = snap?.excluded ?? (parsed?.directives ?? []).filter(d => d.action === "exclude").map(d => d.id);
  policy.selfOnly = !!(snap?.selfOnly || parsed?.selfOnly);
  policy.requiredMemberIds = [...required];
  policy.excludedMemberIds = [...excluded];
  const active = rulesAt(st, cid, snap?.revision);
  const kinds = new Set(snap?.categories ?? categories(parsed?.text ?? text));
  const supplied = source.assignmentVersions ?? [];
  if (!Array.isArray(supplied) || supplied.length > 64) return blocked("无法核验分工版本，请重新查看。");
  for (const version of supplied) {
    const selected = active.find(r => r.version === version && visibleRule(scope, r));
    if (!selected) return blocked("分工已更新，请查看本次消息适用的安排。");
    kinds.add(selected.category);
  }
  if (!required.length && !policy.selfOnly) {
    const matched = active.filter(r => applies(r.category, kinds, text));
    const tid = scopeFor(st, cid);
    const priority = (r: Rule) => (r.topicId ? r.topicId === tid ? 4 : 2 : 0) + Number(r.category !== general);
    const ordered = matched.sort((a, b) => priority(b) - priority(a) || b.version - a.version);
    let assignment: Rule | undefined;
    for (const r of ordered) {
      if (r.action === "assign") {
        if (assignment && priority(assignment) > priority(r)) continue;
        if (excluded.includes(r.memberId) || policy.excludedMemberIds.includes(r.memberId)) continue;
        policy.requiredMemberIds.push(r.memberId);
        assignment = r;
      } else {
        if (policy.requiredMemberIds.includes(r.memberId) || (scope && scope.kind !== "direct" && !scope.members.includes(r.memberId))) continue;
        policy.excludedMemberIds.push(r.memberId);
      }
      policy.ruleVersions.push(r.version);
    }
    policy.requiredMemberIds = unique(policy.requiredMemberIds);
    policy.excludedMemberIds = unique(policy.excludedMemberIds);
    if (policy.requiredMemberIds.length > 1) return blocked("本次工作涉及不同的指定分工，请拆分工作或明确本次由谁执行。");
  }
  if (policy.requiredMemberIds.some(id => !st.workspaceAgents?.[id] || (scope && scope.kind !== "direct" && !scope.members.includes(id)))) {
    return blocked("原指定成员已删除或不在当前会话。请恢复该成员或重新指定，不能换成同名成员。");
  }
  if (policy.requiredMemberIds.some(id => !isWorkspaceAgentEnabled(st, id))) {
    return blocked("原指定成员已关闭。请重新启用或明确指定其他成员，不要自动改派。");
  }
  return policy;
}

function mutation(st: State, cid: number, req: WorkspaceRequest, prior: string[]) {
  const topicId = scopeFor(st, cid);
  const scoped = rulesAt(st, cid).filter(rule => rule.topicId === topicId);
  const remove = /排除|禁止|不交给|不要|exclusion/iu.test(req.text) ? "exclude" as const : "assign" as const;
  const directions = req.directives;
  let kinds = categories(req.rule ?? req.text, true);
  if (!kinds.length && reference.test(req.text)) kinds = prior;
  if (!kinds.length && req.revoking) {
    const matching = scoped.filter(r => req.revokeAll || (r.action === remove && directions.some(d => d.id === r.memberId)));
    kinds = unique((/刚才|刚刚|上次|last/iu.test(req.text) ? matching.slice(-1) : matching).map(r => r.category));
  }
  const changes: Change[] = [];
  const no = (blocked: string) => ({ kinds, changes: [] as Change[], blocked });
  if (kinds.length !== 1) return no("分工尚未修改。请确认指的是哪一类工作。");
  const category = kinds[0]!;
  if (req.revoking) {
    if (req.revokeAll) changes.push(compact({ category, topicId, action: "clear" as const }));
    else for (const d of directions) changes.push(compact({ category, topicId, action: "remove" as const, memberId: d.id, remove }));
    if (!changes.length || !scoped.some(r => changes.some(c => conflict(c, r)))) return no("未找到对应分工，没有更改。");
  } else {
    if (directions.filter(d => d.action === "assign").length > 1 || unique(directions.map(d => d.id)).length !== directions.length) {
      return no("分工尚未修改，请先明确指定和排除的成员。");
    }
    for (const d of directions) changes.push(compact({ category, topicId, action: d.action, memberId: d.id }));
  }
  return { kinds, changes, blocked: req.rule
    ? "已更新未来分工，本次仅讨论，不启动工作。请说明适用范围并回答本次问题。"
    : "仅更新未来分工，本次不启动工作。请简短说明已修改的适用范围。" };
}

// Only the pipeline constructs this snapshot. It is committed atomically with
// the user entry and reused on retries, including deferred attachment delivery.
export function prepareWorkspaceAssignment(st: State, cid: number, req: WorkspaceRequest, recipients: string[], prior: string[], trusted: boolean): AssignmentDraft {
  const revision = st.workspaceAssignments?.revision ?? 0;
  const kulo = recipients.length === 1 && recipients[0] === "kulo";
  // A service request never creates a standing worker rule. Keep the original
  // message and its identity references for the independently authorized call.
  const service = kulo && req.directives.some(d => isSystemSpecialist(d.id));
  const correction = !!(req.revoking || (req.changing && req.directives.length));
  const apply = correction && kulo && trusted && !req.missing && !service ? mutation(st, cid, req, prior) : undefined;
  const changes = apply?.changes ?? [];
  const kinds = apply?.kinds ?? categories(req.text);
  const blocked = apply?.blocked ?? (service ? "系统成员仅提供专业服务。请在可用时使用 kulo_service，不创建普通派工或长期分工。" :
    req.memory ? "这是记忆管理，按实际保存结果回复，不派工。" :
    req.missing ? "未找到指定的成员，请核对当前名单，不能改派或代办。" :
    correction ? "未保存分工。只有直接发给 Kulo 的本人指令可以更改分工。" :
    req.opinions ? "请各自独立回答，不创建工作。" :
    req.asks || req.voidCommand ? "这是查询或引用，不要启动新工作。" : undefined);
  const target = (action: WorkspaceDirective["action"]) => !blocked && kulo ? req.directives.filter(d => d.action === action) : [];
  const required = target("assign"), excluded = target("exclude");
  const snapshot: Snapshot = compact({
    version: 1 as const, revision, categories: kinds, recipients, mentions: req.mentions,
    required: required.map(d => d.id), excluded: excluded.map(d => d.id), selfOnly: !kulo || req.selfOnly, blocked,
    sequential: !blocked && req.sequential && recipients.length > 1 ? true : undefined,
  });
  const names = req.directives.filter(d => !d.id.startsWith("outside:") && kulo).map(({ id, name }) => ({ id, name }));
  const intent = required.length ? { version: 1 as const, targets: required.map(d => ({ agentId: d.id, name: d.name })),
    ...(req.sequential ? { sequential: true } : {}) } : undefined;
  const policy = policyFor(st, cid, { text: req.text, intent, data: { workspaceAssignment: snapshot } }, recipients[0]);
  const constraints = compact({
    instruction: blocked ?? policy.blocked ?? (snapshot.sequential ? "其他成员在等你的成果。直接在本群交付，耗时工作请先启动自己的任务。缺少条件时请明确提问。" : undefined),
    changes: changes.length ? changes.map(({ category, action, memberId }) => compact({ category, action, memberId })) : undefined,
    required: policy.requiredMemberIds.length ? policy.requiredMemberIds : undefined,
    sequential: intent?.sequential,
    excluded: policy.excludedMemberIds.length ? policy.excludedMemberIds : undefined,
    selfOnly: req.selfOnly || undefined, versions: policy.ruleVersions.length ? policy.ruleVersions : undefined,
  });
  const note = !greetingOnly(req.text) && Object.keys(constraints).length ? `[KULO_MEMBER_ASSIGNMENT]\n${JSON.stringify(constraints)}` : undefined;
  const principals = unique([...recipients, ...names.map(m => m.id), ...req.mentions.map(m => m.id)]);
  const bindings = principals.filter(id => id !== "kulo" && st.workspaceAgents?.[id]?.id === id).map(id => ({
    id, revision: st.workspaceAgents?.[id]?.bindingRevision ?? 0,
  }));
  return compact({ snapshot, names, changes, intent, note, specialistBindings: bindings.length ? bindings : undefined });
}

// A direct @all handoff uses the previous speaker's own ticket. A Kulo
// delegation or another conversation's work cannot satisfy that dependency.
export function orderedWorkspaceTickets(st: State, source: EntryRecord, cursor: number, speakerId: string) {
  const snap = readSnapshot(source.data);
  if (!snap?.sequential || snap.recipients[cursor] !== speakerId) return;
  return Object.values(st.tickets).filter(t => {
    const m = t.memberExecution;
    return t.originConversationId === Number(source.conversationId) && m?.sourceEntryId === Number(source.id)
      && m.mode === "self" && m.authorId === speakerId && m.memberId === speakerId && !t.schedule;
  });
}

// An immediate, completed group answer can itself be a deliverable. Do not
// advance a direct handoff on an acknowledgement or request for input alone.
// Ticket-backed turns always use the durable result and receipt instead.
export function inlineWorkspaceResult(raw: string) {
  const text = raw.normalize("NFKC").trim().replace(/[*_]/g, "");
  if (!text || /\?\s*$/u.test(text) ||
    /(?:还没|尚未|未能|无法|不能|暂未)(?:完成|交付|定稿|继续|确定)|请先(?:提供|给出|确认)|\b(?:not ready|waiting for|please provide)\b/iu.test(text)) return false;
  const ack = /^(?:好(?:的|啊)?|行|可以|收到(?:了)?|明白(?:了)?|知道了|没问题|马上|请稍等|ok(?:ay)?|got it|on it|working on it|please wait)$/iu;
  const pending = /^(?:我(?:来|去|会|先)|(?:我|我来)?(?:这就|马上|现在|正在|稍后|一会儿)|请等|等我|i(?:'ll| will) |let me )/iu;
  return text.split(/[,;。!.\n]/u).map(s => s.trim()).some(s => s && !ack.test(s) && !pending.test(s));
}

// Call inside the ticket transaction, after replaying an identical command id.
// A relay is not a new user request. A different relay or command id cannot
// spend the same explicit assignment twice, even after restarting the Hub.
export function assertWorkspaceDispatchOrder(
  st: State, originConvId: number, sourceEntryId: number | undefined, memberId: string, intent?: P.AgentDispatchIntent,
) {
  if (!intent || intent.targets.length < 2) return;
  const ids = intent.targets.map(target => target.agentId);
  const index = ids.indexOf(memberId);
  if (!sourceEntryId || index < 0 || ids.some(id => !id) || new Set(ids).size !== ids.length) {
    throw new KuloHttpError(409, "assignment_conflict", "无法确认原分工或目标成员，请核对原消息。");
  }
  const tickets = Object.values(st.tickets).filter(t => t.originConversationId === originConvId &&
    t.memberExecution?.sourceEntryId === sourceEntryId && t.memberExecution.authorId === "kulo" &&
    !(t.status === "closed" && t.closure?.kind === "obsolete"));
  if (tickets.some(t => t.memberExecution!.memberId === memberId)) {
    throw new KuloHttpError(409, "assignment_already_dispatched", "已为这位成员安排过本次工作，请查看或继续原委托。");
  }
  if (!intent.sequential) return;
  for (const previousId of ids.slice(0, index)) {
    const prior = tickets.find(t => t.memberExecution!.memberId === previousId);
    const report = prior?.latestReport;
    if (prior?.status !== "ready" || report?.state !== "ready" || report.readOnlyViolation ||
      !isVerificationAcceptedForCurrentTicket(prior) ||
      !(report.deliverable?.trim() || report.attachments?.length || report.overflowAsset)) {
      throw new KuloHttpError(409, "assignment_prerequisite", "上一步尚未交付已验收成果，请等待原成员完成后再继续。");
    }
  }
}

function conflict(change: Change, r: Rule) {
  if (r.topicId !== change.topicId || r.category !== change.category || r.revoked) return false;
  if (change.action === "clear") return true;
  if (change.action === "remove") return r.memberId === change.memberId && r.action === change.remove;
  return (change.action === "assign" && r.action === "assign") || change.memberId === r.memberId;
}

export function recordWorkspaceAssignment(st: KuloDurableState, cid: number, submissionId: number, d: AssignmentDraft) {
  for (const id of d.snapshot.recipients) assertWorkspaceAgentEnabled(st, id);
  for (const binding of d.specialistBindings ?? []) {
    if ((st.workspaceAgents?.[binding.id]?.bindingRevision ?? 0) !== binding.revision) changedSelection();
  }
  for (const m of [...d.names, ...d.snapshot.mentions]) {
    if (m.id === "*" || m.id === "kulo" || m.id.startsWith("outside:")) continue;
    const member = st.workspaceAgents?.[m.id];
    assertWorkspaceAgentEnabled(st, m.id);
    const scope = workspaceTopic(st, cid)?.collaboration;
    if (!member || memberName(member.name) !== memberName(m.name) || (scope && scope.kind !== "direct" && !scope.members.includes(m.id))) changedSelection();
  }
  if (!d.changes.length) return;
  st.workspaceAssignments ??= { revision: 0, rules: [] };
  const assignments = st.workspaceAssignments;
  if (assignments.rules.some(r => (r.source.cid === cid && r.source.submissionId === submissionId) ||
    (r.revoked?.cid === cid && r.revoked.submissionId === submissionId))) return;
  if (assignments.revision !== d.snapshot.revision) changedSelection();
  const source = { cid, submissionId };
  for (const change of d.changes) {
    const version = ++assignments.revision;
    for (const r of assignments.rules) if (conflict(change, r)) r.revoked = { ...source, version };
    const { action, memberId, topicId, category } = change;
    if (memberId && (action === "assign" || action === "exclude")) {
      assignments.rules.push(compact({ action, memberId, category, topicId, version, source }));
    }
  }
}
