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
const ACK_ONLY_DELIVERABLE_RE =
  /^(?:好(?:的|啊|嘞)?|行|可以|收到(?:了)?|明白(?:了)?|知道了|没问题|了解|稍等|稍后再看|晚点再看|先放着|ok(?:ay)?|roger|got it|ack(?:nowledged)?|will do|noted)[!！。.,，\s]*$/iu;
const SKIPPED_TEST_RE =
  /(?:测试|单测|单元测试|集成测试|验证|验收测试|类型检查|构建)\s*(?:尚未|暂未|未|没有|跳过|未曾)\s*(?:运行|执行|跑|验证|检查)|(?:未运行|未执行|尚未运行|暂未运行|跳过(?:了)?)\s*(?:测试|单测|单元测试|集成测试|类型检查|构建)|\b(?:tests?|typecheck|build)\s+(?:were\s+|was\s+|have\s+|has\s+)?(?:not\s+(?:been\s+)?(?:run|executed)|skipped)\b|\bno\s+tests?\s+(?:were\s+)?(?:run|executed)\b/iu;
const HISTORICAL_RESOLVED_RE =
  /(?:之前|此前|原先|原有|历史|上次|旧的?)[^,，。；;!\n]{0,36}?(?:失败|未通过|不通过|报错|问题|缺陷|bug)[^,，。；;!\n]{0,24}?(?:已(?:经)?(?:修复|解决|恢复|通过|排除)|现已(?:修复|解决|通过))|\b(?:previous(?:ly)?|prior|earlier|old)\s+[^.,;\n]{0,44}?\bfailed\b[^.,;\n]{0,32}?\b(?:fixed|resolved|passing)\b/giu;
