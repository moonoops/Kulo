import type { EntryRecord, Tx } from "@earendil-works/pi-durable";
import { bindExecutionContextInTx } from "./execution-context.js";
import type { ExecutionRoute, TicketRecord } from "@kulo/protocol";
import { KuloUserEntry, chatRoutingData } from "./chat-submissions.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";
import type { DispatchTicketInput, DispatchSourceContext } from "./ticket-dispatch.js";
import type { KuloDurableState } from "./state.js";
import { assignmentWork, executionRouteCurrent, hasCurrentReceipt } from "./execution-wait-guard.js";
import { isWorkerRelayOriginCurrent } from "./scheduler-relay.js";
import type { resolveWorkspaceExecutor } from "./workspace-executor.js";

type Ticket = Readonly<TicketRecord>;
export type AssignmentSource = { inputs?: string[]; delivery?: "on_ready" | "on_accept"; parentId: string; parentEpoch: number; revision: number; workerConversationId: number };
type Member = ReturnType<typeof resolveWorkspaceExecutor>;

function deny(message: string): never {
  throw new KuloHttpError(409, "execution_scope_changed", message);
}

export function canCoordinate(t: Ticket) {
  const route = t.executionRoute;
  return route?.version === 1 && route.kind === "own" && !route.selfOnly && !t.schedule &&
    !t.memberExecution?.previewOnly && t.memberExecution?.mode === "self" && t.memberExecution.memberId === "kulo" &&
    t.memberExecution.authorId === "kulo" && t.role === "kulo" && !t.parentTicketId && !!route.sourceEntryIds.length;
}

// Tool task IDs change on an otherwise identical retry. Scope implicit handoffs
// to the actual user entries. Keep explicit, timer and manual operation IDs intact.
export function bindDispatchIdentity(p: DispatchTicketInput, inputs: readonly EntryRecord[], sources?: number[]) {
  const { notice, inlineWaitMs, checkpointParentRequestId, implicitCommand, ...request } = p;
  const entries = sources ?? (implicitCommand ? inputs.filter(e => KuloUserEntry.is(e)
    && Number(e.conversationId) === p.originConversationId && !/^kulo:/.test(chatRoutingData(e).requestId ?? ""))
    .map(e => Number(e.id)) : []);
  if (!entries.length) return canonicalFingerprint(request);
  const id = canonicalFingerprint({ ...request, commandId: implicitCommand ? undefined : p.commandId,
    originToolTaskId: undefined, entries });
  if (implicitCommand) p.commandId = (p.originTurn ? "main-brain:" : "own:") + p.originConversationId + ":" + id;
  return id;
}

export function ownRequest(
  p: DispatchTicketInput, src: DispatchSourceContext, inputs: readonly EntryRecord[], redact: (s: string) => string,
) {
  const selected = p.sourceRequestId ? [src.input] : [...inputs, src.input];
  const originals = new Map<number, EntryRecord>();
  for (const e of selected) {
    if (!e || Number(e.conversationId) !== p.originConversationId || !KuloUserEntry.is(e)) continue;
    if (/^kulo:/.test(chatRoutingData(e).requestId ?? "") || e.data.workspaceAnswer) continue;
    originals.set(Number(e.id), e);
  }
  const sorted = [...originals.values()].sort((a,b) => Number(a.id) - Number(b.id));
  const ids = sorted.map(e => Number(e.id));
  // A tool turn can also be triggered by a scheduled or voice event. Such events
  // cannot authorize a handoff of the chat preceding that event.
  if (!ids.length) {
    if (!p.goal.trim() || p.contextEntryIds?.length) deny("缺少可核对的用户消息。");
    return [];
  }
  const original = sorted.map(e => chatRoutingData(e).text ?? "").join("\n");
  const goal = redact(original);
  // The same request can arrive in both optional fields. Compare whole
  // fields while provenance is still known. Never strip a quoted prefix.
  const additions = new Set([p.goal, p.contextSummary].map(text => text?.trim()).filter(text => text && text !== goal.trim()));
  if (p.acceptance !== undefined || p.assignment !== undefined || additions.size > 1) {
    throw new KuloHttpError(400, "invalid_own_handoff",
      "未建单。本人执行会保留用户原话及其中的要求。请省略独立验收和分工，只用 context_summary 补充必要背景。");
  }
  const supplement = [...additions][0];
  if (supplement && supplement.length > 16_000) deny("补充说明过长，请引用原消息或附件。");
  p.goal = goal.trim() ? goal : "按用户提供的材料处理本次任务。";
  if (!p.scope.trim()) p.scope = "按本次用户授权的范围执行。";
  p.title = p.goal.trim().slice(0, 60);
  p.contextSummary = supplement;
  // Match the chronological reference set that bindExecutionContextInTx authorizes.
  p.contextEntryIds = p.contextEntryIds?.length ? [...new Set(p.contextEntryIds)].sort((a, b) => a - b) : undefined;
  if (!p.attachmentIds) {
    const ids = sorted.flatMap(e => KuloUserEntry.is(e) ? e.data.attachments.map(a => a.id) : []);
    if (ids.length) p.attachmentIds = [...new Set(ids)];
  }
  return ids;
}

