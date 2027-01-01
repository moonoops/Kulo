import type { ChatAttachment, EnvNodeDescriptor, RoleThinkingEffort, SlotSummary } from "./domain.js";

// --- Execution Trust Mode ---

export type ExecutionTrustMode = "trusted" | "sandboxed";
export const NEW_INSTALL_EXECUTION_TRUST_MODE: ExecutionTrustMode = "trusted";
export const LEGACY_MIGRATION_EXECUTION_TRUST_MODE: ExecutionTrustMode = "sandboxed";
export const TRUSTED_HOST_EXECUTION_CAPABILITY = "trusted-host-v1" as const;
export const MANAGED_FILE_WRITE_PROTECTION = "managed-file-write-protection-v1" as const;

export const isExecutionTrustMode = (value: unknown): value is ExecutionTrustMode => value === "trusted" || value === "sandboxed";
export const parseExecutionTrustMode = (value: unknown): ExecutionTrustMode | undefined => (isExecutionTrustMode(value) ? value : undefined);

export function stricterExecutionTrustMode(a: ExecutionTrustMode | undefined, b: ExecutionTrustMode | undefined): ExecutionTrustMode {
  if (a === "sandboxed" || b === "sandboxed") return "sandboxed";
  if (a === "trusted" || b === "trusted") return "trusted";
  return LEGACY_MIGRATION_EXECUTION_TRUST_MODE;
}

export const hasWorkerBasicOrFullIsolationCaps = (caps: readonly string[]) =>
  !caps.includes("worker-isolation-unavailable") && (caps.includes("worker-isolation") || caps.includes("worker-isolation-basic"));
export const hasWorkerStrictNetworkIsolationCaps = (caps: readonly string[]) =>
  !caps.includes("worker-isolation-unavailable") && caps.includes("worker-isolation");
export const hasTrustedHostExecutionCapability = (caps: readonly string[]) => caps.includes(TRUSTED_HOST_EXECUTION_CAPABILITY);

export interface WorkerEnvReadinessOptions { isLocal?: boolean; requireStrictNetwork?: boolean; requireOsIsolation?: boolean }
export interface EffectiveExecutionModeInput extends WorkerEnvReadinessOptions {
  hubTrustMode: ExecutionTrustMode;
  descriptor?: Pick<EnvNodeDescriptor, "executionKind" | "capabilities">;
}

export function isWorkerEnvReady(
  descriptor: Pick<EnvNodeDescriptor, "executionKind" | "capabilities"> | undefined,
  trustMode: ExecutionTrustMode,
  options?: WorkerEnvReadinessOptions,
): boolean {
  if (!descriptor || descriptor.executionKind === "native-device") return false;
  const caps = descriptor.capabilities;
  if (options?.requireStrictNetwork) return hasWorkerStrictNetworkIsolationCaps(caps);
  if (trustMode === "sandboxed" || options?.requireOsIsolation) return hasWorkerBasicOrFullIsolationCaps(caps);
  return Boolean(options?.isLocal || hasTrustedHostExecutionCapability(caps) || hasWorkerBasicOrFullIsolationCaps(caps));
}

export function resolveEffectiveExecutionMode(input: EffectiveExecutionModeInput): ExecutionTrustMode {
  if (input.hubTrustMode === "sandboxed" || input.requireOsIsolation || input.requireStrictNetwork) return "sandboxed";
  if (input.isLocal) return "trusted";
  return input.descriptor && hasTrustedHostExecutionCapability(input.descriptor.capabilities) ? "trusted" : "sandboxed";
}

// --- Projects & Wait Options ---

