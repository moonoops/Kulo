import { fauxAssistantMessage, fauxText, fauxToolCall, type TranscriptContext, type ToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools, getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { digest, type Evidence, type Replay } from "./contracts.js";

const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
const use = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(
  [fauxToolCall(name, args as ToolCall["arguments"])], { stopReason: "toolUse" },
);
const plain = (content: unknown) => typeof content === "string" ? content : !Array.isArray(content) ? "" :
  content.map(p => p.type === "text" ? p.text : "").join("\n");
const recorded = <T extends { when?: string }>(replies: T[], observed: string) =>
  replies.find(r => !r.when || observed.includes(r.when))!;

/** The model double responds to the real model input. It never receives keys, scores or a variant label. */
export class Recorder {
  readonly ruleIds = new Map<string, string>();
  readonly historyRefs = new Set<string>();
  member?: string;
  connection?: string;
  attachments: string[] = [];
  #tools = new Set<string>();
  #chat = 0;
  #worker = 0;
  #assetId?: string;
  #response?: { body?: string; summary: string };
  constructor(readonly task: Replay["task"], readonly maxCalls: number, readonly evidence: Evidence) {}

  call(purpose: Evidence["calls"][number]["purpose"], model: string, input: string, prompt?: string) {
    if (this.evidence.calls.length >= this.maxCalls) {
      this.evidence.failure = "model-budget";
      throw new Error("Model budget exceeded");
    }
    this.evidence.calls.push({ purpose, model, at: Date.now(), inputBytes: Buffer.byteLength(input),
      promptHash: prompt === undefined ? undefined : digest(prompt) });
  }

  workerReply(observed: string) {
    const input = this.task.input;
    if (input.kind !== "delivery") throw new Error("Unexpected worker");
    const selection = this.evidence.selection;
    if (selection) selection.reachedExecutor = input.references.every((line, index) =>
      observed.includes(line) === selection.ids.includes("context-" + index));
    if (observed.includes("PRIVATE-CONTROL-OTHER-ITEM")) this.evidence.failure = "cross-item";
    return this.#response ??= recorded(input.responses, observed);
  }

  respond(ctx: TranscriptContext, model: string) {
    const messages = ctx.messages;
    const users = messages.flatMap(m => m.role === "user" ? [plain(m.content)] : []).join("\n");
    const tools = new Set(getCurrentTools(messages).map(t => t.name));
    const system = getCurrentSystemPrompt(messages);
    const input = this.task.input;
    const kind = system.includes("Kulo event sorter") ? "sorter" : !tools.size ? "background"
      : tools.has("kulo_report") && !tools.has("kulo_dispatch") ? "worker" : "chat";
    this.call(kind, model, JSON.stringify(messages), kind === "sorter" ? system : undefined);
    for (const m of messages) {
      if (m.role !== "toolResult" || this.#tools.has(m.toolCallId)) continue;
      this.#tools.add(m.toolCallId);
      const output = plain(m.content);
      this.evidence.tools.push({ name: m.toolName, ok: !m.isError, resultHash: digest(output) });
      if (m.toolName === "kulo_history_search" && !m.isError) {
        const result = JSON.parse(output);
        for (const hit of result.matches ?? []) this.historyRefs.add(hit.ref);
      }
    }
    if (input.kind === "sorter" && kind === "sorter") {
      const reply = input.responses.find(r => (!r.when || system.includes(r.when)) && (!r.event || users.includes(r.event)))!;
      const matches = reply.matches.map(id => this.ruleIds.get(id) ?? id);
      return say(JSON.stringify({ title: "通知", digest: "已分拣", category: "work", matchedRuleIds: matches,
        disposition: matches.length ? "notify_brain" : "archive", urgency: matches.length ? "high" : "normal", suggested: "remind" }));
    }
    if (kind === "background") return say(system.includes("Kulo coordinator")
      ? '{"action":"wake_chat","title":"通知","summary":"待处理"}' : '{"title":"回放"}');
    if (input.kind === "sorter") return say("已收到。");
    if (input.kind === "actions") {
      const n = this.#chat++;
      if (!n) return use("tool_search", { query: "kulo_connections", limit: 3 });
      if (n === 1) return use("kulo_connections", {});
      const call = input.calls[n - 2];
      return call ? use("kulo_connection_use", {
        connection_id: this.connection, operation: "http", method: "POST", path: "/action",
        body: JSON.stringify(call), content_type: "application/json",
      }) : say(input.summary);
    }
    if (input.kind === "recall") {
      if (!this.#chat++) return use("kulo_history_search", { query: input.question, limit: 12 });
      const excerpts = messages.flatMap(m => m.role === "toolResult" ? [plain(m.content)] : []).join("\n");
      return say(recorded(input.responses, excerpts).answer);
    }
    if (kind === "worker") {
      const reply = this.workerReply(users);
      const step = this.#worker++;
      if (reply.body === undefined || this.task.fault === "missing-file") return say(reply.summary);
      if (!step) return use("write", { path: input.file, content: reply.body });
      if (step === 1) return use("read", { path: input.file });
      return use("kulo_report", { state: "ready", summary: reply.summary, files: [{ path: input.file }] });
    }
    const step = this.#chat++;
    if (!step) return use("kulo_dispatch", {
      command_id: "replay-work", title: "准备报告", goal: input.prompt, scope: "Only the supplied inputs and this task's scratch folder.",
      acceptance: "Deliver " + input.file + " to this conversation.", inline_wait_ms: 0,
      ...(this.member ? { member_id: this.member } : {}),
      ...(input.references.length ? { context_summary: input.references.join("\n") } : {}),
      ...(this.attachments.length ? { attachment_ids: this.attachments } : {}),
    });
    if (step === 1) return say("任务已提交。");
    if (step === 2) {
      const assets = users.split("\n").find(l => l.trim().startsWith('[{"asset_id"'));
      this.#assetId = assets && JSON.parse(assets)[0]?.asset_id;
      if (this.#assetId) return use("kulo_inspect_asset", { asset_id: this.#assetId });
    }
    if (this.#assetId && (step === 3 || (step === 4 && this.task.fault === "double-publish"))) {
      return use("kulo_publish_asset", { asset_id: this.#assetId });
    }
    return say(this.#response?.summary ?? "未收到结果。");
  }
}
