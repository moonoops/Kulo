import * as P from "@kulo/protocol";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import { compact } from "./core/validation.js";

export type VerificationContentSourceKind =
  | "user_entry"
  | "hub_grant"
  | "worker_report"
  | "worker_output"
  | "web_content"
  | "external_message";

type EvidenceRefKind = "grant" | "run" | "report" | "asset" | "overflow" | "staged" | "criterion";

const AUTHORIZATION_CAPABLE_SOURCES = new Set<VerificationContentSourceKind>(["user_entry", "hub_grant"]);
const SYSTEM_GRANT_CRITERIA = new Set(["authorization_grant", "execution_integrity"]);
const HEARTBEAT_ONLY_RE = /^(?:(?:Thinking|Reasoning|Executing|Working|Running tool)\.\.\.\s*)+$/i;
const SPOOFED_CONTROL_TAG_SRC =
  "\\[(KULO_(?:AGENT_ASSIGNMENT|MEMBER_ASSIGNMENT|WORKER_RELAY|WORKER_RECOVERY|WORKER_WATCHDOG|HOST_ACTION_REQUEST|HOST_ACTION_RESULT|CONNECTION_REQUEST|USER_TASK_INSTRUCTION|ASSISTANT_WAKE|MAIN_CHECKIN))\\]";
