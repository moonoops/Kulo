import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createModelDeadline } from "@kulo/protocol";
import type { InferenceDiagnostic } from "./background-inference-diagnostics.js";
import { asRecord } from "./core/validation.js";

export const modelTimedOut = (error: unknown) => {
  const cause = asRecord(error);
  const code = cause?.code;
  return code === "first_response_timeout" || code === "idle_timeout" || code === "total_timeout" || code === "connect_timeout"
    || code === "cold_start_timeout" || code === "ETIMEDOUT" || cause?.name === "TimeoutError";
};

// Some providers only notice cancellation when another chunk arrives. Never
// let that late result continue into a revoked request or hold up the caller.
export async function waitForInference<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const result = await Promise.race([work(), cancelled]);
    signal.throwIfAborted();
    return result;
  } finally { signal.removeEventListener("abort", stop); }
}

// An ambient request also passes through the Hub stream guard. Keep one
// clock so only its owner classifies a timeout and writes diagnostics.
const timedStreams = new WeakSet<AbortSignal>();
export const hasAmbientDeadline = (signal: AbortSignal) => timedStreams.has(signal);

export async function readAmbientStream(
  parent: AbortSignal, trace: InferenceDiagnostic, open: (signal: AbortSignal) => AssistantMessageEventStream,
) {
  const timer = createModelDeadline(parent, "stream");
  const { signal } = timer;
  timedStreams.add(signal);
  try {
    return await waitForInference(signal, async () => {
      const stream = open(signal);
      for await (const event of stream) {
        signal.throwIfAborted();
        if (event.type === "done" || event.type === "error") break;
        // Neither a socket opening, an empty start block nor a keepalive
        // establishes that the model has generated anything.
        if ((event.type === "thinking_delta" || event.type === "text_delta") && event.delta.length) {
          trace.firstResponse();
          timer.progress();
        }
      }
      const message = await stream.result();
      signal.throwIfAborted();
      if (message.stopReason !== "error" && message.stopReason !== "aborted") trace.firstResponse();
      return message;
    });
  } finally { timedStreams.delete(signal); timer.dispose(); }
}
