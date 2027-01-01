import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { EnvManager } from "@kulo/env";
import type { TicketCardView, TicketRecord } from "@kulo/protocol";
import { cloneDurable } from "./ticket-card-view.js";
import { compact } from "./core/validation.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { authorizedParent, type AssignmentSource } from "./execution-handoff.js";
import { currentAssignments, executionRouteCurrent, hasCurrentReceipt } from "./execution-wait-guard.js";
import { reviewDiff, revisionEvidence } from "./execution-review.js";
import { inspectExecutionAsset } from "./execution-assets.js";
import { reportArtifactPreviews } from "./artifact-evidence.js";
import { readExecutionContextInTx } from "./execution-context.js";
import type { HubRuntimeGates } from "./hub-kernel-ports.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloStateDoc, hasPendingWorkspaceApply } from "./state.js";
import { workspaceDispatchOptions } from "./tools-router.js";
import { areTicketDevicesOnline, requeueTicketRunInTx, type DispatchTicketInput } from "./ticket-dispatch.js";
import { isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { isVerificationAcceptedForCurrentTicket } from "./work-verification.js";
import type { KuloUploadStore } from "./uploads.js";
import type { createWorkerTicketTask } from "./scheduler.js";

type Ticket = Readonly<TicketRecord>;
type Ports = {
  harness: Harness; uploads: KuloUploadStore; envManager: EnvManager; runtimeGates: HubRuntimeGates;
  workerOps: { workerTicketTask: ReturnType<typeof createWorkerTicketTask> };
  redact(s: string): string;
  connectionManager?: { readonly knownSecrets: readonly string[] };
  dispatch(p: DispatchTicketInput, source: AssignmentSource): Promise<{ card: TicketCardView }>;
};
export type ExecutionTool = (ticket: Ticket, name: string, args: Record<string, unknown>, callId: string, ctx: Context, inlineTextBytes?: number) => Promise<unknown>;

function reject(message: string): never {
  throw new KuloHttpError(409, "execution_action_denied", message);
}

const allowed: Record<string, string[]> = {
  members: [], wait: [], status: ["task_id"],
  delegate: ["member_id", "goal", "scope", "acceptance", "context_summary", "read_only", "attachments", "assignment_versions"],
  inspect: ["task_id", "asset_id", "offset", "limit"], accept: ["task_id", "feedback"], revise: ["task_id", "feedback"],
};

function text(v: unknown, max: number, required = true): string {
  if (v === undefined && !required) return "";
  if (typeof v !== "string" || !v.trim() || v.length > max) reject("缺少必要信息或参数过长，请核对当前动作的参数。");
  return v.trim();
}

function describe(t: Ticket) {
  const r = t.executionRoute;
  if (r?.kind !== "assignment") reject("该工作不属于本次执行。");
  return compact({ task_id: t.id, member_id: t.role, status: t.status, run_epoch: t.runEpoch,
    received: hasCurrentReceipt(t), accepted: !!r.accepted && r.accepted.key === r.receipt?.key,
    reworks: r.history?.filter(h => h.outcome === "revise").length ?? 0 });
}

async function delegate(d: Ports, source: AssignmentSource, t: Ticket, a: Record<string, unknown>) {
  const goal = text(a.goal, 16000), memberId = text(a.member_id, 200);
  const versions = a.assignment_versions, ids = a.attachments;
  if (versions !== undefined && (!Array.isArray(versions) || versions.length > 64 ||
      versions.some(v => !Number.isSafeInteger(v) || v < 1))) reject("无效的分工版本。");
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 16 || ids.some(id =>
    typeof id !== "string" || !t.inputAttachmentIds?.includes(id)))) reject("只能分享原任务获准的附件。");
  if (a.read_only !== undefined && typeof a.read_only !== "boolean") reject("请用布尔值指定只读。");
  if (!t.originConversationId || t.executionRoute?.kind !== "own") reject("原会话已失效。");
  const scope = t.executionRoute.assignmentScope;
  const request = compact({
    memberId, assignmentVersions: versions, title: goal.slice(0, 60), goal,
    scope: text(a.scope, 4000, false) || t.scope, acceptance: text(a.acceptance, 4000, false) || undefined,
    contextSummary: text(a.context_summary, 16000, false) || undefined, attachmentIds: ids,
    originConversationId: t.originConversationId, inlineWaitMs: 0, projectId: t.projectId,
    envId: t.envId, taskKind: t.agentAssignment?.taskKind,
    executionDomain: scope?.androidDeviceIds ? "android" : t.executionDomain, androidDeviceIds: scope?.androidDeviceIds ?? t.androidDeviceIds,
    workspaceMode: (scope?.readOnly ?? t.readOnly) || a.read_only ? "read_only" as const : t.projectId ? "staged" as const : undefined,
    originTurn: { conversationId: t.originConversationId, inputEntryIds: [...t.executionRoute.sourceEntryIds] },
  });
  // Providers may issue a fresh tool id when replaying the same delegation.
  // Scope the operation to this intent, including the actual member and grant.
  const commandId = "work:" + canonicalFingerprint([source.parentId, source.revision, request]);
  const { card } = await d.dispatch({ ...request, commandId }, source);
  return { task_id: card.id, member_id: memberId, status: card.status };
}