const UNVERIFIED_CLAIM_RE =
  /(?:无法确认|未能确认|尚未核实|无法核实|不能确认|无法核验)(?:本次|当前|该|这项)?(?:(?:工作|任务|工单|委托|执行|结果|修改|改动|修复|重构|构建|测试|产物|交付)(?:是否)?(?:已经|已)?(?:完成|通过|成功|生效|结束|交付|就绪)|(?:是否)?(?:已经|已)(?:完成|通过|修复|生效|交付)(?:本次|当前|该)?(?:工作|任务|修改|改动)?)|\b(?:cannot|can't|could not|unable to)\s+(?:confirm|verify)\s+(?:that\s+|whether\s+)?(?:the\s+|this\s+)?(?:work|task|execution|result|completion|deliverable|fix|changes?)\b/iu;
const FAILED_TEST_EVIDENCE_RE =
  /\b[1-9]\d*\s+(?:(?:tests?|specs?|suites?|assertions?|cases?|checks?|errors?)\s+)?failed\b|\bTests?:\s*[1-9]\d*\s+failed\b|\bfailed\s*[:=]\s*[1-9]\d*\b|\b[1-9]\d*\s+errors?\b|(?:测试结果|测试执行|验收结果|验证结果)\s*[:：]?\s*(?:失败|未通过|不通过)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|(?:单元测试|集成测试|验收测试|测试套件|类型检查|构建)(?:执行|运行)?(?:失败|未通过|不通过)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|[1-9]\d*\s*(?:个|条|项)?(?:用例|测试|单测|检查)?\s*(?:失败|未通过|不通过)|(?:失败|未通过)\s*[:：]?\s*[1-9]\d*\s*(?:个|条|项)?/iu;
const REVIEW_REJECTION_GAP_RE =
  /(?:缺少|缺失|未提供|没有提供|未附带)(?:必需|必要|相应|实际|有效)?(?:的)?(?:测试|验证|验收)?(?:证据|报告|日志|结果|产物)|(?:测试|验证|验收)(?:证据)?(?:显示)?(?:失败|未通过|不通过)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|(?:无法确认|不能确认)(?:本次|当前|该|任务|工作)?(?:已)?(?:完成|通过|交付)|\b(?:missing|lacks?)\s+(?:required\s+)?(?:test\s+)?evidence\b|\b(?:tests?|verification)\s+failed\b/iu;
const DEFERRED_REVIEW_REPLY_RE =
  /^(?:稍后再看|晚点再看|待会(?:儿)?再看|回头再看|先放着|先收下(?:[，,\s]*(?:稍后|回头|晚点)再看)?|暂不处理|稍后处理|(?:i(?:'ll|\s+will)\s+)?(?:check|review|look(?:\s+at\s+(?:it|this))?)\s+later|will\s+review\s+later)[!！。.,，\s]*$/iu;

const ACCEPTANCE_REQUIRES_TEST_RE =
  /(?:测试(?:报告|通过|结果|输出|证据|用例|全绿)|单测(?:通过|报告|结果|全绿)?|单元测试|集成测试|typecheck|类型检查|\b(?:unit\s+|integration\s+)?tests?\s+(?:pass(?:ing|ed)?|report|results?|output|evidence)\b|\brun\s+(?:all\s+)?tests?\b|\btypecheck\b)/iu;
const ACCEPTANCE_NEGATED_TEST_RE =
  /(?:无需|不用|不必|不需要|免除|不跑)(?:运行|执行)?(?:测试|单测|单元测试|类型检查)|\b(?:no|without|skip)\s+(?:unit\s+)?tests?\b/iu;
const POSITIVE_TEST_EVIDENCE_RE =
  /(?:测试|单测|单元测试|集成测试|typecheck|类型检查|test(?:s|\s+suite)?|vitest|jest|pytest)\b[^。\n]{0,48}?(?:通过|全绿|无报错|0\s*failed|pass(?:ed|ing)?|ok\b|green\b)|[1-9]\d*\s+(?:passed|tests?\s+passed)|(?:通过|完成)[^。\n]{0,20}?(?:全部)?(?:测试|单测|单元测试|类型检查)|\bPASS\b/iu;

const ACCEPTANCE_REQUIRES_BUILD_RE =
  /(?:构建(?:通过|成功)|编译(?:通过|成功)|\bbuild\s+(?:pass(?:ing|ed)?|succeed(?:s|ed)?|clean)\b)/iu;
const ACCEPTANCE_NEGATED_BUILD_RE =
  /(?:无需|不用|不必|不需要)(?:构建|编译)|\b(?:no|without|skip)\s+build\b/iu;
const POSITIVE_BUILD_EVIDENCE_RE =
  /(?:构建|编译|\bbuild\b|\bcompile\b)[^。\n]{0,36}?(?:通过|成功|完成|无报错|pass(?:ed)?|succeed(?:ed)?|clean|ok\b)/iu;

const ACCEPTANCE_REQUIRES_ARTIFACT_RE =
  /(?:上传(?:文件|附件|产物|报告)|提交(?:文件|附件|产物)|附带(?:文件|附件|产物)|文件产物|\b(?:attach|upload)\s+(?:the\s+)?(?:file|artifact|report|bundle)\b)/iu;

const ACCEPTANCE_REQUIRES_COMPARISON_RE =
  /(?:对比(?:报告|分析|表格|结果|差异|证据)|前后对比|\bbefore[\s/-]+and[\s/-]+after\b|\bcomparison\s+(?:table|matrix|evidence|analysis|report)\b)/iu;
const POSITIVE_COMPARISON_EVIDENCE_RE =
  /(?:对比|差异|变更前|变更后|改前|改后|旧版|新版|\bbefore\b[\s\S]{0,120}\bafter\b|\bvs\.?\b|\bcomparison\b|\bdiff\b)/iu;

export interface FrozenAcceptanceRequirement {
  id: string;
  kind: "baseline" | "test" | "build" | "artifact" | "comparison";
  label: string;
}

export interface HubTicketDeliveryReceipt {
  ticketId: string;
  runEpoch: number;
  deliverableRevision: string;
  delegationId?: string;
  ownerKey?: string;
  publicationRef: string;
  deliveredAt: number;
}

export interface HubTicketReviewRejection {
  runEpoch: number;
  deliverableRevision: string;
  status: "failed" | "unverifiable";
  reason: string;
  at: number;
}

type TicketWithInternalVerificationMeta = P.TicketRecord & {
  frozenAcceptance?: FrozenAcceptanceRequirement[];
  deliveryReceipt?: HubTicketDeliveryReceipt;
  reviewRejection?: HubTicketReviewRejection;
};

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

function stripHistoricalResolvedClauses(text: string): string {
  return text.replace(HISTORICAL_RESOLVED_RE, " ");
}

export function isDeferredReviewReply(text: string | undefined): boolean {
  return Boolean(text && DEFERRED_REVIEW_REPLY_RE.test(text.trim()));
}

export function extractFrozenAcceptanceRequirements(acceptance: string | undefined): FrozenAcceptanceRequirement[] {
  const raw = acceptance?.trim();
  if (!raw) return [];
  const reqs: FrozenAcceptanceRequirement[] = [
    { id: "acceptance_criteria", kind: "baseline", label: raw.slice(0, 240) },
  ];
  if (ACCEPTANCE_REQUIRES_TEST_RE.test(raw) && !ACCEPTANCE_NEGATED_TEST_RE.test(raw)) {
    reqs.push({ id: "acceptance:test_evidence", kind: "test", label: "必需提供测试或类型检查通过证据" });
  }
  if (ACCEPTANCE_REQUIRES_BUILD_RE.test(raw) && !ACCEPTANCE_NEGATED_BUILD_RE.test(raw)) {
    reqs.push({ id: "acceptance:build_evidence", kind: "build", label: "必需提供构建或编译通过证据" });
  }
  if (ACCEPTANCE_REQUIRES_ARTIFACT_RE.test(raw)) {
    reqs.push({ id: "acceptance:artifact_evidence", kind: "artifact", label: "必需附带可读文件或附件产物" });
  }
  if (ACCEPTANCE_REQUIRES_COMPARISON_RE.test(raw)) {
    reqs.push({ id: "acceptance:comparison_evidence", kind: "comparison", label: "必需包含对比分析或前后差异证据" });
  }
  return reqs;
}

export function freezeTicketAcceptance(ticket: P.TicketRecord): FrozenAcceptanceRequirement[] {
  const frozen = extractFrozenAcceptanceRequirements(ticket.acceptance);
  if (frozen.length) (ticket as TicketWithInternalVerificationMeta).frozenAcceptance = frozen;
  return frozen;
}

export function readFrozenAcceptanceRequirements(ticket: Readonly<P.TicketRecord>): FrozenAcceptanceRequirement[] {
  const stored = (ticket as Readonly<TicketWithInternalVerificationMeta>).frozenAcceptance;
  if (Array.isArray(stored) && stored.length > 0) return stored;
  return extractFrozenAcceptanceRequirements(ticket.acceptance);
}

export function detectReportVerificationGap(
  text: string | undefined,
): { status: "unverifiable" | "failed"; reason: string } | undefined {
  const clean = text?.trim();
  if (!clean) return undefined;
  const scrubbed = stripHistoricalResolvedClauses(clean);
  if (FAILED_TEST_EVIDENCE_RE.test(scrubbed)) {
    return { status: "failed", reason: "证据显示测试、构建或验证未通过。" };
  }
  if (ACK_ONLY_DELIVERABLE_RE.test(clean)) {
    return { status: "unverifiable", reason: "仅返回简短确认语，缺少可验证的成果证据。" };
  }
  if (SKIPPED_TEST_RE.test(clean)) {
    return { status: "unverifiable", reason: "输出表明测试或验证尚未运行，结果未经核实。" };
  }
  if (UNVERIFIED_CLAIM_RE.test(clean)) {
    return { status: "unverifiable", reason: "输出明确表示结果无法确认或尚未核实。" };
  }
  return undefined;
}

export function detectReviewRejectionGap(
  reviewText: string | undefined,
): { status: "unverifiable" | "failed"; reason: string } | undefined {
  const clean = reviewText?.trim();
  if (!clean || clean === "[COORDINATOR_OK]" || isDeferredReviewReply(clean)) return undefined;
  const scrubbed = stripHistoricalResolvedClauses(clean);
  if (SKIPPED_TEST_RE.test(scrubbed) || UNVERIFIED_CLAIM_RE.test(scrubbed)) {
    return { status: "unverifiable", reason: "主脑复核认定结果无法确认或测试尚未运行。" };
  }
  if (FAILED_TEST_EVIDENCE_RE.test(scrubbed)) {
    return { status: "failed", reason: "主脑复核认定测试、构建或验证未通过。" };
  }
  if (!REVIEW_REJECTION_GAP_RE.test(scrubbed)) return undefined;
  const isFailed = /(?:失败|未通过|不通过)(?!(?:的)?(?:问题|原因|缺陷|根因|bug))|\bfailed\b/iu.test(scrubbed);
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

  const hasNonAckEvidence = Boolean(
    (combinedText && !ACK_ONLY_DELIVERABLE_RE.test(combinedText))
    || report?.attachments?.length
    || report?.overflowAsset
    || stagedDiff?.hasChanges,
  );
  if (unreadableAsset) {
    criteria.push({ id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: `报告引用的产物 ${unreadableAsset} 不可读或已失效。` });
  } else if (report?.state !== "ready" || !hasDeliverableBody || !hasNonAckEvidence || !evidenceRefs.length) {
    criteria.push({ id: "deliverable_evidence", result: "unverifiable", evidenceRefs: [], trustLevel: "untrusted", gap: "缺少可读、可验证的成果证据。" });
  } else {
    const gap = detectReportVerificationGap(combinedText);
    criteria.push(compact({ id: "deliverable_evidence", result: gap ? gap.status : ("passed" as const), evidenceRefs, trustLevel: "untrusted" as const, gap: gap?.reason }));
  }

  const isNonMediaDocAsset = (att: { name?: string; mimeType?: string }) => {
    const mime = (att.mimeType ?? "").toLowerCase();
    return !(mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/"));
  };
  const matchingAssetRefs = (nameRe: RegExp) =>
    (report?.attachments ?? [])
      .filter((att) => isNonMediaDocAsset(att) && nameRe.test(att.name ?? ""))
      .map((att) => ref("asset", att.id));
  const scrubbedCombined = stripHistoricalResolvedClauses(combinedText);
  const hasFailedEvidence = FAILED_TEST_EVIDENCE_RE.test(scrubbedCombined);

  const deliverableCriterion = criteria[criteria.length - 1]!;
  const explicitIds = new Set((input.requiredCriteria ?? []).map((c) => c.id.trim()));
  for (const frozen of readFrozenAcceptanceRequirements(ticket)) {
    if (explicitIds.has(frozen.id)) continue;
    if (deliverableCriterion.result !== "passed") {
      criteria.push(compact({
        id: frozen.id,
        result: deliverableCriterion.result,
        evidenceRefs: [],
        trustLevel: "untrusted" as const,
        gap: deliverableCriterion.gap ?? `冻结验收项（${frozen.label}）未获得有效成果证据。`,
      }));
      continue;
    }
    if (frozen.kind === "test") {
      const testTextOk = !hasFailedEvidence && POSITIVE_TEST_EVIDENCE_RE.test(scrubbedCombined);
      const testAssetRefs = matchingAssetRefs(/(?:test|spec|vitest|jest|pytest|junit|typecheck|check|report|log)/i);
      const refs = [...(testTextOk ? [ref("report")] : []), ...testAssetRefs];
      const hasTestProof = refs.length > 0;
      criteria.push(compact({
        id: frozen.id,
        result: hasTestProof ? ("passed" as const) : ("unverifiable" as const),
        evidenceRefs: hasTestProof ? [ref("criterion", "test_evidence"), ...refs] : [],
        trustLevel: "untrusted" as const,
        gap: hasTestProof ? undefined : "冻结验收条件要求提供测试或类型检查通过证据，但回报中未包含匹配的测试执行结果。",
      }));
    } else if (frozen.kind === "build") {
      const buildTextOk = !hasFailedEvidence && POSITIVE_BUILD_EVIDENCE_RE.test(scrubbedCombined);
      const buildAssetRefs = matchingAssetRefs(/(?:build|compile|tsc|webpack|vite|bundle|log)/i);
      const refs = [...(buildTextOk ? [ref("report")] : []), ...buildAssetRefs];
      const hasBuildProof = refs.length > 0;
      criteria.push(compact({
        id: frozen.id,
        result: hasBuildProof ? ("passed" as const) : ("unverifiable" as const),
        evidenceRefs: hasBuildProof ? [ref("criterion", "build_evidence"), ...refs] : [],
        trustLevel: "untrusted" as const,
        gap: hasBuildProof ? undefined : "冻结验收条件要求构建或编译通过，但回报中缺少匹配的构建验证结果。",
      }));
    } else if (frozen.kind === "artifact") {
      const attRefs = (report?.attachments ?? []).map((a) => ref("asset", a.id));
      const hasArtifact = attRefs.length > 0;
      criteria.push(compact({
        id: frozen.id,
        result: hasArtifact ? ("passed" as const) : ("unverifiable" as const),
        evidenceRefs: hasArtifact ? [ref("criterion", "artifact_evidence"), ...attRefs] : [],
        trustLevel: "untrusted" as const,
        gap: hasArtifact ? undefined : "冻结验收条件要求提交可读文件或附件产物，但回报未附带文件。",
      }));
    } else if (frozen.kind === "comparison") {
      const compTextOk = POSITIVE_COMPARISON_EVIDENCE_RE.test(scrubbedCombined);
      const compAssetRefs = matchingAssetRefs(/(?:diff|compar|before|after|matrix|report|table|csv|patch)/i);
      const refs = [...(compTextOk ? [ref("report")] : []), ...compAssetRefs];
      const hasComp = refs.length > 0;
      criteria.push(compact({
        id: frozen.id,
        result: hasComp ? ("passed" as const) : ("unverifiable" as const),
        evidenceRefs: hasComp ? [ref("criterion", "comparison_evidence"), ...refs] : [],
        trustLevel: "untrusted" as const,
        gap: hasComp ? undefined : "冻结验收条件要求提供对比分析或前后差异证据，但回报中未见匹配的对比依据。",
      }));
    } else {
      criteria.push({
        id: frozen.id,
        result: "passed",
        evidenceRefs: [ref("criterion", "acceptance_criteria"), ...evidenceRefs],
        trustLevel: "untrusted",
      });
    }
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

  const persistedRej = (ticket as Readonly<TicketWithInternalVerificationMeta>).reviewRejection;
  if (persistedRej && persistedRej.runEpoch === ticket.runEpoch) {
    for (let i = 0; i < criteria.length; i++) {
      const c = criteria[i]!;
      if (c.id === "acceptance_criteria" || c.id === "deliverable_evidence" || c.id.startsWith("acceptance:")) {
        criteria[i] = { ...c, result: persistedRej.status, gap: persistedRej.reason };
      }
    }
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
  } else if (criteria.some((c) => c.result === "failed")) {
    verdict = "rework";
    nextAction = (ticket.delegation?.reworkCount ?? 0) >= 1 ? "wait_user" : "rework";
  } else if (criteria.some((c) => c.result === "unverifiable") || !trustIsolated || (allCriteriaPassed && !allEvidenceBound)) {
    verdict = "unverifiable";
    nextAction = ticket.externalExecution?.uncertainReason ? "reconcile" : "wait_user";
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
  (ticket as TicketWithInternalVerificationMeta).reviewRejection = {
    runEpoch: ticket.runEpoch,
    deliverableRevision: v.deliverableRevision,
    status: gap.status,
    reason: gap.reason,
    at: now,
  };
  ticket.verification = {
    ...v,
    criteria: v.criteria.map((c) =>
      c.id === "acceptance_criteria" || c.id === "deliverable_evidence" || c.id.startsWith("acceptance:")
        ? { ...c, result: gap.status, gap: gap.reason }
        : c,
    ),
    verdict: gap.status === "failed" ? "rework" : "unverifiable",
    nextAction: gap.status === "failed" && (ticket.delegation?.reworkCount ?? 0) < 1 ? "rework" : "wait_user",
    verifiedAt: Math.max(v.verifiedAt, now),
    summary: gap.reason,
  };
  clearTicketDeliveryReceipt(ticket);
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

export function readTicketDeliveryReceipt(t: Readonly<P.TicketRecord>): HubTicketDeliveryReceipt | undefined {
  const r = (t as Readonly<TicketWithInternalVerificationMeta>).deliveryReceipt;
  if (!r || typeof r !== "object") return undefined;
  return typeof r.ticketId === "string" && typeof r.runEpoch === "number"
    && typeof r.deliverableRevision === "string" && typeof r.publicationRef === "string"
    ? r
    : undefined;
}

export function clearTicketDeliveryReceipt(t: P.TicketRecord): void {
  delete (t as TicketWithInternalVerificationMeta).deliveryReceipt;
}

export function stripInternalVerificationMeta(t: P.TicketRecord): void {
  delete (t as TicketWithInternalVerificationMeta).deliveryReceipt;
  delete (t as TicketWithInternalVerificationMeta).frozenAcceptance;
  delete (t as TicketWithInternalVerificationMeta).reviewRejection;
}

export function writeTicketDeliveryReceipt(
  t: P.TicketRecord,
  publicationRef: string,
  now = Date.now(),
): HubTicketDeliveryReceipt | undefined {
  const ref = publicationRef.trim();
  if (!ref || !isVerificationAcceptedForCurrentTicket(t)) return undefined;
  const deliverableRevision = computeDeliverableRevision(t);
  const delegationId = t.delegation?.id;
  const ownerKey = t.delegation?.owner ? canonicalFingerprint(t.delegation.owner) : undefined;
  const existing = readTicketDeliveryReceipt(t);
  if (
    existing
    && existing.ticketId === t.id
    && existing.runEpoch === t.runEpoch
    && existing.deliverableRevision === deliverableRevision
    && existing.delegationId === delegationId
    && existing.ownerKey === ownerKey
  ) {
    return existing;
  }
  const receipt: HubTicketDeliveryReceipt = compact({
    ticketId: t.id,
    runEpoch: t.runEpoch,
    deliverableRevision,
    delegationId,
    ownerKey,
    publicationRef: ref,
    deliveredAt: now,
  });
  (t as TicketWithInternalVerificationMeta).deliveryReceipt = receipt;
  t.updatedAt = Math.max(t.updatedAt, now);
  return receipt;
}

export function isTicketDeliverablePublished(t: Readonly<P.TicketRecord>): boolean {
  if (!isVerificationAcceptedForCurrentTicket(t)) return false;
  const r = readTicketDeliveryReceipt(t);
  const ownerKey = t.delegation?.owner ? canonicalFingerprint(t.delegation.owner) : undefined;
  return Boolean(
    r
    && r.ticketId === t.id
    && r.runEpoch === t.runEpoch
    && r.deliverableRevision === computeDeliverableRevision(t)
    && r.delegationId === t.delegation?.id
    && r.ownerKey === ownerKey
    && r.publicationRef.trim().length > 0,
  );
}

const DELIVER_STOPWORDS = new Set([
  "已经", "完成", "结果", "通过", "可以", "一下", "刚才", "现在", "今天", "明天", "昨天", "好的", "收到", "问题", "处理", "继续", "我们", "你们", "他们", "这个", "那个", "关于", "目前", "全部",
  "the", "and", "for", "with", "this", "that", "from", "have", "done", "result", "task", "check", "today",
]);

function extractSubstantiveTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9_-]{3,}|[\u4e00-\u9fff]{2,}/gu)) {
    const raw = m[0]!;
    if (/^[a-z0-9_-]+$/.test(raw)) {
      if (!DELIVER_STOPWORDS.has(raw)) tokens.add(raw);
    } else {
      for (let i = 0; i <= raw.length - 2; i++) {
        const bg = raw.slice(i, i + 2);
        if (!DELIVER_STOPWORDS.has(bg)) tokens.add(bg);
      }
    }
  }
  return tokens;
}

export function doesReplyReferenceTicket(replyText: string | undefined, t: Readonly<P.TicketRecord>): boolean {
  const text = replyText?.trim();
  if (!text) return false;
  if (text.includes(t.id) || (t.title.trim().length >= 2 && text.includes(t.title.trim()))) return true;
  const ticketSource = [t.title, t.latestReport?.summary, t.latestReport?.deliverable].filter(Boolean).join(" ");
  const ticketTokens = extractSubstantiveTokens(ticketSource);
  if (!ticketTokens.size) return false;
  let hits = 0;
  for (const tok of extractSubstantiveTokens(text)) {
    if (ticketTokens.has(tok) && ++hits >= 2) return true;
  }
  return false;
}
