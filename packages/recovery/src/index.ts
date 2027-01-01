export type {
  RecoveryReleaseKind, RecoveryFileEntry, RecoveryReleaseManifest, RecoveryReleaseIdentity,
  RecoveryManifestOptions, RecoveryReleaseRecord, RecoveryLaunch, RecoverySession, RecoveryTransaction, RecoveryInspection,
} from "@kulo/protocol";
export { trialChannel, trialSocketPath } from "./trial-channel.js";
export { RecoveryManager } from "./manager.js";
export { readStateMarker } from "./data-format.js";
export {
  RecoveryError, redact as redactDiagnosticText, acquireCustomizationOperationLock, acquireReleaseOperationLock, recoverCustomizationExecutions,
  RELEASE_MANIFEST_FILE, RELEASE_IDENTITY_FILE, RECOVERY_DATA_VERSION, createReleaseManifest, readReleaseManifest, readReleaseIdentity,
  writeReleaseManifest, releaseIdentity, validateReleaseManifest, validateReleaseIdentity, verifyInstalledRelease, verifyRelease, verifyReleaseIdentity,
  type RecoveryManagerOptions, type CustomizationExecutionScope, type CustomizationExecutionRecovery,
} from "./manifest.js";
export {
  recordMacBackup, verifyMacApplication, restoreMacApplication, pinMacReplacement,
  assertMacReplacement, replaceMacApplication,
} from "./mac-rescue.js";
export { provisionMacRescueKit } from "./mac-kit.js";
export { inspectMacStartup } from "./mac-startup.js";
export { inspectRuntime as inspectDesktopRuntime } from "./runtime-inspection.js";
export {
  runCandidateHealth, isVerifiedCandidateHealth, reviewRuntimeHealth, runtimeDelivery,
  type CandidateHealthChallenge, type CandidateHealthObservation, type CandidateHealthTrial, type CandidateHealthResult,
} from "./candidate-health.js";
export { runIsolatedCandidate, type IsolatedCandidateRequest, type IsolatedCandidateScope, type IsolatedCandidateResult } from "./isolated-candidate.js";
export {
  openCandidatePermits, trustedExecutor as isCandidatePermitExecutor,
  type CandidatePermitScope, type CandidatePermitDecision, type CandidatePermitOutcome,
  type CandidatePermitClaim, type CandidatePermitReceipt, type CandidatePermitExecutor,
} from "./candidate-permits.js";
export {
  previewOfflineTrial, runApprovedOfflineTrial, type OfflineTrialPlan, type OfflineTrialItem,
  type OfflineTrialSample, type OfflineTrialResult, type ApprovedOfflineTrial,
} from "./offline-trial.js";
export {
  previewHealthTrial, runApprovedHealthTrial, type HealthTrialPlan, type HealthTrialOptions, type HealthTrialResult,
} from "./health-trial.js";
