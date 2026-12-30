import { compact } from "./core/validation.js";
import type { BuiltinMemoryDocState } from "./summary-source-doc.js";
import type { ConversationMemoryCursor } from "./working-memory.js";

import { KuloModelMetadataRegistry } from "./model-metadata-registry.js";
import type { CompletionUsage } from "@kulo/protocol";

const knownProviders = new Set([
  "acp:pi", "acp:antigravity", "local-managed", "kulo-gateway", "openai-codex", "google-ai-ultra",
  "github-copilot", "kimi-coding", "meta", "radius",
]);
// No network refresh, user-configured aliases, device names or account-specific provider IDs.
const bundled = new KuloModelMetadataRegistry();
export function publicModel(provider?: string, id?: string) {
  const { models, providers } = bundled.getCatalog();
  const known = (p: string) => knownProviders.has(p) || Object.hasOwn(providers, p);
  const [prefix, leaf, extra] = typeof id === "string" ? id.split("/") : [];
  const publicId = typeof id === "string" && (Object.hasOwn(models, id) ||
    (extra === undefined && !!prefix && !!leaf && known(prefix) && Object.hasOwn(models, leaf)));
  return compact({
    provider: typeof provider === "string" && known(provider) ? provider : undefined,
    model: publicId ? id : undefined,
  });
}

// Only catalog names, counters and protocol categories cross the boundary. Never copy a
// diagnostic event, a provider string, or an opaque error from a restored row.
const results = new Set([
  "ok", "empty", "needs_selection", "needs_evidence", "needs_review", "invalid_response", "input_length", "output_length", "invalid_effort",
  "disabled", "unavailable", "not_authorized", "connection_failed", "rate_limited", "request_failed", "cancelled",
  "first_response_timeout", "idle_timeout", "total_timeout", "connect_timeout", "cold_start_timeout",
  "transport_timeout", "deadline_exceeded",
]);
const efforts = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const observedEffort = (value?: string) => value && efforts.has(value) ? value : undefined;
const count = (n?: number) => n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
export type InferenceReceipt = {
  result: string; effort?: string; dispatched?: boolean; provider?: string; model?: string;
  stop?: CompletionUsage["stop"]; outputTokens?: number; hasText?: boolean; overBudget?: boolean;
  requestedTokens?: number; budgetTokens?: number; effectiveMaxTokens?: number; totalTokens?: number;
};
export function inferenceReceipt(r: InferenceReceipt): InferenceReceipt {
  const outputTokens = count(r.outputTokens), effectiveMaxTokens = count(r.effectiveMaxTokens);
  return compact({
    ...publicModel(r.provider, r.model),
    stop: r.stop === "stop" || r.stop === "length" || r.stop === "other" ? r.stop : undefined,
    hasText: typeof r.hasText === "boolean" ? r.hasText : undefined,
    outputTokens, effectiveMaxTokens,
    overBudget: outputTokens !== undefined && effectiveMaxTokens !== undefined ? outputTokens > effectiveMaxTokens : undefined,
    result: results.has(r.result) ? r.result : "unknown", effort: observedEffort(r.effort),
    dispatched: typeof r.dispatched === "boolean" ? r.dispatched : undefined,
    requestedTokens: count(r.requestedTokens), budgetTokens: count(r.budgetTokens),
    totalTokens: count(r.totalTokens),
  });
}

type Memory = Readonly<BuiltinMemoryDocState>;
type CheckScope = { memory: Memory; cid: number; from?: number; until?: number; before?: number };
export type FlushCheck = {
  at: number; first: number; last: number; boundary: string;
  inference: InferenceReceipt; outcome: "committed" | "not_committed"; inserted?: number;
};

// Bound the results to the original conversation and its data/consent
// generation. Never correlate a group-routing call by proximity in a log.
function boundary({ memory, cid }: CheckScope) {
  const c = memory.historyConsent;
  return [cid, memory.clearTargetEpoch, memory.engineEpoch, memory.sourceRevocationRevision,
    c?.generation, c?.grants[cid]?.revision].join(":");
}

export function recordFlushCheck(cursor: ConversationMemoryCursor, scope: CheckScope, at: number,
  items: readonly { entryId: number }[], inference: InferenceReceipt | undefined, inserted?: number) {
  if (!inference || !items.length) return;
  const record: FlushCheck = { at, first: items[0]!.entryId, last: items[items.length - 1]!.entryId,
    boundary: boundary(scope), inference: inferenceReceipt(inference),
    ...(inserted === undefined ? { outcome: "not_committed" } : { outcome: "committed", inserted }) };
  if (!visible(record, scope)) return;
  const previous = Array.isArray(cursor.flushChecks) ? cursor.flushChecks.at(-1) : undefined;
  cursor.flushChecks = previous?.boundary === record.boundary ? [previous, record] : [record];
}

function visible(r: FlushCheck, scope: CheckScope) {
  const { memory, cid, from, until, before } = scope;
  const consent = memory.historyConsent, grant = consent?.grants[cid];
  if (!memory.enabled || memory.unverifiedReplica || memory.pendingRevokeAll || !consent || consent.disabled || consent.pausedAt ||
      r.boundary !== boundary(scope) || !count(r.at) || !count(r.first) || !count(r.last) || r.last < r.first ||
      (from !== undefined && r.at < from) || (until !== undefined && r.at > until) || (before !== undefined && r.last >= before)) return false;
  const floor = Math.max(memory.historyFloors?.[cid] ?? 0, grant?.floor ?? 0,
    grant?.selected && grant.scope === null ? 0 : grant?.through ?? 0);
  if (r.first <= floor || grant?.gaps?.some(([lo, hi]) => r.first <= hi && r.last > lo)) return false;
  for (const [key, revoked] of Object.entries(memory.preferences?.revokedSources ?? {})) {
    if (!revoked || !key.startsWith(cid + ":")) continue;
    const id = Number(key.split(":")[1]);
    if (r.first <= id && id <= r.last) return false;
  }
  return true;
}

// Current scheduler state and the two most recent terminal observations
// have different lifetimes. Neither is evidence about a particular chat reply.
export function memoryCheckpoint(cursor: ConversationMemoryCursor | undefined, scope: CheckScope) {
  const reason = cursor?.flushPaused;
  const paused = reason && ["input_length", "output_length", "invalid_effort", "attempt_limit", "too_many_items"].includes(reason) ? reason : undefined;
  const attempts = count(cursor?.consecutiveFlushFailures);
  const unsettled = cursor?.flushUnsettled === true;
  const checks = Array.isArray(cursor?.flushChecks) ? cursor.flushChecks.slice(-2) : [];
  const recent = checks.flatMap(r => {
    if (!r || !r.inference || !visible(r, scope) || (r.outcome !== "committed" && r.outcome !== "not_committed")) return [];
    return [compact({ outcome: r.outcome, inference: inferenceReceipt(r.inference),
      inserted: r.outcome === "committed" ? count(r.inserted) : undefined })];
  });
  if (!paused && !attempts && !recent.length) return;
  return compact({ scope: "latest_checkpoint" as const, paused,
    failures: !unsettled && attempts ? attempts : undefined, reservedAttempts: unsettled ? attempts : undefined,
    recent: recent.length ? recent : undefined });
}
