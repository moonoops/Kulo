import { MODEL_TIMEOUTS, type ExternalModelTimeout } from "@kulo/protocol";

/** Only a fixed timeout category and relative time can cross the model error boundary. */
export class ModelCompletionTimeout extends Error {
  constructor(readonly code: ExternalModelTimeout, readonly firstResponseMs?: number) {
    super("External model request timed out");
    this.name = "TimeoutError";
  }
}

export function remoteModelTimeout(code: unknown, firstResponseMs: unknown) {
  if (code !== "connect_timeout" && code !== "first_response_timeout" && code !== "idle_timeout" && code !== "total_timeout") return;
  if (firstResponseMs !== undefined && (typeof firstResponseMs !== "number" || !Number.isSafeInteger(firstResponseMs)
    || firstResponseMs < 0 || firstResponseMs > MODEL_TIMEOUTS.totalMs)) return;
  return new ModelCompletionTimeout(code, firstResponseMs);
}
