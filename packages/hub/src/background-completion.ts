import type { Api, AssistantMessage, Model, UserMessage } from "@earendil-works/pi-ai";
import { thinkingBudgetForLevel } from "@earendil-works/pi-ai/api/simple-options";
import type { MainBrainConfig, ExternalAgentResponse } from "@kulo/protocol";
import type { InferenceDiagnostic } from "./background-inference-diagnostics.js";
import { estimateBudgetMessageTokens } from "./context-token-estimate.js";
import { THINKING_MAP_KEYS } from "./provider-connections.js";
import { ZERO_TOOL_THINKING_HEADROOM_TOKENS } from "./zero-tool-thinking.js";

type Result = Extract<ExternalAgentResponse, { type: "model_completion" }>;

function invalid(code: string, stop?: string): never {
  throw Object.assign(new Error(code), { code, stop });
}

// maxTokens at the call site estimates the answer. Pi accounts for thinking
// under the same ceiling. Its allowance never changes the chosen effort.
// Pi backstage calls share the same reasoning ceiling as other Pi calls.
// Other installed review adapters keep their own reservation.
function allowance(effort?: string, purpose?: string) {
  const level = THINKING_MAP_KEYS.find(key => key === effort);
  if ((purpose && purpose !== "backstage_review") || !level || level === "off") return ZERO_TOOL_THINKING_HEADROOM_TOKENS;
  const tokens = thinkingBudgetForLevel(level);
  // Pi's estimate maps xhigh/max to high even when the provider honors
  // the higher effort. Leave room for that effort on an independent review.
  return purpose === "backstage_review" && (level === "xhigh" || level === "max") ? tokens * 2 : tokens;
}

export function installedBudget(brain: MainBrainConfig, input: {
  systemPrompt: string; userContent: string; maxTokens?: number; purpose?: string; trace: InferenceDiagnostic;
}) {
  const requested = input.maxTokens ?? 1200;
  const thinking = (brain.provider === "acp:pi" || input.purpose === "backstage_review") && brain.thinkingLevel !== "off";
  const effort = brain.provider === "acp:pi" ? brain.thinkingLevel : undefined;
  const maxTokens = Math.min(65_536, requested + (thinking ? allowance(effort, input.purpose) : 0));
  input.trace.budget(requested, maxTokens);
  if (input.systemPrompt.length > 64_000 || input.userContent.length > 256_000) invalid("assistant_model_input_length");
  return maxTokens;
}

export function directBudget(model: Model<Api>, systemPrompt: string, content: UserMessage["content"],
  requested: number, thinking: boolean, trace: InferenceDiagnostic, effort?: string, purpose?: string) {
  const target = requested + (thinking ? allowance(effort, purpose) : 0);
  const estimate = 64 + [systemPrompt, content].reduce<number>((n, part) =>
    n + estimateBudgetMessageTokens({ role: "user", content: part, timestamp: 0 }), 0);
  const remaining = model.contextWindow > 0 ? model.contextWindow - estimate : target;
  const maxTokens = Math.min(target, model.maxTokens > 0 ? model.maxTokens : target, remaining);
  trace.budget(requested, target, maxTokens > 0 ? maxTokens : undefined);
  if (maxTokens < 1) invalid("assistant_model_input_length");
  return maxTokens;
}

export function installedResult(result: Result, trace: InferenceDiagnostic) {
  trace.usage(result.tokens, result.effectiveMaxTokens, result.completionUsage);
  switch (result.failure) {
    case "input_length": return invalid("assistant_model_input_length");
    case "output_length": return invalid("assistant_model_output_length");
    case "empty": return invalid("assistant_model_invalid_response", "empty");
    case "upstream": return invalid("assistant_model_request_failed");
    case "invalid_response": return invalid("assistant_model_invalid_response");
  }
  return result.text;
}

export function directResult(msg: AssistantMessage, multimodal: boolean) {
  if (msg.stopReason === "length") invalid("assistant_model_output_length");
  const text = msg.content.filter(p => p.type === "text").map(p => p.text).join("\n");
  const code = multimodal ? "assistant_multimodal_invalid_response" : "assistant_model_invalid_response";
  if (msg.stopReason !== "stop" || msg.content.some(p => p.type === "toolCall")) invalid(code);
  if (!text.trim()) invalid(code, "empty");
  return text;
}

export function localResult(body: unknown, trace: InferenceDiagnostic, usage: { totalTokens?: number; output?: number }) {
  const first = (body as { choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }> })?.choices?.[0];
  const content = first?.message?.content;
  trace.usage(usage.totalTokens, undefined, {
    stop: first?.finish_reason === "stop" || first?.finish_reason === "length" ? first.finish_reason : "other",
    hasText: typeof content === "string" && !!content.trim(), outputTokens: usage.output,
  });
  if (first?.finish_reason === "length") invalid("assistant_model_output_length");
  if ((first?.finish_reason !== undefined && first.finish_reason !== "stop") || typeof content !== "string") {
    invalid("assistant_model_invalid_response");
  }
  if (!content.trim()) invalid("assistant_model_invalid_response", "empty");
  return content;
}
