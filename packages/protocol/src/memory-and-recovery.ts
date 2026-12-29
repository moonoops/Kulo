// --- Built-in Memory ---

export type BuiltinMemoryScopeKind = "global" | "project" | "topic";
export type BuiltinMemorySource = "flush" | "tool" | "worklog" | "external_report" | "sleep";
export type BuiltinMemoryEvidenceLevel = "user_decision" | "assistant_proposal" | "external_reference" | "ticket_outcome";
export type BuiltinMemoryCategory = "commitment" | "decision" | "fact" | "worklog";
export type BuiltinMemoryStatus = "active" | "resolved" | "superseded";
export type BuiltinMemoryDurability = "permanent" | "temporary";
export type ActiveMemoryMode = "none" | "builtin";
export type ExternalMemoryMode = "builtin";

export interface BuiltinMemoryStateView {
  enabled: boolean; revision: number; clearTargetEpoch: number; appliedClearEpoch: number;
  engineEpoch: number; clearedAt: number | null;
  blocked?: boolean; replicaClearConfirmed?: boolean; replicaPaused?: boolean;
}
export interface BuiltinMemoryEnabledRequest { enabled: boolean; expectedRevision: number }
export interface BuiltinMemoryClearRequest { confirm: true; expectedEpoch: number; operationId: string }
export interface SummaryTopicOption {
  topicId: string; title: string; projectName?: string; archived: boolean; included: boolean; revision: string;
}
export interface SummaryRebuildRequest {
  topicId: string; expectedRevision: string; confirm: true; action: "rebuild" | "remove";
}
export interface SummaryRebuildResult { included: boolean; count: number }
export interface BuiltinMemoryClusterMeta { clearTargetEpoch: number; appliedClearEpoch: number; lastAppliedSeq: number }

// --- Release Recovery ---

export type RecoveryReleaseKind = "official" | "custom";
export interface RecoveryFileEntry { path: string; kind: "file" | "symlink"; size: number; sha256: string; executable?: boolean; target?: string }

interface RecoveryManifestLineage { sourceCommit?: string; sourceTreeHash?: string; baseReleaseId?: string; customizationRevision?: string }
interface RecoveryRuntimeSpec {
  platform: string; arch: string; nodeMajor: number; shellVersion: string; protocolVersion: number;
  dataVersion: number; minDataVersion: number; maxDataVersion: number; storageFormat?: "protected-sqlite-v1";
  runtimeEntry: string; webDir: string; checks: string[];
}
export interface RecoveryReleaseManifest extends RecoveryManifestLineage, RecoveryRuntimeSpec {
  formatVersion: 1; id: string; version: string; kind: RecoveryReleaseKind; files: RecoveryFileEntry[]; artifactHash: string;
}
export interface RecoveryManifestOptions extends RecoveryManifestLineage, Partial<RecoveryRuntimeSpec> {
  version: string; kind: RecoveryReleaseKind;
}
export interface RecoveryReleaseIdentity extends Omit<RecoveryReleaseManifest, "files"> {
  entryFiles: RecoveryFileEntry[]; inventoryHash: string; fileCount: number; totalBytes: number;
}
export interface RecoveryReleaseRecord {
  id: string; root: string; manifest: RecoveryReleaseIdentity; managed: boolean; registeredAt: number;
  status: "baseline" | "staged" | "ready" | "failed"; bytes: number; startupInterruptions?: number;
  /** Removed by an explicit rollback. Kept for manual selection, excluded from automatic recovery. */
  withdrawnAt?: number;
}
export interface RecoveryLaunch {
  attemptId: string; releaseId: string; root: string; manifest: RecoveryReleaseIdentity;
  previousReleaseId?: string; recovered: boolean;
}
export interface RecoverySession { attemptId: string; releaseId: string; pid: number; childPids: number[]; startedAt: number; readyAt?: number }
export interface RecoveryTransaction {
  id: string; from?: string; target: string; phase: "prepared" | "activating" | "committed" | "reverted";
  startedAt: number; finishedAt?: number; error?: string;
}
/** Only the on-disk format declaration. It cannot prove that a backup or a database is healthy. */
export interface RecoveryDataFormat {
  status: "uninitialized" | "matched" | "missing" | "invalid" | "incompatible";
  hostVersion: number;
  diskVersion?: number;
}
export interface RecoveryInspection {
  dataFormat: RecoveryDataFormat;
  formatVersion: 1; initialized: boolean; current: RecoveryReleaseRecord | null; pending: RecoveryReleaseRecord | null;
  baseline: RecoveryReleaseRecord | null; history: RecoveryReleaseRecord[]; releases: RecoveryReleaseRecord[];
  session: RecoverySession | null; transaction: RecoveryTransaction | null; warnings: string[];
  /** Last recorded bundle swap. Runtime inventories are observations, never authority to update. */
  lastDesktopReplacement?: { at: number; previous: string; target: string };
  protectedReleaseIds: string[]; storage: { managedBytes: number; budgetBytes: number };
}