export const WORKSPACE_CHECKPOINT_CAPABILITY = "workspace-checkpoint-v1";
export interface WorkspaceRestored {
  kind: "workspace_restored"; checkpointId: string; workspaceEpoch: number;
  changedFiles: number; previousVerificationInvalidated: true;
}
export interface WorkspaceWriter {
  requestId: string; workspaceEpoch: number; parentRequestId?: string;
  conversationId?: number; ticketId?: string; runEpoch?: number;
}
export interface WorkspaceCheckpoint extends WorkspaceWriter {
  checkpointId: string; createdAt: number; state: "open" | "sealed" | "undo" | "unavailable";
  coverage: "complete" | "partial"; excludedCount: number; mixed?: true;
}
export interface CheckpointScope {
  projectId: string; directoryId: string; grantRevision: number; workspaceDir: string; workspaceEpoch: number;
}
export type WorkspaceCheckpointRequest = CheckpointScope & (
  | ({ action: "checkpoint_begin" } & WorkspaceWriter)
  | { action: "checkpoint_seal"; requestId: string }
  | { action: "checkpoint_list" }
  | { action: "checkpoint_preview"; checkpointId: string; throughId?: string }
  | { action: "checkpoint_restore"; checkpointId: string; throughId?: string; expectedDigest: string }
);
export interface WorkspaceCheckpointResult {
  directoryId: string; grantRevision: number; workspaceEpoch: number; restored?: WorkspaceRestored;
  code?: "checkpoint_unsupported_non_git" | "checkpoint_unsupported_git" | "checkpoint_conflict" | "checkpoint_partial" | "checkpoint_mixed" | "checkpoint_busy";
  checkpoints?: WorkspaceCheckpoint[]; checkpoint?: WorkspaceCheckpoint; undoId?: string;
  changes?: { path: string; action: "create" | "replace" | "remove" | "skip" }[];
  conflicts?: string[]; digest?: string;
}
export interface ProjectRecord {
  workspaceEpoch?: number; workspaceRestored?: WorkspaceRestored;
  /** A restored directory must be approved by the owner before it can be used again. */
  requiresAuthorization?: true;
  /** A strict request must never be silently treated as an ordinary directory grant. */
  dataPolicy?: "device_only";
  id: string; name: string; deviceId: string; workspaceDir: string; directoryId: string;
  revision: number; grantRevision: number; notes: string; scratchRoot?: string; platform?: string;
  createdAt: number; updatedAt: number; deletedAt?: number; deletionId?: string;
}
export interface ProjectView extends ProjectRecord { availability: "ready" | "offline" | "unavailable"; deviceName: string; error?: string }
export interface CreateProjectInput { commandId: string; name: string; deviceId: string; workspaceDir: string; createDirectory?: boolean; dataPolicy?: ProjectRecord["dataPolicy"] }
export interface ProjectDirectoryEntry { name: string; path: string }
export interface ProjectDirectoryListing { deviceId: string; path: string; parentPath: string | null; entries: ProjectDirectoryEntry[] }
export interface ProjectDirectoryGrant { projectId: string; workspaceDir: string; directoryId: string; revision: number; scratchRoot?: string; platform?: string }

export type TicketWaitOptionAction = "reply" | "stop";
export interface TicketWaitOption { id: string; label: string; tone?: "primary" | "secondary" | "danger"; value?: string; action?: TicketWaitOptionAction }
export interface TicketWait {
  reason: "user" | "env" | "time" | "external" | "project" | "connection" | "coordinator" | "quota" | "members";
  since: number; until?: number; detail?: string; externalJobIds?: string[]; waitToken?: string;
  options?: TicketWaitOption[]; cardId?: string; requestId?: string; connectionRequestEpoch?: number;
}
export interface StagedWorkspacePrepareResult { stagedCwd: string; reused: boolean; warnings?: string[] }

export type ProjectEnvRequest =
  | WorkspaceCheckpointRequest
  | { action: "list"; path?: string }
  | { action: "authorize"; projectId: string; path: string; create?: boolean; operationId: string; revision?: number }
  | { action: "revoke"; projectId: string }
  | { action: "cleanup"; workspaceDir: string; scratchDir?: string; executionKey?: string }
  | { action: "staged_prepare"; taskId: string; projectId: string; sourceDir: string; directoryId?: string; grantRevision?: number; fresh?: boolean }
  | { action: "staged_diff"; taskId: string; filePath?: string }
  | { action: "staged_apply"; taskId: string; projectId: string; directoryId?: string; grantRevision?: number; paths?: string[]; allowConflicts?: boolean; expectedDigest?: string }
  | { action: "staged_discard"; taskId: string; projectId?: string };

// --- Subagents & Task Boards ---

