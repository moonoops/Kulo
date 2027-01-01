import {
  MCP_TEXT_MAX_BYTES, mcpTextBudget, type ExternalAgentBinding, type ExternalAgentContextUsage, type ExternalAgentRequest,
} from "@kulo/protocol";
import { readExternalVersion } from "./external-agent-rpc.js";
import { augmentedNativePath } from "./trusted-execution.js";
import { fitToolReply } from "./mcp-result.js";
import type { AgyMcpHook } from "./agy-mcp-hook.js";

const KiB = 1024;
const largeReplies = new Set([
  "kulo_tool_output_read", "kulo_batch_read", "kulo_present", "kulo_work", "kulo_memory", "kulo_context",
  "kulo_web", "kulo_skill", "kulo_browser", "kulo_connection_use", "kulo_connections", "kulo_artifact",
  "kulo_tasks", "kulo_android", "kulo_desktop",
]);
export const supportsLargeMcpReply = (name: string) => largeReplies.has(name);

// Verified transport and shape, not a model context-window estimate. Keep new
// clients on the legacy negotiated path until their request bodies are checked.
const presets = {
  antigravity: { version: /^1\.6\.7$/, max: 48 * KiB, plain: 10 * KiB },
  codex: { version: /^(?:codex-cli )?0\.180\.0$/, max: MCP_TEXT_MAX_BYTES, plain: 32 * KiB },
  "claude-code": { version: /^2\.1\.358(?: \(Claude Code\))?$/, max: MCP_TEXT_MAX_BYTES, plain: 32 * KiB },
  pi: { version: /^1\.12\.0$/, max: MCP_TEXT_MAX_BYTES, plain: 20 * KiB },
};
type Client = keyof typeof presets;
type Reply = Parameters<typeof fitToolReply>[0];

export function knownMcpClient({ kind, version }: Pick<ExternalAgentBinding, "kind" | "version">): Client | undefined {
  if (!version || !Object.hasOwn(presets, kind)) return;
  const client = kind as Client;
  return presets[client].version.test(version.trim()) ? client : undefined;
}

// The connection may predate an automatic CLI update. Never opt in on
// the strength of a saved version alone. Codex also pins the current account
// and exact binary version in the driver when a model requirement is present.
export async function launchMcpClient(req: Extract<ExternalAgentRequest, { operation: "run" }>, executable: string) {
  const { kind, version = req.modelRequirement?.version } = req.binding;
  const client = knownMcpClient({ kind, version });
  if (!client || (req.modelRequirement && req.modelRequirement.version !== version)) return;
  if (client === "codex" && req.modelRequirement) return client;
  const actual = await readExternalVersion(executable, augmentedNativePath(process.env.PATH ?? ""));
  return knownMcpClient({ kind, version: actual }) === client ? client : undefined;
}

/** Owned by exactly one authenticated loopback listener; never serialized into a launch request. */
export class McpDelivery {
  readonly client: Client;
  readonly agyHook?: AgyMcpHook;
  piReady?: () => boolean;
  onPiText?: (tool: string, text: string) => void;
  #enhanced: boolean;
  #remaining?: number;
  #pending = 0;

  constructor(client: Client, hook?: AgyMcpHook) {
    this.client = client;
    this.agyHook = client === "antigravity" ? hook : undefined;
    this.#enhanced = client !== "antigravity" || !!this.agyHook;
  }

  get enhanced() {
    return this.#enhanced;
  }

  downgrade() {
    this.#enhanced = false;
  }

  close() {
    this.downgrade();
    this.piReady = undefined;
    this.onPiText = undefined;
    this.agyHook?.close();
  }

  updateContext(usage: ExternalAgentContextUsage) {
    if (!usage.contextWindow) return;
    // Reserve a reply and use a conservative byte estimate for mixed text.
    // Native occupancy replaces, rather than accumulates with, earlier samples.
    this.#remaining = Math.max(0, usage.contextWindow - usage.usedTokens - 4096) * 2;
  }

  #limit(claim?: string) {
    if (this.client === "pi" && this.#enhanced && this.piReady && !this.piReady()) this.downgrade();
    if (this.client === "antigravity" && this.#enhanced && !this.agyHook?.healthy()) this.downgrade();
    const ready = this.#enhanced && (this.client !== "antigravity" || !!claim)
      && (this.client !== "pi" || !!this.onPiText);
    const { max, plain } = presets[this.client];
    return ready ? max : plain;
  }

  // The optional declaration can narrow a preset, never enlarge it.
  budget(negotiated?: number, claim?: string, tool?: string, mixed = false) {
    const headroom = this.#remaining === undefined ? MCP_TEXT_MAX_BYTES
      : Math.max(mcpTextBudget(), this.#remaining - this.#pending);
    const limit = mixed || (tool && !supportsLargeMcpReply(tool)) ? presets[this.client].plain : this.#limit(claim);
    return Math.min(negotiated ?? MCP_TEXT_MAX_BYTES, limit, headroom);
  }

  reserve(bytes: number) {
    this.#pending += bytes;
    return () => { this.#pending -= bytes; };
  }

  finish(tool: string, args: Record<string, unknown>, claim: string | undefined, body: Reply, budget: number, failed = false): Reply {
    const plain = presets[this.client].plain;
    const single = !failed && !body.isError && body.content.length === 1 && body.content[0]?.type === "text";
    const separators = Math.max(0, body.content.filter(b => b.type === "text").length - 1);
    const room = Math.max(1, Math.min(budget, single ? this.#limit(claim) : plain) - separators);
    const page = fitToolReply(body, room);
    const text = page.content[0]?.text;
    if (this.#remaining !== undefined) {
      this.#remaining = Math.max(0, this.#remaining - page.content.reduce((n, b) => n + Buffer.byteLength(b.text ?? ""), 0));
    }
    if (!single || page.isError || !text || Buffer.byteLength(text) <= plain) return page;
    if (this.agyHook && claim) {
      const small = fitToolReply(body, mcpTextBudget());
      if (small.isError || !small.content[0]?.text) return small;
      const wrapped = this.agyHook.wrap(tool, args, text, small.content[0].text, claim);
      if (Buffer.byteLength(wrapped) > Math.min(plain, room)) return small;
      return { ...page, content: [{ type: "text", text: wrapped }] };
    }
    if (this.client === "pi") {
      try { this.onPiText!(tool, text); }
      catch { this.downgrade(); return fitToolReply(body, plain); }
    }
    return page;
  }
}
