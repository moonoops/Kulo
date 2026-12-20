import type { HindsightProbeResult, KuloSettingsView, PublicMemoryConfig } from "./domain.js";

// --- External Memory Service (Hindsight) ---

export type HindsightAccessMode = "kulo" | "scoped" | "private-only";
export type HindsightModelProvider = "kulo" | "openai" | "anthropic" | "gemini" | "groq" | "ollama";
export type HindsightEmbeddingsProvider = "onnx" | "openai" | "google" | "cohere" | "tei";
export type HindsightRerankerProvider = "onnx" | "rrf" | "cohere" | "siliconflow" | "alibaba" | "zeroentropy" | "tei";

export interface HindsightServiceModel { provider: HindsightModelProvider; model: string; baseUrl?: string; connectionId?: string }
export interface HindsightEmbeddingsModel { provider: HindsightEmbeddingsProvider; model?: string; baseUrl?: string; connectionId?: string; dimensions?: number }
export interface HindsightRerankerModel { provider: HindsightRerankerProvider; model?: string; baseUrl?: string; connectionId?: string }

export type MemoryServiceOperation = "deploy" | "configure" | "connect" | "disconnect" | "uninstall" | "check";
export type MemoryServiceJobStatus = "awaiting-input" | "awaiting-confirmation" | "running" | "succeeded" | "failed" | "rejected";
export type MemoryServiceSecretField = "modelApiKey" | "embeddingsApiKey" | "rerankerApiKey" | "routerApiKey" | "workerApiKey" | "sharedReadApiKey";

export interface MemoryServiceConnection { endpoint: string; endpoints?: string[]; accessMode: HindsightAccessMode; banks: { private: string; shared: string } }
export interface MemoryConnectionUpdateRequest {
  expectedRevision: number; enabled: boolean; connection: MemoryServiceConnection;
  routerApiKey?: string; workerApiKey?: string; sharedReadApiKey?: string;
  clearRouterApiKey?: boolean; clearWorkerApiKey?: boolean; clearSharedReadApiKey?: boolean; caCertPem?: string;
}
export interface MemoryConnectionUpdateResult { settings: KuloSettingsView; service: MemoryServiceSnapshot; probe?: HindsightProbeResult }

interface MemoryServiceTargets {
  model?: HindsightServiceModel; embeddings?: HindsightEmbeddingsModel; reranker?: HindsightRerankerModel;
  connection?: MemoryServiceConnection; deleteData?: boolean;
}
export interface MemoryServicePrepareRequest extends MemoryServiceTargets {
  commandId: string; clientId: string; expectedRevision: number; operation: MemoryServiceOperation;
}
export interface MemoryServiceJob extends MemoryServiceTargets {
  id: string; clientId: string; operation: MemoryServiceOperation; status: MemoryServiceJobStatus;
  stage: string; title: string; changes: string[]; deviceName: string;
  createdAt: number; updatedAt: number; error?: string; probe?: HindsightProbeResult;
}
export interface MemoryServiceSecretInput {
  id: string; jobId: string; clientId: string; field: MemoryServiceSecretField; label: string;
  status: "pending" | "completed" | "cancelled" | "expired"; expiresAt: number;
}
export interface MemoryServiceSnapshot {
  revision: number; deviceName: string; platform: string; installed: boolean; running: boolean;
  endpoint?: string; version?: string; model?: HindsightServiceModel; embeddings?: HindsightEmbeddingsModel;
  reranker?: HindsightRerankerModel; dataDirectory?: string; phase?: string;
  connection: PublicMemoryConfig; jobs: MemoryServiceJob[]; inputs: MemoryServiceSecretInput[];
}

// --- Built-in Memory ---

export type BuiltinMemoryScopeKind = "global" | "project" | "topic";
export type BuiltinMemorySource = "flush" | "tool" | "worklog" | "external_report";
export type BuiltinMemoryEvidenceLevel = "user_decision" | "assistant_proposal" | "external_reference" | "ticket_outcome";
export type BuiltinMemoryCategory = "commitment" | "decision" | "fact" | "worklog";
export type BuiltinMemoryStatus = "active" | "resolved" | "superseded";
export type BuiltinMemoryDurability = "permanent" | "temporary";
export type ActiveMemoryMode = "none" | "builtin" | "hindsight";
export type ExternalMemoryMode = "hindsight" | "builtin";

export interface BuiltinMemoryStateView {
  enabled: boolean; revision: number; clearTargetEpoch: number; appliedClearEpoch: number;
  engineEpoch: number; clearedAt: number | null; supersededByHindsight: boolean;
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
  dataVersion: number; minDataVersion: number; maxDataVersion: number; runtimeEntry: string; webDir: string; checks: string[];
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
export interface RecoveryInspection {
  formatVersion: 1; initialized: boolean; current: RecoveryReleaseRecord | null; pending: RecoveryReleaseRecord | null;
  baseline: RecoveryReleaseRecord | null; history: RecoveryReleaseRecord[]; releases: RecoveryReleaseRecord[];
  session: RecoverySession | null; transaction: RecoveryTransaction | null; warnings: string[];
  protectedReleaseIds: string[]; storage: { managedBytes: number; budgetBytes: number };
}