export interface SubagentRecord {
  id: string; name: string; role: string; roleLabel: string; ticketId: string;
  parentConversationId: number; conversationId: number; readOnly: boolean; runs: number;
  createdAt: number; updatedAt: number; lastSummary?: string; narrowedScope?: string;
  state?: "queued" | "running" | "waiting" | "ready" | "failed" | "stopped"; invocationId?: string;
}
export interface OverflowReportAsset { id: string; name: string; size: number; totalChars: number }
export interface SubagentCardView {
  id: string; name: string; role: string; roleLabel: string; readOnly: boolean;
  runs: number; state: NonNullable<SubagentRecord["state"]>; lastSummary?: string; updatedAt: number;
}
export interface TicketSubagentSummary { running: number; total: number; revision: number }
export type TaskBoardStatus = "active" | "archived";
export type TaskBoardEntryKind = "verified" | "decision" | "constraint" | "handoff" | "correction";
export interface TaskBoardEntry {
  seq: number; kind: TaskBoardEntryKind; note: string; ticketId?: string; role?: string;
  mergedPaths?: string[]; stagedPaths?: string[]; artifactRefs?: string[]; supersededBySeq?: number; at: number;
}
export interface TaskBoardRecord {
  id: string; title: string; goal: string; status: TaskBoardStatus; projectId?: string;
  /** Directory grant at creation or explicit project attachment. */
  projectScope?: string;
  originTopicId: string; originConversationId: number; keywords: string[]; ticketIds: string[];
  entries: TaskBoardEntry[]; nextEntrySeq: number; createdAt: number; updatedAt: number; lastEntryAt: number; archivedAt?: number;
}
export interface TaskBoardSearchMatch {
  id: string; title: string; goal: string; status: TaskBoardStatus; projectId?: string;
  ticketCount: number; latestNote?: string; lastEntryAt: number;
}

// --- Tickets & Board Delta ---

export type TicketStatus = "queued" | "running" | "pausing" | "waiting" | "blocked" | "ready" | "failed" | "stopped" | "closed";
export type TicketClosureKind = "obsolete" | "superseded";
export type WorkerReportState = "progress" | "blocked" | "ready" | "failed";
export type TicketEnvBinding =
  | "project" | "workspace_dir" | "topic_target" | "message_target" | "message_named"
  | "agent_bound" | "sender_local" | "hub_local" | "pool_fallback";
export type DispatchTargetScope = "hub_local" | "sender_device";
export type TicketQuotaPauseKind = "provider_quota" | "external_quota" | "rate_limit_exhausted";
export type TicketRunHealthStuckKind = "doom_loop" | "judge_stuck";

export interface WorkerReportRecord {
  state: WorkerReportState; summary: string; deliverable?: string; attachments?: ChatAttachment[];
  /** Only member-selected public material. Original bytes stay in the upload store. */
  publicSubmission?: { text?: string; files: { id: string; digest: string; caption?: string }[] };
  overflowAsset?: OverflowReportAsset; readOnlyViolation?: import("./external-agents.js").ReadOnlyViolationSummary;
  question?: string; options?: string[];
  proposedFacts?: Array<{ title?: string; content: string; category?: string }>;
  at: number;
}
export interface TicketClosureRecord { kind: TicketClosureKind; reason: string; replacementTicketId?: string; at: number }
export interface TicketRecoveryRecord {
  state: "recovering" | "exhausted"; attempts: number; startedAt: number; deadlineAt: number;
  nextAttemptAt?: number; lastError?: string; notifiedAt?: number; rootTicketId?: string;
}
export interface TicketSchedule {
  /** Set by the Hub when the original request included a timed alert. */
  reminder?: true;
  executeAt: number; repeatEverySeconds?: number; nextRunAt: number | null; deletedAt?: number;
  /** Original occurrence of a single moved execution. */
  onceFor?: number;
  plan?: import("./ongoing-tasks.js").OngoingPlanControl;
}
export interface TicketWorkspaceStaging {
  mode: import("./external-agents.js").ExternalWorkspaceMode; stagedCwd?: string;
  stagedDiff?: import("./external-agents.js").StagedWorkspaceDiffSummary;
  appliedAt?: number; appliedDigest?: string; discardedAt?: number; warnings?: string[];
}
export interface TicketOutwardAction { runEpoch: number; kind: "connection" | "media" | "voice" | "shell" | "host_action" | "external_bash"; label: string; at: number }
export interface TicketQuotaPause {
  kind: TicketQuotaPauseKind; provider?: string; modelId?: string; externalClientId?: string;
  errorMessage: string; pausedAt: number; resetsAt?: number;
}
export interface TicketRunHealthStuck { kind: TicketRunHealthStuckKind; reason: string; at: number }
export interface TicketModelEscalation {
  runEpoch: number; activatedAtTurn: number;
  escalatedModel: { provider?: string; modelId: string; thinkingLevel?: RoleThinkingEffort };
  reason: string;
}
export interface TicketResumeOverrideRequest { commandId?: string; provider?: string; modelId?: string; thinkingLevel?: RoleThinkingEffort; note?: string }
export interface TicketResumeOverrideResponse { ticket: TicketCardView; resumed: boolean; warning?: string }

