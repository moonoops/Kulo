// Explicit history queries never use this deadline. An expired lookup must not mutate a later turn.
export const AUTO_RECALL_MS = 60;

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
