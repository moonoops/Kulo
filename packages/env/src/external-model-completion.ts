import type * as P from "@kulo/protocol";
import { completeAntigravity } from "./antigravity-completion.js";
import { augmentedNativePath, primeLoginShellPath, resolveExternalExecutable } from "./external-agent-drivers.js";
import { readExternalVersion, type ExternalAgentPipeFactory } from "./external-agent-rpc.js";
import { isExternalAgentResponse } from "./external-agent-validation.js";
import { completePi } from "./pi-completion.js";

export type CompletionRequest = Extract<P.ExternalAgentRequest, { operation: "model_complete" }>;
export type CompletionResponse = Extract<P.ExternalAgentResponse, { type: "model_completion" }>;
export interface CompletionHost {
  stateDir: string;
  executable: string;
  pipe: ExternalAgentPipeFactory;
  signal: AbortSignal;
  redact: (s: string) => string;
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
    const timeout = AbortSignal.timeout(90_000);
    const combined = AbortSignal.any([this.#lifetime.signal, timeout, ...(signal ? [signal] : [])]);
    const pending = this.#execute(req, stateDir, pipe, redact, combined);
    this.#pending.add(pending);
    try {
      const res = await pending;
      combined.throwIfAborted();
      if (!isExternalAgentResponse(res) || res.type !== "model_completion" || res.modelId !== req.modelId) {
        throw new Error("Invalid external model response");
      }
      return { ...res, text: redact(res.text) };
    } catch (error) {
      if (timeout.aborted) throw new Error("External model request timed out");
      if (combined.aborted) throw new Error("External model request aborted");
      throw error;
    } finally {
      this.#pending.delete(pending);
    }
  }

  async #execute(req: CompletionRequest, stateDir: string, pipe: ExternalAgentPipeFactory,
    redact: CompletionHost["redact"], signal: AbortSignal) {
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
    const host = { stateDir, executable, pipe, signal, redact };
    return kind === "pi" ? completePi(req, host) : completeAntigravity(req, host);
  }

  async close() {
    this.#lifetime.abort();
    await Promise.allSettled([...this.#pending]);
  }
}
