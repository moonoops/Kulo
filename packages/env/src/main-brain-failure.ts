import type { ExternalAgentRun, MainBrainRunFailure } from "@kulo/protocol";
import type { MainBrainMcpInvocation } from "./loopback-mcp-server.js";

/** Only validation rejections from the local MCP server are evidence that a
 * handler never ran. The ACP event feed is truncated and includes model data. */
export class MainBrainFailureTracker {
  #rejected = false;
  #effectPossible = false;
  #promptSent = false;
  #nativeTool = false;
  constructor(private readonly isolatedAntigravity: boolean) {}

  sendingPrompt() { this.#promptSent = true; }
  nativeTool() { this.#nativeTool = true; }
  correction(tool: string) {
    if (tool === "kulo_dispatch") this.#rejected = true;
  }
  invoking({ name, args }: Pick<MainBrainMcpInvocation, "name" | "args">) {
    // Only exempt known reads. New tools and actions default to unsafe replay,
    // even if their reply is subsequently lost or another call is rejected.
    if (name === "kulo_tool_output_read" || name === "kulo_batch_read") return;
    const action = typeof args.action === "string" ? args.action : "";
    if (name === "kulo_skill" && ["list", "read", "inspect"].includes(action)) return;
    if (name === "kulo_memory" && ["history_recent", "history_read", "history_search", "recall"].includes(action)) return;
    if (name === "kulo_tasks" && ["status", "inspect", "members", "environment", "diff", "conversation"].includes(action)) return;
    this.#effectPossible = true;
  }

  failure(submitted: boolean, state: ExternalAgentRun["state"], error?: string, reason?: ExternalAgentRun["uncertainReason"]): MainBrainRunFailure {
    const cause = reason === "timeout" || /deadline (?:expired|exceeded)|timeout|timed? out|超时/i.test(error ?? "")
      ? "timeout" : /disconnected|econnreset|connection (?:lost|reset|closed)|broken pipe|socket hang up|连接中断/i.test(error ?? "")
        ? "disconnect" : undefined;
    // An isolated AGY turn can only act via the host's MCP handlers. Other
    // native runtimes may have unobserved effects outside that boundary.
    const receipt = this.#effectPossible || (!submitted && this.#promptSent) ? "unconfirmed"
      : !submitted && !this.#nativeTool && !this.#rejected ? "not_submitted"
      : this.#rejected && this.isolatedAntigravity ? "dispatch_rejected"
      : this.#nativeTool || state === "uncertain" || cause ? "unconfirmed"
      : "submitted";
    return cause ? { receipt, cause } : { receipt };
  }
}
