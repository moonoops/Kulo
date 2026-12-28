import { requestedQuoteSubject } from "./authorized-history-request.js";
import { asksAboutHistory, hasSemanticRecallCue } from "./history-relevance.js";
import { historyQuestions } from "./history-questions.js";

// Explicit tool calls never use this deadline. An expired lookup must not mutate a later turn.
export const AUTO_RECALL_MS = 60;
/** Extended budget for questions about prior conversations or personal context. */
export const RAW_RAG_AUTO_RECALL_MS = 1_500;
/** Soft caller budget for interactive query embedding during auto-recall (never kills worker). */
export const RAW_RAG_EMBED_RECALL_MS = 400;

// Keep ordinary turns on the local text index even when RawRAG is enabled.
// A named subject alone is a precision hint, not a reason to start a vector model.
export function autoRecallPlan(query: string, rawRagEnabled: boolean) {
  const requested = Boolean(requestedQuoteSubject(query));
  const compound = !requested && Boolean(historyQuestions(query));
  const history = requested || compound || asksAboutHistory(query, false);
  const semantic = rawRagEnabled && history && (requested || compound || hasSemanticRecallCue(query));
  return { requested, history, semantic, totalBudget: semantic ? RAW_RAG_AUTO_RECALL_MS : AUTO_RECALL_MS };
}

export async function withinRecallBudget<T>(
  lookup: (expired: () => boolean) => Promise<T>,
  budgetMs = AUTO_RECALL_MS,
  startedAt = Date.now(),
): Promise<T | undefined> {
  const deadline = startedAt + budgetMs;
  let timedOut = false, timer: ReturnType<typeof setTimeout> | undefined;
  const expired = () => timedOut || Date.now() >= deadline;
  if (expired()) return;
  try {
    const value = await Promise.race([
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => { timedOut = true; resolve(undefined); }, Math.max(1, deadline - Date.now()));
        timer.unref?.();
      }),
      lookup(expired),
    ]);
    return expired() ? undefined : value;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
