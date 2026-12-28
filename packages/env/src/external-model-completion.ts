import * as P from "@kulo/protocol";
import { completeAntigravity } from "./antigravity-completion.js";
import { augmentedNativePath, primeLoginShellPath, resolveExternalExecutable } from "./external-agent-drivers.js";
import { readExternalVersion, type ExternalAgentPipeFactory } from "./external-agent-rpc.js";
import { isExternalAgentResponse } from "./external-agent-validation.js";
import { completePi } from "./pi-completion.js";
import { ModelCompletionTimeout } from "./model-completion-timeout.js";

export type CompletionRequest = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;
export type CompletionResponse = Extract<P.ExternalAgentResponse, { type: "model_completion" }>;
export interface CompletionHost {
  stateDir: string;
  executable: string;
  pipe: ExternalAgentPipeFactory;
  signal: AbortSignal;
  redact: (s: string) => string;
  submitted?: () => void;
  progress?: () => void;
}

// Inference has no run ID, history, workspace, MCP turn or durable receipt.
// The owner still cancels and drains every child before an Env handover.
export class ExternalModelCompletions {
  readonly #lifetime = new AbortController();
  readonly #pending = new Set<Promise<CompletionResponse>>();

  get active() { return this.#pending.size > 0; }

  async run(req: CompletionRequest, stateDir: string, pipe: ExternalAgentPipeFactory,
    redact: CompletionHost["redact"], signal?: AbortSignal) {
    if (this.#pending.size >= 8) throw new Error("Too many external model requests");
    const startedAt = Date.now();
    let firstResponseMs: number | undefined;
    const handshake = new AbortController();
    const parent = AbortSignal.any([this.#lifetime.signal, handshake.signal, ...(signal ? [signal] : [])]);
    const deadline = P.createModelDeadline(parent, "stream");
    // The version check and adapter must both finish before sending private input.
    const timer = setTimeout(() => handshake.abort(new ModelCompletionTimeout("connect_timeout")), P.MODEL_TIMEOUTS.connectMs).unref();
    const progress = () => {
      if (deadline.signal.aborted) return;
      firstResponseMs ??= Math.max(0, Date.now() - startedAt);
      deadline.progress();
    };
    const pending = this.#execute(req, { stateDir, pipe, redact, signal: deadline.signal, submitted: () => clearTimeout(timer), progress });
    this.#pending.add(pending);
    try {
      const res = await pending;
      deadline.signal.throwIfAborted();
      if (!isExternalAgentResponse(res) || res.type !== "model_completion" || res.modelId !== req.modelId) {
        throw new Error("Invalid external model response");
      }
      return { ...res, text: redact(res.text), firstResponseMs };
    } catch (error) {
      if (deadline.reason) throw new ModelCompletionTimeout(deadline.reason, firstResponseMs);
      if (deadline.signal.reason instanceof ModelCompletionTimeout) throw deadline.signal.reason;
      if (deadline.signal.aborted) throw new Error("External model request aborted");
      throw error;
    } finally {
      clearTimeout(timer);
      deadline.dispose();
      this.#pending.delete(pending);
    }
  }

  async #execute(req: CompletionRequest, options: Omit<CompletionHost, "executable">) {
    const { signal } = options;
    const { kind, version } = req.binding;
    if (kind !== "pi" && kind !== "antigravity") throw new Error("Unsupported external model");
    if (!req.binding.executable) await primeLoginShellPath();
    signal.throwIfAborted();
    const executable = resolveExternalExecutable(kind, req.binding.executable);
    if (!executable) throw new Error("External model executable not found");
    if (version && await readExternalVersion(executable, augmentedNativePath(), undefined, signal) !== version) {
      throw new Error("External model client changed. Verify the connection again.");
    }
    signal.throwIfAborted();
    const host = { ...options, executable };
    return kind === "pi" ? completePi(req, host) : completeAntigravity(req, host);
  }

  async close() {
    this.#lifetime.abort();
    await Promise.allSettled([...this.#pending]);
  }
}
