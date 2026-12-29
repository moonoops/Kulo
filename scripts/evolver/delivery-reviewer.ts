import type { Model, Models, ThinkingLevel } from "@earendil-works/pi-ai";
import { zstdDecompressSync } from "node:zlib";
import { canonicalFingerprint } from "../../packages/hub/src/capability-helpers.js";
import type { ReviewDriver } from "../../tests/helpers/evolver-delivery-fixture.js";
import { collectContextTools, lastUserText, toolResults, toolResultText } from "../../tests/helpers/hub-harness.js";

// An isolated test controller supplies one approved Responses transport. This
// module never discovers accounts, opens the user's Hub or starts an experiment.
export type ReviewPlan = {
  models: Models; model: Model<string>; effort: ThinkingLevel;
  signal: AbortSignal; timeoutMs: number; maxCalls: number; endpoint: string;
  send: typeof fetch;
};
type Attempt = {
  sent: boolean; status?: number; request?: string; tools?: string[]; body?: boolean;
  clientMatched?: boolean; serverModel?: "matched" | "different" | "unreadable"; tokens?: number;
  estimatedUSD?: number; elapsedMs?: number; finished?: boolean;
};
type ToolHeader = { name?: string };
type Payload = { model?: string; reasoning?: { effort?: string }; tools?: ToolHeader[];
  input?: { type?: string; role?: string; tools?: ToolHeader[]; content?: string | { text?: string }[];
    call_id?: string; output?: unknown }[] };

// The Responses adapter can return the requested id even when the service
// names a different model. Retain only the comparison, never the event text.
async function serviceModel(response: Response, expected: string): Promise<Attempt["serverModel"]> {
  const events = (await response.clone().text()).split(/\r?\n\r?\n/);
  let matched: Attempt["serverModel"];
  for (const event of events) {
    const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n").trim();
    if (!data || data === "[DONE]") continue;
    const model = JSON.parse(data)?.response?.model;
    if (typeof model !== "string" || !model) continue;
    if (model !== expected) return "different";
    matched = "matched";
  }
  return matched;
}

export function deliveryReviewer(plan: ReviewPlan) {
  const { models, model, effort, signal, maxCalls, timeoutMs, endpoint, send } = plan;
  const { provider, id, api } = model;
  if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      new URL(endpoint).origin !== new URL(model.baseUrl).origin ||
      (api !== "openai-responses" && api !== "openai-codex-responses")) throw new Error("无效的交付对照计划。");
  const attempts: Attempt[] = [];
  const deadline = AbortSignal.timeout(timeoutMs);
  const driver: ReviewDriver = {
    action: "review", timeoutMs,
    async respond(ctx, turn) {
      const active = AbortSignal.any(turn ? [turn, signal, deadline] : [signal, deadline]);
      active.throwIfAborted();
      if (attempts.length && !attempts.at(-1)?.finished) throw new Error("上次请求未核实，已停止对照。");
      if (attempts.length >= maxCalls) throw new Error("已达到本次模型调用上限。");
      if (model.provider !== provider || model.id !== id || model.api !== api) throw new Error("审阅模型已变更。");
      const start = performance.now(), entry: Attempt = { sent: false };
      attempts.push(entry);
      const tools = [...collectContextTools(ctx)].sort();
      const prompt = lastUserText(ctx);
      const results = toolResults(ctx);
      let reported: Promise<Attempt["serverModel"]> | undefined;
      const transport: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.url !== endpoint || request.method !== "POST" || entry.sent) throw new Error("未批准其他请求或重试。");
        const bytes = new Uint8Array(await request.clone().arrayBuffer());
        const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
        const body: Payload = JSON.parse(new TextDecoder().decode(decoded));
        const added = body.input?.flatMap(row => row.type === "additional_tools" ? row.tools ?? [] : []) ?? [];
        const sentTools = [...new Set([...(body.tools ?? []), ...added].map(t => t.name))].sort();
        const last = body.input?.findLast(row => row.role === "user")?.content;
        const user = Array.isArray(last) ? last.map(p => p.text).join("") : last;
        // A quoted tool result in the prompt doesn't count as having seen it.
        const outputs = body.input?.filter(row => row.type === "function_call_output");
        const matched = results.every(r => outputs?.some(o =>
          o.call_id === r.toolCallId.split("|")[0] && o.output === toolResultText(r)));
        if (body.model !== id || body.reasoning?.effort !== effort || user !== prompt || !matched ||
            JSON.stringify(sentTools) !== JSON.stringify(tools)) throw new Error("请求与已选模型、档位、工具或材料不符。");
        entry.request = canonicalFingerprint(body);
        entry.tools = tools;
        entry.body = results.some(r => r.toolName === "kulo_inspect_asset" && !r.isError &&
          JSON.parse(toolResultText(r)).contentProvided === true);
        active.throwIfAborted();
        entry.sent = true;
        const response = await send(request, { signal: active, redirect: "error" });
        entry.status = response.status;
        if (response.ok) reported = serviceModel(response, id).catch(() => "unreadable");
        return response;
      };
      try {
        const answer = await models.streamSimple(model, ctx, { signal: active, transport: "sse", maxRetries: 0,
          reasoning: effort, fetch: transport }).result();
        entry.clientMatched = answer.provider === provider && answer.model === id;
        entry.serverModel = await reported;
        if (answer.responseModel && answer.responseModel !== id) entry.serverModel = "different";
        if (answer.usage?.totalTokens > 0) entry.tokens = answer.usage.totalTokens;
        if (answer.usage?.cost?.total > 0) entry.estimatedUSD = answer.usage.cost.total;
        active.throwIfAborted();
        if (!entry.sent || !entry.status || entry.status < 200 || entry.status >= 300 ||
            !entry.clientMatched || (entry.serverModel && entry.serverModel !== "matched") ||
            (answer.stopReason !== "stop" && answer.stopReason !== "toolUse")) throw new Error("没有核实本次模型请求与答复。");
        entry.finished = true;
        return answer;
      } finally { entry.elapsedMs = Math.round(performance.now() - start); }
    },
  };
  return { driver, attempts };
}
