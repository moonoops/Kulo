import { withinRecallBudget } from "./auto-recall-budget.js";
import { KuloHttpError } from "./core/errors.js";

// The two lookups share a deadline but can finish independently. Never put
// query text, source references, hit counts or error details in this record.
type Unavailable = "timeout" | "error" | "withheld";
type Outcome = "prepared" | "no_context" | Unavailable;
export type HistoryOmission = "withheld" | "notice";
export type RecallObservation = { history?: Outcome | "notice"; memory?: Outcome; preparation?: Unavailable };

// Keep the handoff contract independent of the ACP implementation. Receipt
// readers also run in tooling that has no model or provider dependencies.
export interface MainBrainTurnContextInput {
  conversationId: number; topicId: string; inputEntryIds: readonly number[];
  observeRecall?: (result: RecallObservation) => void;
  // Only a driver with a complete, authoritative window may supply this.
  // Delta sync watermarks do not describe a remote model's compaction head.
  visibleEntryIds?: ReadonlySet<number>;
}

// Match the actual generation and the input that triggered the lookup. A
// conversation can have multiple attempts, including tools and continuations.
const previews = new WeakMap<AbortSignal, { target: number; result: RecallObservation }>();
export function beginRecall(signal: AbortSignal | undefined, target: number) {
  const result: RecallObservation = {};
  if (signal) previews.set(signal, { target, result });
  return result;
}

export function preparedRecall(signal: AbortSignal | undefined, input: number) {
  const preview = signal && previews.get(signal);
  if (preview?.target === input && Object.keys(preview.result).length) return { ...preview.result };
}

export function recallFailure(error: unknown) {
  return error instanceof KuloHttpError && error.status === 403 ? "withheld" : "error";
}

export async function observeLookup<T>(
  result: RecallObservation, source: "history" | "memory",
  lookup: (expired: () => boolean, omit: (reason: HistoryOmission) => void) => Promise<T>, budget: number, startedAt: number,
) {
  try {
    // An on-time lookup can legitimately have no return value. Only call
    // it prepared once the caller finishes filtering and rechecking scope.
    let omission: HistoryOmission | undefined;
    const completed = await withinRecallBudget(async expired => ({
      value: await lookup(expired, reason => { omission = reason; }),
    }), budget, startedAt);
    result[source] = completed ? "no_context" : "timeout";
    if (completed && source === "history" && omission) result.history = omission;
    return completed?.value;
  } catch (error) {
    result[source] = recallFailure(error);
    throw error;
  }
}