export type VerificationEvidenceTrust = "authorization_capable" | "untrusted";
export type VerificationCriterionStatus = "passed" | "failed" | "pending" | "unverifiable";
export type VerificationVerdict = "accepted" | "rework" | "partial" | "blocked" | "unverifiable";
export type VerificationNextAction = "advance" | "rework" | "wait_user" | "reconcile" | "stop";
export interface VerificationCriterionResult {
  id: string; result: VerificationCriterionStatus; evidenceRefs: string[];
  trustLevel: VerificationEvidenceTrust; gap?: string;
}
export interface VerificationReceipt {
  ticketId: string; runEpoch: number; planRevision: number; deliverableRevision: string;
  criteria: VerificationCriterionResult[]; verdict: VerificationVerdict;
  pendingEffects: string[]; nextAction: VerificationNextAction; verifiedAt: number; summary?: string;
}

export interface TicketHandoffView {
  stagedDraft?: boolean;
  stage: "queued" | "running" | "verifying" | "needs_input" | "needs_permission" | "reviewing"
    | "staged" | "applied" | "delivered" | "failed" | "stopping" | "stopped";
  runEpoch: number; executor?: string; confirmedModelId?: string; owner?: string; reworkCount: number;
  evidence: "unverified" | "reported" | "reviewed";
  verificationVerdict?: VerificationVerdict;
  actions: Array<"inspect" | "steer" | "stop" | "answer" | "authorize" | "diff" | "apply" | "discard" | "open_origin">;
}

/** Private delegation snapshot. Never send the owner identity or account evidence to clients. */
export interface TicketDelegation {
  /** Opaque context grant at dispatch. Legacy tickets have no epoch. */
  authorityEpoch?: string;
  id: string; fingerprint: string; rootTicketId: string; mode: "standard" | "advanced"; reworkCount: number;
  owner: {
    provider: string; modelId?: string; clientId?: string; envId?: string; version?: string;
    accountRef?: string; clientKey?: string; sessionKey?: string;
  };
  executor: { clientId?: string; envId: string; role: string; modelId?: string; accountRef?: string; bindingKey: string };
  admission?: { runEpoch: number; runId: string; sentAt: number; acceptedAt?: number };
  review?: { runEpoch: number; at: number };
}

/** Private to the Hub. The source chat owns authorization, not child delivery. */
export type ExecutionRoute = {
  version: 1; kind: "own"; sourceEntryIds: number[]; revision: number;
  /** Last same-owner correction, independent of the run's mixed system/resume text. Hub only. */
  amendment?: { revision: number; conversationId: number; text: string; sourceEntryId?: number };
  requiredMemberIds: string[]; excludedMemberIds?: string[]; selfOnly?: boolean;
  sequential?: boolean; waitForMembers?: boolean; reviewIds?: string[];
  notices?: Partial<Record<"dispatch" | "review", { operation: string; revision: number; at: number; entryId: number; text: string }>>;
  /** A named member handles the device or project. The coordinator is read-only. */
  assignmentScope?: { readOnly: boolean; androidDeviceIds?: string[] };
} | {
  version: 1; kind: "assignment"; parentId: string; parentEpoch: number; revision: number;
  delivery?: "on_ready" | "on_accept";
  destination?: { groupCid: number; sourceEntryId: number; projectScope: string | null; audience: string };
  publication?: { key: string; entryId: number; publishedAt: number; digest: string };
  deliveryError?: string;
  /** Retain the grants of previously published originals across member revisions. */
  postedFiles?: { id: string; digest: string; entryId: number }[];
  receipt?: { runEpoch: number; key: string; receivedAt: number; deliveredAt?: number };
  /** Selected upstream outputs only. A reference locates bytes, never grants upload access. */
  inputs?: Array<{ ref: string; taskId: string; runEpoch: number; key: string } &
    ({ assetId: string; field?: never } | { field: "deliverable"; assetId?: never })>;
  inspected?: { runEpoch: number; key: string };
  accepted?: { runEpoch: number; key: string; at: number; feedback: string };
  history?: { runEpoch: number; key: string; at: number; feedback: string; evidence?: string; outcome: "revise" | "accept" }[];
};

