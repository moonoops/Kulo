import { randomUUID } from "node:crypto";
import type { FriendlyErrorKind, RecoveryReleaseIdentity } from "@kulo/protocol";
import { fail, validateReleaseIdentity, verifyInstalledRelease } from "./manifest.js";

export interface CandidateHealthChallenge {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly input: string;
  readonly reply: string;
  readonly memoryTerm: string;
}

type Interruption = FriendlyErrorKind | "first_response_timeout" | "idle_timeout" | "total_timeout" | "offline";
const interruptions = new Set<Interruption>([
  "user_abort", "auth", "quota", "rate_limit", "gateway_unavailable", "interrupted", "upstream_disabled",
  "forbidden", "model_not_found", "first_response_timeout", "idle_timeout", "total_timeout", "offline",
]);
export const isHealthInterruption = (value: unknown): value is Interruption =>
  typeof value === "string" && interruptions.has(value as Interruption);

/** Facts from the trusted test driver, never an assessment supplied by a model or candidate. */
export interface CandidateHealthObservation {
  interruption?: Interruption;
  inputs?: readonly { id: number; requestId?: string; text: string }[];
  attempt?: { status: string; toolCount: number; toolErrors: number; publicationIds: readonly number[] };
  continuation?: { callId: string; isError: boolean };
  output?: { id: number; text: string };
  history?: { text?: string; deniedStatus?: number };
  memory?: { before: readonly string[]; removed: number; after: readonly string[] };
}

interface Subject { trialId: string; identity: RecoveryReleaseIdentity }
export interface CandidateHealthTrial extends Subject {
  root: string;
  signal?: AbortSignal;
  /** Supply the controller's isolated local driver. Never import candidate code into the controller. */
  probe: (challenge: CandidateHealthChallenge) => Promise<CandidateHealthObservation>;
}

function examine(task: CandidateHealthChallenge, data: CandidateHealthObservation) {
  const input = data.inputs?.[0], reply = data.output;
  const { attempt, continuation, history, memory } = data;
  const receipt = Array.isArray(data.inputs) && data.inputs.length === 1 && !!input && Number.isSafeInteger(input.id) && input.id > 0 &&
    input.text === task.input && input.requestId === task.requestId;
  const tool = attempt?.toolCount === 1 && attempt.toolErrors === 0;
  const read = Array.isArray(memory?.before) && memory.before.length === 1 && memory.before[0] === task.memoryTerm;
  return Object.freeze({
    receipt, tool,
    continuation: tool && continuation?.callId === task.toolCallId && continuation.isError === false,
    publication: !!(receipt && reply && Number.isSafeInteger(reply.id) && reply.id > input.id &&
      attempt?.status === "published" && Array.isArray(attempt.publicationIds) && attempt.publicationIds.length === 1 &&
      attempt.publicationIds[0] === reply.id && reply.text === task.reply),
    history: history?.text === task.input,
    memory: read,
    revocation: read && memory.removed === 1 && Array.isArray(memory.after) && memory.after.length === 0 && history?.deniedStatus === 403,
  });
}

export interface CandidateHealthResult {
  readonly formatVersion: 1;
  readonly trialId: string;
  readonly releaseId: string;
  readonly inventoryHash: string;
  readonly status: "passed" | "failed" | "inconclusive";
  readonly checks?: ReturnType<typeof examine>;
  readonly reason?: Interruption | "artifact_changed" | "unavailable" | "business_check";
}
const verified = new WeakSet<CandidateHealthResult>();

/** Run after isolation and trial authorization. This receipt grants no permission to apply or roll back. */
export async function runCandidateHealth(opts: CandidateHealthTrial): Promise<CandidateHealthResult> {
  const { trialId, root, probe, signal } = opts;
  if (typeof trialId !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(trialId)) fail("invalid_trial", "缺少有效的试验编号。");
  const identity = validateReleaseIdentity(opts.identity);
  const subject = { formatVersion: 1 as const, trialId, releaseId: identity.id, inventoryHash: identity.inventoryHash };
  const changed = () => Object.freeze({ ...subject, status: "failed", reason: "artifact_changed" } as const);
  try { await verifyInstalledRelease(root, identity); } catch { return changed(); }
  const task = Object.freeze({
    requestId: randomUUID(), toolCallId: randomUUID(), input: "KuloInput " + randomUUID(),
    reply: "KuloReply " + randomUUID(), memoryTerm: "KuloMemory" + randomUUID().replaceAll("-", ""),
  });
  let observation: CandidateHealthObservation | undefined;
  if (!signal?.aborted) {
    try { observation = await probe(task); }
    catch { /* Probe transport failure cannot be attributed to the application. */ }
  }
  try { await verifyInstalledRelease(root, identity); } catch { return changed(); }
  const reason = signal?.aborted ? "user_abort" : observation?.interruption;
  if (reason || !observation) {
    return Object.freeze({ ...subject, status: "inconclusive", reason: isHealthInterruption(reason) ? reason : "unavailable" });
  }
  const checks = examine(task, observation);
  if (!Object.values(checks).every(Boolean)) return Object.freeze({ ...subject, status: "failed", checks, reason: "business_check" });
  const result = Object.freeze({ ...subject, status: "passed", checks } as const);
  verified.add(result);
  return result;
}

/** Process-local only. A JSON copy or a receipt from another trial cannot satisfy admission. */
export function isVerifiedCandidateHealth(result: unknown, subject: Subject): result is CandidateHealthResult {
  if (!result || typeof result !== "object" || !verified.has(result as CandidateHealthResult)) return false;
  const record = result as CandidateHealthResult;
  return record.trialId === subject.trialId && record.releaseId === subject.identity.id &&
    record.inventoryHash === subject.identity.inventoryHash;
}

/** Read-only production follow-up. Neither host readiness nor an upstream failure proves a code regression. */
export function reviewRuntimeHealth(input: {
  releaseId: string; observedReleaseId?: string; status?: string; publicationCount?: number; interruption?: Interruption;
}): "unverified" | "published" | "interrupted" | "inspect" {
  if (!input.releaseId || input.observedReleaseId !== input.releaseId) return "unverified";
  if (input.status === "published" && Number.isSafeInteger(input.publicationCount) && (input.publicationCount ?? 0) > 0) return "published";
  if (input.status === "stopped" || isHealthInterruption(input.interruption)) return "interrupted";
  return input.status === "failed" || input.status === "partial" || input.status === "inspect" ? "inspect" : "unverified";
}

/** Only persist the outcome of the scoped follow-up. Never copy IPC fields or model error text. */
export function runtimeDelivery(releaseId: string, observedReleaseId: string | undefined, value: unknown) {
  const v = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const interruption = isHealthInterruption(v.interruption) ? v.interruption : undefined;
  const publicationCount = typeof v.publicationCount === "number" ? v.publicationCount : undefined;
  const status = reviewRuntimeHealth({
    releaseId, observedReleaseId, status: typeof v.status === "string" ? v.status : undefined, publicationCount, interruption,
  });
  return {
    status,
    ...(status === "published" ? { publicationCount } : {}),
    ...(status === "interrupted" ? { interruption: interruption ?? "user_abort" } : {}),
  };
}