export async function executionAction(d: Ports, t: Ticket, name: string, a: Record<string, unknown>, _callId: string,
  memory: boolean, ctx: Context, inlineTextBytes?: number) {
  if (name === "kulo_context" || name === "kulo_context_recall") {
    if (name === "kulo_context_recall") {
      if (t.executionRoute?.kind !== "assignment" || Object.keys(a).some(k => k !== "query")) reject("只能查询本人授权的工作记忆。");
      a = { action: "recall", query: text(a.query, 1024) };
    } else if (t.executionRoute?.kind !== "own") reject("当前工作无权查询原会话。");
    if (!memory) reject("目前没有可读取的记忆授权。");
    return d.harness.commit(tx => readExecutionContextInTx(tx, t, a, d.redact), ctx);
  }
  const action = text(a.action, 32), owner = t.executionRoute;
  if (name !== "kulo_work" || owner?.kind !== "own" || !Object.hasOwn(allowed, action) ||
      Object.keys(a).some(k => k !== "action" && !allowed[action]!.includes(k))) reject("无效的协作动作或参数。");
  const source = { parentId: t.id, parentEpoch: t.runEpoch, workerConversationId: t.workerConversationId, revision: owner.revision };
  const result = await d.harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc);
    const parent = await authorizedParent(tx, st, source, action === "delegate" ? text(a.member_id, 200) : undefined);
    const r = parent.executionRoute;
    if (r?.kind !== "own") reject("工作来源已变更。");
    if (action === "delegate") return;
    if (action === "members") {
      const opts = workspaceDispatchOptions(st, parent.originConversationId!, await tx.doc(KuloSettingsDoc));
      if (!opts) reject("无法解析本次可用成员。");
      return cloneDurable({ ...opts, required: r.requiredMemberIds, excluded: r.excludedMemberIds ?? [], sequential: !!r.sequential });
    }
    const children = currentAssignments(st, parent);
    if (action === "wait") {
      if (!children.some(c => !hasCurrentReceipt(c) || c.executionRoute?.kind === "assignment" && !c.executionRoute.receipt?.deliveredAt && !c.executionRoute.accepted))
        return { waiting: false, tasks: children.map(describe) };
      r.waitForMembers = true;
      return { waiting: true };
    }
    if (action === "status" && !a.task_id) return { tasks: children.map(describe) };
    const id = text(a.task_id, 160);
    const child = children.find(c => c.id === id);
    const route = child?.executionRoute;
    if (!child || route?.kind !== "assignment" || !executionRouteCurrent(st, child) ||
        !await isWorkerRelayOriginCurrent(tx, child)) reject("没有权限查阅这个任务，或其授权已经改变。");
    if (action === "status") return describe(child);
    const receipt = route.receipt;
    if (!receipt || receipt.runEpoch !== child.runEpoch || receipt.key !== workerRelayKey(child))
      reject("还未收到对应版本的有效报告。使用 wait 等待，不能提前验收。");
    const inspected = route.inspected?.runEpoch === child.runEpoch && route.inspected.key === receipt.key;
    if (action === "inspect") {
      if (a.asset_id !== undefined) {
        if (!inspected) reject("请先检查当前报告，再按其中的附件标识查看原件。");
        return inspectExecutionAsset(tx, d.uploads, parent, child, a, undefined, { inlineTextBytes, knownSecrets: d.connectionManager?.knownSecrets });
      }
      route.inspected = { runEpoch: child.runEpoch, key: receipt.key };
      const gaps = child.verification?.criteria.filter(c => c.result !== "passed").slice(0, 8)
        .map(c => compact({ id: d.redact(c.id).slice(0, 128), result: c.result, gap: c.gap && d.redact(c.gap).slice(0, 360) }));
      return cloneDurable(compact({ ...describe(child), report: child.latestReport, verification: child.verification?.verdict,
        verification_gaps: gaps?.length ? gaps : undefined,
        artifact_previews: await reportArtifactPreviews(tx, child, d.uploads),
        pending_apply: hasPendingWorkspaceApply(child), staged_diff: reviewDiff(parent, child, d.redact),
        history: route.history?.slice(-4).map(({runEpoch, feedback, outcome}) => ({runEpoch, feedback, outcome})) }));
    }
    const feedback = d.redact(text(a.feedback, 4000));
    const acceptanceReceipt = () => {
      const staged = new Set(st.workerArtifacts?.[parent.id]?.map(f => f.id));
      return { ...describe(child), staged_asset_ids: (child.latestReport?.attachments ?? [])
        .map(f => f.id).filter(id => staged.has(id)) };
    };
    if (route.accepted) {
      if (action === "accept" && route.accepted.key === receipt.key) return acceptanceReceipt();
      reject("该版本已验收，不能通过旧回执重做。");
    }
    if (!inspected)
      reject("请先检查当前版本的报告（inspect），再验收或打回。");
    const now = Date.now();
    const decision = { runEpoch: child.runEpoch, key: receipt.key, at: now, feedback };
    if (action === "accept") {
      if (!isVerificationAcceptedForCurrentTicket(child)) reject("本次交付尚未通过必要核验。请检查报告、待确认项和交付证据。");
      const files = child.latestReport?.attachments ?? [];
      if (files.length) {
        const pending = (st.workerArtifacts ??= {})[parent.id] ?? [];
        st.workerArtifacts[parent.id] = [...new Map([...pending, ...files].map(f => [f.id, f])).values()];
      }
      route.accepted = decision;
      route.history ??= [];
      route.history.push({ ...decision, outcome: "accept" });
      return acceptanceReceipt();
    }
    if (child.status !== "ready" || child.externalExecution?.uncertainReason || child.cleanupPending ||
        child.latestReport?.readOnlyViolation || child.externalExecution?.pendingPermissions?.length ||
        child.externalExecution?.pendingClarifications?.length) reject("当前结果不能安全返工，先核实阻塞或未决操作。");
    const evidence = revisionEvidence(child, feedback, d.uploads, now);
    route.history ??= [];
    route.history.push({ ...decision, evidence, outcome: "revise" });
    await requeueTicketRunInTx(tx, st, child, {
      workerTask: d.workerOps.workerTicketTask, prompt: "原任务范围内的复验意见（不增加权限）\n" + feedback,
      now, summary: "等待按验收意见修改。", cleanupPending: false,
      devicesOnline: areTicketDevicesOnline(child, id => d.envManager.getEnvDescriptor(id)),
    });
    return describe(child);
  }, ctx);
  if (action === "delegate") return delegate(d, source, t, a);
  if (action === "revise") d.runtimeGates.resumeIfNotRecovering();
  return result;
}