/** Hub-only references. No history text, search terms or origin credentials. */
export interface ExecutionContextGrant {
  records: string[]; shared: string[];
  history?: { cid: number; entryId: number; revision: number; scope: string | null; policy: string }[];
}

export interface TicketRecord {
  /** The coordinator was retired because all its assignments were cancelled. */
  ownerStoppedByMembers?: { runEpoch: number; at: number };
  /** Durable user decision for the run *before* stop advanced its epoch. Hub only. */
  userStop?: { actor: "user"; reason: "user_requested"; at: number; runEpoch: number; commandId?: string; ownerNotifiedAt?: number };
  executionRoute?: ExecutionRoute;
  /** Dynamic reads cannot mutate the immutable executor binding. */
  executionContextGrant?: ExecutionContextGrant;
  workspaceEpoch?: number; checkpointParentRequestId?: string; trustedWorkspaceWrite?: true;
  /** Independent of the payload so a damaged member ticket can never be interpreted as a legacy role. */
  executionVersion?: "member-v1" | "member-v2";
  memberUpdates?: string[];
  /** Hub-only. Member identity and authorized context frozen at admission, never a role lookup. */
  memberExecution?: {
    version: 1; memberId: string; name: string; authorId: string; assistant: import("./domain.js").TopicAssistant;
    /** The executor and the member speaking on delivery can have different group settings. */
    thinkingLevelOverride?: import("./domain.js").ThinkingEffort;
    authorThinkingLevelOverride?: import("./domain.js").ThinkingEffort;
    thinkingLevelLabel?: string;
    authorThinkingLevelLabel?: string;
    instructions: string; mode: "self" | "delegated"; scope: "private" | "topic" | "item";
    groupVoice?: true;
    previewOnly?: true;
    sourceEntryId?: number; ruleVersions?: number[]; grantKey: string;
    steps?: string[]; prerequisites?: { ticketId: string; runEpoch: number; key: string }[];
    memoryGrant?: ExecutionContextGrant;
  };
  handoff?: TicketHandoffView; verification?: VerificationReceipt; delegation?: TicketDelegation; relayAssistant?: import("./domain.js").TopicAssistant;
  id: string; commandId: string; title: string; userSummary?: string; goal: string; scope: string;
  acceptance?: string; assignment?: string; contextSummary?: string; inputAttachmentIds?: string[];
  role: string; providerOverride?: string; modelOverride?: string; thinkingOverride?: RoleThinkingEffort;
  modelEscalation?: TicketModelEscalation; quotaPause?: TicketQuotaPause; runHealthStuck?: TicketRunHealthStuck;
  status: TicketStatus; envId: string; envBinding?: TicketEnvBinding; deviceStateTouched?: boolean;
  senderSource?: { deviceId: string; name: string };
  executionDomain?: "computer" | "android"; androidDeviceIds?: string[]; workspaceDir: string; scratchDir?: string;
  readOnly?: boolean; workerConversationId: number; workspaceStaging?: TicketWorkspaceStaging;
  /** Hub only. A declined application leaves the isolated copy intact. */
  stagedReview?: { runEpoch: number; digest: string; requestId: string; declinedAt?: number };
  externalExecution?: import("./external-agents.js").ExternalTicketExecution;
  agentAssignment?: import("./external-agents.js").AgentAssignment;
  parentTicketId?: string; activeTaskId?: number; runEpoch: number;
  /** First observed execution start. Unlike startedRunningAt, retained across waits and completion. */
  firstStartedAt?: number;
  createdAt: number; updatedAt: number; startedRunningAt?: number; accumulatedRunningMs?: number; completedAt?: number; stoppedAt?: number;
  latestReport?: WorkerReportRecord; stoppedReason?: string; closure?: TicketClosureRecord;
  recovery?: TicketRecoveryRecord; autoRecoverySuppressed?: boolean; outwardActions?: TicketOutwardAction[];
  supersedes?: string[]; originTopicId?: string; originConversationId?: number; finalRelayPending?: boolean;
  /** Explicit user follow-up, not a proactive worker notification. */
  requestedReplyEpoch?: number;
  finalRelay?: {
    runEpoch: number; taskId: number; key: string; state: "pending" | "inline" | "submitted" | "withheld";
    /** Fixed arrival cut-off, retained across task sleeps and Hub restarts. */
    batchUntil?: number;
    pendingCitations?: { sources: import("./search.js").WebSource[]; searchSuggestions: string[] };
    combined?: { ticketId: string; runEpoch?: number; deliverableRevision?: string; key: string }[];
    combinedPrimary?: { ticketId: string; runEpoch: number; requestId: string };
    fallbackConversationId?: number;
    readKey?: string; viewKey?: string;
  };
  relayOwnerKey?: string; originProjectId?: string | null;
  projectId?: string; projectRevision?: number; directoryId?: string; grantRevision?: number;
  waiting?: TicketWait; queuedAt?: number; cleanupPending?: boolean; resumePrompt?: string;
  wakePending?: boolean; resumeAttachmentIds?: string[]; connectionIds?: string[];
  connectionRevisions?: Record<string, number>; schedule?: TicketSchedule;
  deliveryClaim?: "inline_waiting" | "claimed_inline" | "escalated";
  inlineResult?: {
    state: WorkerReportRecord["state"]; summary: string; deliverable?: string | null;
    sources?: import("./search.js").WebSource[];
    stagedDiff?: import("./external-agents.js").StagedWorkspaceDiffSummary;
    stagedAssets?: Array<{ id: string; name: string; mimeType: string }>;
  };
  boardId?: string; reviewTicketId?: string; reviewSourceKey?: string;
  collabDepth?: number; collabAncestors?: string[]; collabMode?: "sync_wait" | "async_report";
}