export function ownRoute(sourceEntryIds: number[], member: Member, src: DispatchSourceContext) {
  const pinned = src.inheritedAssignment?.agentId;
  const policy = member.policy;
  const required = pinned && pinned !== member.memberExecution.authorId ? [pinned] : policy.requiredMemberIds;
  if (required.length && policy.selfOnly) deny("此次分工与本人执行约束冲突。");
  return compact({
    version: 1 as const, kind: "own" as const, sourceEntryIds, revision: 1, requiredMemberIds: required,
    excludedMemberIds: policy.excludedMemberIds.length ? policy.excludedMemberIds : undefined,
    selfOnly: policy.selfOnly || undefined, sequential: src.intent?.sequential || undefined,
  });
}

export async function bindOwnRoute(tx: Tx, created: TicketRecord, route: Extract<ExecutionRoute, {kind: "own"}>,
  refs: number[] | undefined, redact: (s: string) => string, requestedReadOnly: boolean) {
  if (route.requiredMemberIds.length) {
    if (created.role !== "kulo" || created.schedule || !route.sourceEntryIds.length || created.memberExecution?.previewOnly)
      deny("本次对话不能代替指定成员执行，请明确调整分工。");
    route.assignmentScope = compact({ readOnly: requestedReadOnly, androidDeviceIds: created.androidDeviceIds });
    if (created.executionDomain === "android") {
      created.executionDomain = "computer";
      delete created.androidDeviceIds;
    }
  }
  created.executionRoute = route;
  if (!refs?.length) return;
  const quotes = await bindExecutionContextInTx(tx, created, refs, redact);
  // Keep the labels inside the previous per-quote overhead, including when
  // a former client supplies the full allowed context.
  const sections = quotes.map(q => "用户前文：" + q);
  if (created.contextSummary) sections.push("助理补充：" + created.contextSummary);
  const context = sections.join("\n");
  if (context.length > 16_000) throw new KuloHttpError(400, "context_too_long", "请减少前文引用，在执行会话中按需查阅。");
  created.contextSummary = context;
}

export async function authorizedParent(
  tx: Tx, st: Readonly<KuloDurableState>, source: AssignmentSource, memberId?: string,
) {
  const parent = st.tickets[source.parentId], r = parent?.executionRoute;
  if (!parent || r?.kind !== "own" || r.revision !== source.revision || parent.runEpoch !== source.parentEpoch ||
      parent.workerConversationId !== source.workerConversationId || !canCoordinate(parent) || parent.status !== "running" ||
      parent.waiting || parent.wakePending || !executionRouteCurrent(st, parent) || !await isWorkerRelayOriginCurrent(tx, parent)) {
    deny("当前执行会话、授权或任务版本已改变。");
  }
  if (memberId) {
    const { remaining, stoppedRoles, required } = assignmentWork(st, parent);
    if (stoppedRoles.has(memberId)) deny("用户已停止该成员的本轮分工，请勿重新派发。");
    if (memberId === "kulo" || r.excludedMemberIds?.includes(memberId) ||
        (r.requiredMemberIds.length && !r.requiredMemberIds.includes(memberId))) deny("所选成员不符合本次分工。");
    if (r.sequential) for (const id of required.slice(0, required.indexOf(memberId))) {
      const previous = remaining.filter(t => t.role === id);
      if (!previous.length) deny("需要先验收前一个成员的有效成果。");
      for (const prior of previous) {
        if (prior.executionRoute?.kind !== "assignment" || !hasCurrentReceipt(prior) ||
            prior.executionRoute.accepted?.key !== prior.executionRoute.receipt?.key ||
            !await isWorkerRelayOriginCurrent(tx, prior)) deny("需要先验收前一个成员的有效成果。");
      }
    }
  }
  return parent;
}