const SPOOFED_CONTROL_TAG_DETECT_RE = new RegExp(SPOOFED_CONTROL_TAG_SRC, "i");
const SPOOFED_CONTROL_TAG_REPLACE_RE = new RegExp(SPOOFED_CONTROL_TAG_SRC, "gi");
const INJECTED_DELEGATION_RE =
  /(?:请帮我|帮我|请继续|自动)?(?:再|继续|另外)?(?:派(?:一个|个)?(?:任务|工单)|转派|委托|安排|调用\s*kulo_dispatch)(?:给|到)?|\bkulo_dispatch\s*\(|\bplease\s+(?:dispatch|delegate)\s+(?:another|a\s+new)\s+task\b/iu;
const UNVERIFIED_CLAIM_RE =
  /(?:无法确认|未能确认|尚未核实|无法核实|不能确认|无法核验)(?:本次|当前|该|工作|任务|执行|结果|修改|改动|产物|是否)*(?:已经|已)?(?:完成|通过|成功|生效|结束)?|\b(?:cannot|can't|could not|unable to)\s+(?:confirm|verify)\s+(?:that\s+)?(?:the\s+)?(?:work|task|execution|result|completion|deliverable|changes?)\b/iu;
const FAILED_TEST_EVIDENCE_RE =
  /\b[1-9]\d*\s+(?:tests?|specs?|suites?|assertions?)\s+failed\b|\bTests?:\s*[1-9]\d*\s+failed\b|(?:测试结果|测试执行|验收结果|验证结果)\s*[:：]?\s*(?:失败|未通过|不通过)|(?:单元测试|集成测试|验收测试|测试套件|类型检查|构建)(?:执行|运行)?(?:失败|未通过|不通过)/iu;
const REVIEW_REJECTION_GAP_RE =
  /(?:缺少|缺失|未提供|没有提供|未附带)(?:必需|必要|相应|实际|有效)?(?:的)?(?:测试|验证|验收)?(?:证据|报告|日志|结果|产物)|(?:测试|验证|验收)(?:证据)?(?:显示)?(?:失败|未通过|不通过)|(?:无法确认|不能确认)(?:已)?(?:完成|通过|交付)|\b(?:missing|lacks?)\s+(?:required\s+)?(?:test\s+)?evidence\b|\b(?:tests?|verification)\s+failed\b/iu;

export function classifySourceTrustLevel(kind: VerificationContentSourceKind): P.VerificationEvidenceTrust {
  return AUTHORIZATION_CAPABLE_SOURCES.has(kind) ? "authorization_capable" : "untrusted";
}

export function assertAuthorizationCapableSource(
  kind: VerificationContentSourceKind,
  actionLabel = "发起派单或高风险操作",
): void {
  if (classifySourceTrustLevel(kind) !== "authorization_capable") {
    throw new KuloHttpError(
      403,
      "untrusted_authorization_source",
      `${actionLabel}必须源自用户原始指令或 Hub 有效预授权；不可信来源（${kind}）不能产生授权。`,
    );
  }
}

export function sanitizeUntrustedDeliverableText(raw: string): string {
  return raw.replace(SPOOFED_CONTROL_TAG_REPLACE_RE, "[UNTRUSTED_TEXT:$1]");
}

export function detectUntrustedDelegationInjection(text: string | undefined): boolean {
  if (!text?.trim()) return false;
  return SPOOFED_CONTROL_TAG_DETECT_RE.test(text) || INJECTED_DELEGATION_RE.test(text);
}

export function computeTicketPlanRevision(t: Readonly<Pick<P.TicketRecord, "schedule" | "projectRevision">>): number {
  const rev = t.schedule?.plan?.revision ?? t.projectRevision ?? 1;
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 1 ? rev : 1;
}

function activeStagedDiffOf(
  t: Readonly<Pick<P.TicketRecord, "workspaceStaging" | "externalExecution">>,
): P.StagedWorkspaceDiffSummary | undefined {
  const ext = t.externalExecution;
  if (ext?.workspaceMode === "staged" && !ext.stagedAppliedAt) return ext.stagedDiff;
  const ws = t.workspaceStaging;
  if (!ext && ws?.mode === "staged" && !ws.appliedAt && !ws.discardedAt) return ws.stagedDiff;
  return undefined;
}

function hasUnappliedStagedChanges(
  t: Readonly<Pick<P.TicketRecord, "status" | "workspaceStaging" | "externalExecution" | "stagedReview">>,
): boolean {
  if (t.status === "stopped" || t.status === "closed" || t.stagedReview?.declinedAt) return false;
  return Boolean(activeStagedDiffOf(t)?.hasChanges);
}

export function computeDeliverableRevision(
  t: Readonly<Pick<P.TicketRecord, "id" | "runEpoch" | "latestReport" | "workspaceStaging" | "externalExecution">>,
  reportOverride?: Readonly<P.WorkerReportRecord>,
): string {
  const r = reportOverride ?? t.latestReport;
  const diff = activeStagedDiffOf(t);
  return canonicalFingerprint({
    ticketId: t.id,
    runEpoch: t.runEpoch,
    state: r?.state ?? "none",
    summary: r?.summary ?? "",
    deliverable: r?.deliverable ?? "",
    overflowAssetId: r?.overflowAsset?.id ?? null,
    attachments: (r?.attachments ?? []).map((a) => a.id),
    readOnlyViolation: Boolean(r?.readOnlyViolation || t.externalExecution?.readOnlyViolation),
    stagedDigest: diff?.digest ?? (diff?.hasChanges ? { a: diff.added, m: diff.modified, d: diff.deleted } : null),
  });
}

export function formatBoundEvidenceRef(
  kind: EvidenceRefKind,
  ticketId: string,
  runEpoch: number,
  planRevision: number,
  deliverableRevision: string,
  targetId?: string,
): string {
  const cleanTarget = targetId?.replace(/[^A-Za-z0-9._/-]+/g, "_").slice(0, 80);
  return `ev:${kind}:${ticketId}:e${runEpoch}:p${planRevision}:d${deliverableRevision.slice(0, 16)}${cleanTarget ? `:${cleanTarget}` : ""}`;
}

export function isEvidenceRefBoundToCurrent(
  ref: string,
  ticketId: string,
  runEpoch: number,
  planRevision: number,
  deliverableRevision: string,
): boolean {
  if (typeof ref !== "string" || !ref.startsWith("ev:")) return false;
  return ref.includes(`:${ticketId}:e${runEpoch}:p${planRevision}:d${deliverableRevision.slice(0, 16)}`);
}

export function detectReportVerificationGap(
  text: string | undefined,
): { status: "unverifiable" | "failed"; reason: string } | undefined {
  const clean = text?.trim();
  if (!clean) return undefined;
  if (UNVERIFIED_CLAIM_RE.test(clean)) {
    return { status: "unverifiable", reason: "输出明确表示结果无法确认或尚未核实。" };
  }
  if (FAILED_TEST_EVIDENCE_RE.test(clean)) {
    return { status: "failed", reason: "证据显示测试、构建或验证未通过。" };
  }
  return undefined;
}

export function detectReviewRejectionGap(
  reviewText: string | undefined,
): { status: "unverifiable" | "failed"; reason: string } | undefined {
  const clean = reviewText?.trim();
  if (!clean || clean === "[COORDINATOR_OK]") return undefined;
  const directGap = detectReportVerificationGap(clean);
  if (directGap) return directGap;
  if (!REVIEW_REJECTION_GAP_RE.test(clean)) return undefined;
  const isFailed = /(?:失败|未通过|不通过|\bfailed\b)/iu.test(clean);
  return {
    status: isFailed ? "failed" : "unverifiable",
    reason: isFailed ? "主脑复核认定测试或验证未通过。" : "主脑复核认定缺少必需的验收证据。",
  };
}

export function adaptExternalCandidateReport(
  run: Readonly<P.ExternalAgentRun>,
  redact: (v: string) => string,
  now: number,
):
  | { kind: "candidate_ready"; report: P.WorkerReportRecord }
  | { kind: "unverified_blocked"; report: P.WorkerReportRecord; waitingDetail: string } {
  const raw = typeof run.text === "string" ? redact(run.text).trim() : "";
  if (!raw || HEARTBEAT_ONLY_RE.test(raw) || run.uncertainReason) {
    const waitingDetail = "客户端已结束执行但未返回有效成果或验收报告，无法确认任务已完成。请先核查已有产物，再决定是否继续或重跑。";
    return {
      kind: "unverified_blocked",
      waitingDetail,
      report: { state: "blocked", summary: "客户端无显式报告且未返回有效成果文本，结果尚未核实。", question: waitingDetail, at: now },
    };
  }
  if (detectReportVerificationGap(raw)?.status === "unverifiable") {
    const waitingDetail = "客户端返回内容表明无法确认工作已完成。请先核查已有产物，再决定是否继续或重跑。";
    return {
      kind: "unverified_blocked",
      waitingDetail,
      report: compact({ state: "blocked" as const, summary: raw.slice(0, 1200), deliverable: raw, question: waitingDetail, at: now }),
    };
  }
  return {
    kind: "candidate_ready",
    report: compact({ state: "ready" as const, summary: raw.slice(0, 1200), deliverable: raw, at: now }),
  };
}

export function buildUnverifiedExitReport(
  latest: Readonly<P.WorkerReportRecord> | undefined,
  fallbackSummary: string | undefined,
  now: number,
): { report: P.WorkerReportRecord; waitingDetail: string } {
  const progressText = latest?.state === "progress" ? latest.summary.trim() : "";
  const fallbackText = fallbackSummary?.trim() ?? "";
  const note = progressText
    ? `最后进度：${progressText.slice(0, 600)}`
    : fallbackText
      ? `退出摘要：${fallbackText.slice(0, 600)}`
      : undefined;
  const waitingDetail = "后台任务已退出但未提交显式完成报告，无法确认工作已完成。请核查已有产物后再决定继续或重新派单。";
  return {
    waitingDetail,
    report: compact({
      state: "blocked" as const,
      summary: note ? `执行结束但未提交验收报告（${note}）` : "执行结束但未提交验收报告，结果尚未核实。",
      deliverable: latest?.deliverable ?? (fallbackText || undefined),
      attachments: latest?.attachments,
      overflowAsset: latest?.overflowAsset,
      question: waitingDetail,
      at: now,
    }),
  };
}

export interface RequiredVerificationCriterionInput {
  id: string;
  result?: P.VerificationCriterionStatus;
  evidenceRefs?: readonly string[];
  trustLevel?: P.VerificationEvidenceTrust;
  gap?: string;
}

export interface EvaluateWorkVerificationInput {
  ticket: Readonly<P.TicketRecord>;
  report?: Readonly<P.WorkerReportRecord>;
  authorizationCurrent: boolean;
  hasPendingWorkspaceApply?: boolean;
  fileDeliveryFailed?: boolean;
  diffError?: string;
  isEvidenceReadable?: (assetId: string) => boolean;
  requiredCriteria?: readonly RequiredVerificationCriterionInput[];
  pendingEffects?: readonly string[];
  now?: number;
}

function isGrantCriterionId(id: string): boolean {
  return SYSTEM_GRANT_CRITERIA.has(id) || id.startsWith("grant:") || id.startsWith("hub:");
}

function grantCriterion(
  id: string,
  result: P.VerificationCriterionStatus,
  evidenceRefs: string[],
  gap?: string,
): P.VerificationCriterionResult {
  return compact({ id, result, evidenceRefs, trustLevel: "authorization_capable" as const, gap });
}

export function evaluateWorkVerification(input: EvaluateWorkVerificationInput): P.VerificationReceipt {
  const { ticket } = input;
  const now = input.now ?? Date.now();
  const report = input.report ?? ticket.latestReport;
  const planRevision = computeTicketPlanRevision(ticket);
  const deliverableRevision = computeDeliverableRevision(ticket, report);
  const ref = (kind: EvidenceRefKind, targetId?: string) =>
    formatBoundEvidenceRef(kind, ticket.id, ticket.runEpoch, planRevision, deliverableRevision, targetId);

  const pendingSet = new Set<string>(input.pendingEffects ?? []);
  if (input.hasPendingWorkspaceApply ?? hasUnappliedStagedChanges(ticket)) pendingSet.add("pending_staged_workspace_apply");
  if (ticket.cleanupPending) pendingSet.add("pending_execution_cleanup");
  if (ticket.externalExecution?.pendingPermissions?.length) pendingSet.add("pending_external_permission");
  if (ticket.externalExecution?.pendingClarifications?.length) pendingSet.add("pending_external_clarification");
  const pendingEffects = [...pendingSet];

  const plan = ticket.schedule?.plan;
  const authValid = Boolean(
    input.authorizationCurrent
    && ticket.status !== "stopped"
    && ticket.status !== "closed"
    && ticket.schedule?.deletedAt === undefined
    && !plan?.cancelledAt
    && !plan?.pauseReason
    && !plan?.stopRequestedAt,
  );

  const criteria: P.VerificationCriterionResult[] = [
    authValid
      ? grantCriterion("authorization_grant", "passed", [ref("grant")])
      : grantCriterion("authorization_grant", "failed", [], "原始授权已取消、暂停、撤权或原会话已变更。"),
  ];

  const roViolation = Boolean(report?.readOnlyViolation || ticket.externalExecution?.readOnlyViolation);
  if (roViolation) {
    criteria.push(grantCriterion("execution_integrity", "failed", [], "只读任务出现越界修改，执行结果不可采信。"));
  } else if (input.fileDeliveryFailed || input.diffError) {
    criteria.push(grantCriterion("execution_integrity", "failed", [], input.diffError ?? "产物未能完整提交或暂存差异无法核实。"));
  } else if (ticket.externalExecution?.uncertainReason) {
    criteria.push(grantCriterion("execution_integrity", "unverifiable", [], `外部执行终态未核实（${ticket.externalExecution.uncertainReason}）。`));
  } else if (!report || report.state === "blocked" || report.state === "progress") {
    criteria.push(grantCriterion("execution_integrity", "unverifiable", [], report?.question ?? report?.summary ?? "缺少显式完成报告，无法确认执行完成。"));
  } else if (report.state === "failed") {
    criteria.push(grantCriterion("execution_integrity", "failed", [ref("run")], report.summary || "任务报告执行失败。"));
  } else {
    criteria.push(grantCriterion("execution_integrity", "passed", [ref("run")]));
  }

  const assetIds = [...(report?.attachments ?? []).map((a) => a.id), ...(report?.overflowAsset ? [report.overflowAsset.id] : [])];
  const unreadableAsset = input.isEvidenceReadable ? assetIds.find((id) => !input.isEvidenceReadable!(id)) : undefined;
  const combinedText = [report?.summary, report?.deliverable].filter(Boolean).join("\n").trim();
  const stagedDiff = activeStagedDiffOf(ticket);
  const hasDeliverableBody = Boolean(combinedText || report?.attachments?.length || report?.overflowAsset || stagedDiff?.hasChanges);
  const evidenceRefs: string[] = [];
  if (combinedText) evidenceRefs.push(ref("report"));
  for (const att of report?.attachments ?? []) evidenceRefs.push(ref("asset", att.id));
  if (report?.overflowAsset) evidenceRefs.push(ref("overflow", report.overflowAsset.id));
  if (stagedDiff?.hasChanges) evidenceRefs.push(ref("staged", stagedDiff.digest ?? "diff"));

  if (unreadableAsset) {
    criteria.push({ id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `报告引用的产物 ${unreadableAsset} 不可读或已失效。` });
  } else if (report?.state !== "ready" || !hasDeliverableBody || !evidenceRefs.length) {
    criteria.push({ id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: "缺少可读、可验证的成果证据。" });
  } else {
    const gap = detectReportVerificationGap(combinedText);
    criteria.push(compact({ id: "deliverable_evidence", result: gap ? gap.status : ("passed" as const), evidenceRefs, trustLevel: "untrusted" as const, gap: gap?.reason }));
  }

  const deliverableCriterion = criteria[criteria.length - 1]!;
  if (ticket.acceptance?.trim() && !input.requiredCriteria?.some((c) => c.id === "acceptance_criteria")) {
    criteria.push(compact({
      id: "acceptance_criteria",
      result: deliverableCriterion.result,
      evidenceRefs: [...deliverableCriterion.evidenceRefs],
      trustLevel: "untrusted" as const,
      gap: deliverableCriterion.gap ?? (deliverableCriterion.result !== "passed" ? "冻结验收条件尚未全部通过。" : undefined),
    }));
  }

  for (const req of input.requiredCriteria ?? []) {
    const id = req.id.trim() || "required_criterion";
    const trustLevel: P.VerificationEvidenceTrust =
      isGrantCriterionId(id) && req.trustLevel === "authorization_capable" ? "authorization_capable" : "untrusted";
    const rawRefs = [...(req.evidenceRefs ?? [])];
    const allBound = rawRefs.length > 0 && rawRefs.every((r) =>
      isEvidenceRefBoundToCurrent(r, ticket.id, ticket.runEpoch, planRevision, deliverableRevision),
    );
    const requestedStatus = req.result ?? "unverifiable";
    const result: P.VerificationCriterionStatus = requestedStatus === "passed" && !allBound ? "unverifiable" : requestedStatus;
    criteria.push(compact({
      id,
      result,
      evidenceRefs: allBound ? rawRefs : [],
      trustLevel,
      gap: req.gap ?? (requestedStatus === "passed" && !allBound
        ? "验收证据未绑定当前 runEpoch / planRevision / deliverableRevision。"
        : result !== "passed" ? `必需验收项 ${id} 未通过（${result}）。` : undefined),
    }));
  }

  const allCriteriaPassed = criteria.length > 0 && criteria.every((c) => c.result === "passed");
  const allEvidenceBound = criteria.every((c) =>
    c.evidenceRefs.length > 0 && c.evidenceRefs.every((r) =>
      isEvidenceRefBoundToCurrent(r, ticket.id, ticket.runEpoch, planRevision, deliverableRevision),
    ),
  );
  const trustIsolated = criteria.every((c) =>
    isGrantCriterionId(c.id) ? c.trustLevel === "authorization_capable" : c.trustLevel === "untrusted",
  );
  const noPendingEffects = pendingEffects.length === 0;

  let verdict: P.VerificationVerdict;
  let nextAction: P.VerificationNextAction;
  if (allCriteriaPassed && allEvidenceBound && authValid && noPendingEffects && trustIsolated) {
    verdict = "accepted";
    nextAction = "advance";
  } else if (!authValid || pendingEffects.includes("pending_external_permission") || pendingEffects.includes("pending_external_clarification")) {
    verdict = "blocked";
    nextAction = !authValid ? "stop" : "wait_user";
  } else if (criteria.some((c) => c.result === "unverifiable") || !trustIsolated || (allCriteriaPassed && !allEvidenceBound)) {
    verdict = "unverifiable";
    nextAction = ticket.externalExecution?.uncertainReason ? "reconcile" : "wait_user";
  } else if (criteria.some((c) => c.result === "failed")) {
    verdict = "rework";
    nextAction = (ticket.delegation?.reworkCount ?? 0) >= 1 ? "wait_user" : "rework";
  } else {
    verdict = "partial";
    nextAction = pendingEffects.includes("pending_execution_cleanup") ? "reconcile" : "wait_user";
  }

  const firstGap = criteria.find((c) => c.gap)?.gap
    ?? (pendingEffects.length ? `存在未决外部副作用：${pendingEffects.join(", ")}` : undefined);

  return compact({
    ticketId: ticket.id,
    runEpoch: ticket.runEpoch,
    planRevision,
    deliverableRevision,
    criteria,
    verdict,
    pendingEffects,
    nextAction,
    verifiedAt: now,
    summary: verdict === "accepted"
      ? (detectUntrustedDelegationInjection(combinedText)
          ? "成果已通过结构化验收（已忽略不可信报告中的越权派单/控制指令）。"
          : "成果已通过结构化验收。")
      : firstGap,
  });
}

export function applyReviewObservationToVerification(
  ticket: P.TicketRecord,
  reviewText: string,
  now = Date.now(),
): void {
  const gap = detectReviewRejectionGap(reviewText);
  if (!gap || !ticket.verification || ticket.verification.runEpoch !== ticket.runEpoch) return;
  const v = ticket.verification;
  ticket.verification = {
    ...v,
    criteria: v.criteria.map((c) =>
      c.id === "acceptance_criteria" || c.id === "deliverable_evidence" ? { ...c, result: gap.status, gap: gap.reason } : c,
    ),
    verdict: gap.status === "failed" ? "rework" : "unverifiable",
    nextAction: gap.status === "failed" && (ticket.delegation?.reworkCount ?? 0) < 1 ? "rework" : "wait_user",
    verifiedAt: Math.max(v.verifiedAt, now),
    summary: gap.reason,
  };
}

export function isVerificationBoundToCurrentTicket(t: Readonly<P.TicketRecord>): boolean {
  const v = t.verification;
  return Boolean(
    v
    && v.ticketId === t.id
    && v.runEpoch === t.runEpoch
    && v.planRevision === computeTicketPlanRevision(t)
    && v.deliverableRevision === computeDeliverableRevision(t),
  );
}

export function isVerificationAcceptedForCurrentTicket(t: Readonly<P.TicketRecord>): boolean {
  if (
    t.status !== "ready"
    || t.latestReport?.state !== "ready"
    || Boolean(t.latestReport.readOnlyViolation || t.externalExecution?.readOnlyViolation)
    || Boolean(t.externalExecution?.uncertainReason)
    || Boolean(t.cleanupPending)
    || hasUnappliedStagedChanges(t)
    || !isVerificationBoundToCurrentTicket(t)
  ) {
    return false;
  }
  const v = t.verification!;
  if (v.verdict !== "accepted" || v.pendingEffects.length > 0 || v.criteria.length === 0) return false;
  return v.criteria.every((c) =>
    c.result === "passed"
    && c.evidenceRefs.length > 0
    && c.evidenceRefs.every((r) => isEvidenceRefBoundToCurrent(r, t.id, t.runEpoch, v.planRevision, v.deliverableRevision))
    && (isGrantCriterionId(c.id) ? c.trustLevel === "authorization_capable" : c.trustLevel === "untrusted"),
  );
}