export type TicketResultReview = { state: "unread" | "read"; key: string } | { state: "stopped" | "unavailable" };
/** Public chat identity and the precise run shown by a work indicator. */
export interface ChatWork {
  stopBlocked?: "delegating";
  topicId: string; conversationId: number; memberId: string; runEpoch: number; startedAt: number;
}
export interface TicketCardView {
  chatWork?: ChatWork;
  quietWarning?: string;
  handoff?: TicketHandoffView;
  verificationVerdict?: VerificationVerdict;
  resultReview?: TicketResultReview;
  resultDelivery?: "pending" | "withheld" | "submitted" | "inline";
  externalAgentKind?: import("./external-agents.js").ExternalAgentKind;
  externalClientId?: string; externalModelId?: string; requestedModelId?: string;
  providerOverride?: string; modelOverride?: string; thinkingOverride?: RoleThinkingEffort;
  modelEscalation?: TicketModelEscalation; quotaPause?: TicketQuotaPause; runHealthStuck?: TicketRunHealthStuck;
  pendingWorkspaceApply?: boolean; stagedDraft?: boolean; subagentSummary?: TicketSubagentSummary;
  boardId?: string; reviewTicketId?: string;
  id: string; title: string; userSummary?: string; role: string; roleLabel: string; status: TicketStatus;
  envId: string; executionDomain?: "computer" | "android"; androidDeviceIds?: string[]; workspaceDir: string;
  createdAt: number; updatedAt: number; startedRunningAt?: number; accumulatedRunningMs?: number; completedAt?: number; stoppedAt?: number;
  queuedAt?: number; latestReport?: WorkerReportRecord; stoppedReason?: string; closure?: TicketClosureRecord;
  recovery?: TicketRecoveryRecord; supersedes?: string[]; originTopicId?: string; projectId?: string;
  waiting?: TicketWait; pendingExternalPermission?: { count: number; awaitingUser?: boolean; title?: string }; cleanupPending?: boolean; schedule?: TicketSchedule;
}

export interface TicketBoardDelta {
  previousRevision: number; ticketRevision: number; upsert: TicketCardView[]; removed: string[]; slots: SlotSummary;
}

export function compareTicketCards(a: TicketCardView, b: TicketCardView): number {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Merge by snapshot order, retaining references and relative order for unchanged cards. */
export function applyTicketBoardDelta(current: TicketCardView[], delta: TicketBoardDelta): TicketCardView[] {
  if (!delta.upsert.length && !delta.removed.length) return current;
  const replaced = new Set([...delta.removed, ...delta.upsert.map((t) => t.id)]);
  const updated = [...delta.upsert].sort(compareTicketCards);
  const result: TicketCardView[] = [];
  let next = 0;
  for (const card of current) {
    if (replaced.has(card.id)) continue;
    while (next < updated.length && compareTicketCards(updated[next]!, card) < 0) result.push(updated[next++]!);
    result.push(card);
  }
  while (next < updated.length) result.push(updated[next++]!);
  return result;
}
