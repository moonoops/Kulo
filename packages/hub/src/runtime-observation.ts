import { KULO_VERSION, redactSecrets, redactSensitiveText } from "@kulo/protocol";
import { asRecord, compact } from "./core/validation.js";
import type { RecallObservation } from "./recall-observation.js";

// Connection and account IDs, endpoints, raw payloads, prompts, reasoning and
// transport errors never belong in the operational record. A request is not
// evidence of what ran behind a proxy.
const publicProviders = new Set(["openai", "openai-codex", "anthropic", "google", "google-vertex", "openrouter",
  "github-copilot", "xai", "kimi-coding", "kulo-gateway", "deepseek", "acp:pi", "acp:codex", "acp:antigravity", "acp:dsh"]);
function label(s: unknown) {
  if (typeof s !== "string" || !/^[\w-][\w.+-]{0,62}(?:\/[\w-][\w.+-]{0,62})?$/.test(s)
    || /(?:[\da-f]{20,}|\d+\.\d+\.\d+\.\d+|^sk-)/i.test(s) || redactSecrets(redactSensitiveText(s)) !== s) return;
  return s;
}
export function modelLabel(provider?: string, model?: string, effort?: string) {
  const source = provider?.match(/^oauth-([a-z0-9-]+)-[a-f0-9]{24}$/)?.[1] ?? provider;
  return compact({ provider: !source ? undefined : publicProviders.has(source) ? source : "custom",
    model: label(model), effort: label(effort) });
}

type Selection = ReturnType<typeof modelLabel>;
export type ModelObservation = {
  recall?: RecallObservation;
  version: string; artifact?: string; request: Selection; configuredEffort?: string; payload?: Selection; clientModel?: "matched" | "different";
  providerConfirmation: "unknown"; elapsedMs?: number; firstTextMs?: number; firstEventMs?: number;
  generations?: number; requestChanged?: boolean; context?: { messages: number; compacted: boolean; tools?: number; historyQuote: boolean };
  tokens?: number; clientConfirmed?: "matched" | "different";
};
type ContextEvidence = NonNullable<ModelObservation["context"]>;
export type GenerationSource = { submissions: number[]; compacted: boolean; configuredEffort?: string; recall?: RecallObservation };
export type GenerationClock = { task: number; contextMs: number; responseAt: number; bodyAt?: number };
export type HubTiming = {
  collectionMs?: number; contextMs?: number; modelMs?: number; toolMs?: number; externalMs?: number;
  firstBodyMs?: number; afterModelMs?: number; hubSettledMs?: number;
};

// Absolute endpoints must come from the same Hub clock. Do not turn missing
// records or a clock moving backwards into an apparent zero-duration sample.
export function hubInterval(start?: number, end?: number) {
  if (start === undefined || end === undefined || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start <= 0 || end < start) return;
  return end - start;
}

// Pi stamps each top-level tool result on the Hub. Parallel children overlap,
// so add the union of their intervals, never the sum of individual runtimes.
export function occupiedToolMs(results: readonly { timestamp: number; durationMs?: number }[]) {
  if (!results.length) return;
  const intervals = [];
  for (const { timestamp, durationMs } of results) {
    if (durationMs === undefined || hubInterval(timestamp - durationMs, timestamp) === undefined) return;
    intervals.push({ start: timestamp - durationMs, end: timestamp });
  }
  let end = 0, total = 0;
  for (const span of intervals.sort((a, b) => a.start - b.start)) {
    total += Math.max(0, span.end - Math.max(span.start, end));
    end = Math.max(end, span.end);
  }
  return total;
}

export function externalObservation(provider: string, model: string, effort?: string, artifact?: string): ModelObservation {
  return { version: KULO_VERSION, request: modelLabel(provider, model, effort), providerConfirmation: "unknown",
    ...(artifact && /^[a-f0-9]{16}$/.test(artifact) ? { artifact } : {}) };
}

export function observeGeneration(
  model: { id: string; provider: string }, configuredEffort: string | undefined, effort: string | undefined, context: ContextEvidence,
  preparationStarted?: number, recall?: RecallObservation, artifact?: string,
) {
  const start = performance.now();
  let firstTextAt: number | undefined, firstDelta: string | undefined;
  const elapsed = () => Math.max(0, Math.round(performance.now() - start));
  const current: ModelObservation = { ...externalObservation(model.provider, model.id, effort, artifact), context };
  if (recall) current.recall = recall;
  const configured = label(configuredEffort);
  if (configured) current.configuredEffort = configured;
  return {
    payload(body: unknown, chosen: { id: string; provider: string }) {
      const data = asRecord(body);
      const level = label(asRecord(data?.reasoning)?.effort ?? data?.reasoning_effort);
      // The provider adapter may translate a selection. Only report a model
      // name already known to the adapter, never a free-form payload field.
      current.payload = modelLabel(chosen.provider, data?.model === chosen.id ? chosen.id : undefined, level);
    },
    event(type: string, delta?: string) {
      if (!delta?.trim()) return;
      current.firstEventMs ??= elapsed();
      if (type === "text_delta" && firstTextAt === undefined) {
        current.firstTextMs = elapsed();
        firstTextAt = Date.now();
        firstDelta = delta.trimStart();
      }
    },
    // Kept separately from the public model label. A stream delta becomes
    // evidence of a body only after the exact generation settles its answer.
    clock(task: number, plainAnswer?: string): GenerationClock | undefined {
      if (preparationStarted === undefined || start < preparationStarted) return;
      return compact({ task, contextMs: Math.round(start - preparationStarted), responseAt: Date.now(),
        bodyAt: firstDelta && plainAnswer?.trimStart().startsWith(firstDelta) ? firstTextAt : undefined });
    },
    finish(message?: { model: string; usage?: { totalTokens?: number } }) {
      if (message?.model) current.clientModel = message.model === model.id ? "matched" : "different";
      const n = message?.usage?.totalTokens;
      if (n && Number.isSafeInteger(n) && n > 0) current.tokens = n;
      return { ...current, elapsedMs: elapsed(), generations: 1 };
    },
  };
}

// Keep one record per submission, even on long tool loops. Timings are
// durations spent inside model calls. They exclude tools and client display.
export function combineObservation(old: ModelObservation | undefined, next: ModelObservation): ModelObservation {
  if (!old) return next;
  const sum = (a?: number, b?: number) => a !== undefined && b !== undefined ? a + b : undefined;
  return compact({ ...next, recall: next.recall ?? old.recall, generations: (old.generations ?? 0) + 1,
    artifact: old.artifact === next.artifact ? next.artifact : undefined,
    requestChanged: old.requestChanged || JSON.stringify(old.request) !== JSON.stringify(next.request) || undefined,
    firstEventMs: old.firstEventMs ?? sum(old.elapsedMs, next.firstEventMs),
    firstTextMs: old.firstTextMs ?? sum(old.elapsedMs, next.firstTextMs),
    elapsedMs: sum(old.elapsedMs, next.elapsedMs), tokens: sum(old.tokens, next.tokens) });
}
