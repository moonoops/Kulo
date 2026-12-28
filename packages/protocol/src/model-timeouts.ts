/** Shared Hub and Env budgets. Delivery acknowledgements and retrieval have independent clocks. */
export const MODEL_TIMEOUTS = {
  connectMs: 30_000,
  coldStartMs: 5 * 60_000,
  firstResponseMs: 3 * 60_000,
  idleMs: 2 * 60_000,
  totalMs: 10 * 60_000,
  workerMs: 30 * 60_000,
  rpcGraceMs: 5_000,
} as const;

export type ModelTimeoutReason = "first_response_timeout" | "idle_timeout" | "total_timeout";
export interface ModelDeadline {
  readonly signal: AbortSignal;
  readonly reason: ModelTimeoutReason | undefined;
  progress(): void;
  dispose(): void;
}

/** Only transports that expose actual generation progress can enforce a silence limit. */
export function createModelDeadline(parent?: AbortSignal, mode: "stream" | "buffered" = "buffered"): ModelDeadline {
  const controller = new AbortController();
  let reason: ModelTimeoutReason | undefined;
  let total: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function dispose() {
    disposed = true;
    clearTimeout(total);
    clearTimeout(silence);
    parent?.removeEventListener("abort", cancel);
  }
  function cancel() {
    dispose();
    controller.abort(parent?.reason);
  }
  function expire(kind: ModelTimeoutReason) {
    if (disposed) return;
    reason = kind;
    dispose();
    controller.abort(Object.assign(new Error(kind), { name: "TimeoutError", code: kind }));
  }
  function arm(ms: number, kind: ModelTimeoutReason) {
    const timer = setTimeout(() => expire(kind), ms);
    timer.unref?.();
    return timer;
  }
  if (parent?.aborted) cancel();
  else {
    parent?.addEventListener("abort", cancel, { once: true });
    total = arm(MODEL_TIMEOUTS.totalMs, "total_timeout");
    if (mode === "stream") silence = arm(MODEL_TIMEOUTS.firstResponseMs, "first_response_timeout");
  }
  return {
    signal: controller.signal,
    get reason() { return reason; },
    progress() {
      if (disposed || mode !== "stream") return;
      clearTimeout(silence);
      silence = arm(MODEL_TIMEOUTS.idleMs, "idle_timeout");
    },
    dispose,
  };
}
