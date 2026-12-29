import { defineExtension } from "@earendil-works/pi-durable";
import { arr, compile, int, opt } from "@earendil-works/pi-schema";
import { MainCheckinScheduleSpecSchema } from "@kulo/protocol";
import { isKuloHttpError } from "./core/errors.js";
import { defineJsonTool, jsonToolResult, optBool, optEnum, optInt, optNum, optStr, optStrArr, rawToolResult, strEnum, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { compact, parseWithSchema } from "./core/validation.js";
import { error, type EvolverInput } from "./evolver-state.js";
import type { EvolverService } from "./evolver.js";
import { reviewBytes } from "./evolver-observation.js";
import { specialistSource } from "./specialist-source.js";

const parameters = toolObj({
  action: strEnum(["observe", "diagnose", "feedback", "experiment", "schedule", "review", "rollback", "status"]),
  id: optStr(), app_id: optStr(), digest_ids: optStrArr(), days: optInt(),
  include_delivery_replies: optBool(),
  candidate_instructions: optStr("仅 experiment 指定分拣原文，≤1200字，勿含私密样本"),
  expected_rule_ids: optStrArr("期望命中的订阅，无则[]"),
  expected_notify: optBool("无命中也提醒"),
  max_calls: optInt(), timeout_seconds: optInt(), max_total_calls: optInt(),
  max_cost_usd: optNum("硬金额上限，不能保证则停，勿省略或替换"),
  schedule_kind: optEnum(["daily", "weekly", "interval", "cron"]),
  hour: optInt(), minute: optInt(), timezone: optStr("IANA"),
  days_of_week: opt(arr(int({ minimum: 0, maximum: 6 }))), every_seconds: optInt(), cron_expr: optStr(),
});
const validArguments = compile(parameters).check;

// Both Pi MCP and built-in calls can only propose. Decisions stay on authenticated cards.
export function parseEvolverToolInput(args: unknown): EvolverInput {
  if (!validArguments(args)) throw error("复盘参数无效。", 400);
  if (args.candidate_instructions !== undefined && (args.action !== "experiment" ||
      typeof args.candidate_instructions !== "string" || !args.candidate_instructions.trim() ||
      args.candidate_instructions.length > 1200)) throw error("只有单次试验可指定候选说明，限 1 至 1200 字。", 400);
  if (args.action === "observe") {
    if (Object.keys(args).some(k => k !== "action" && k !== "days" && k !== "include_delivery_replies") ||
        (args.days != null && (args.days < 1 || args.days > 365))) throw error("只读复盘仅可指定最近 1 至 365 天。", 400);
    return args.include_delivery_replies
      ? { action: args.action, days: args.days ?? 7, includeDeliveryReplies: true }
      : { action: args.action, days: args.days ?? 7 };
  }
  if (args.include_delivery_replies !== undefined) throw error("复盘参数无效。", 400);
  const schedule = args.action === "schedule" ? parseWithSchema(MainCheckinScheduleSpecSchema, compact({
    kind: args.schedule_kind, hour: args.hour, minute: args.minute, daysOfWeek: args.days_of_week,
    everySeconds: args.every_seconds, expr: args.cron_expr,
    timezone: args.timezone ?? (args.schedule_kind === "interval" ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone),
  }), { message: "复盘时间或时区无效。" }) : undefined;
  return {
    action: args.action, id: args.id, appIds: args.app_id ? [args.app_id] : undefined,
    ...(args.candidate_instructions !== undefined ? { candidateInstructions: args.candidate_instructions } : {}),
    digestIds: args.digest_ids, days: args.days, expectedRuleIds: args.expected_rule_ids,
    expectedNotify: args.expected_notify, maxCalls: args.max_calls, maxTotalCalls: args.max_total_calls,
    maxCostUSD: args.max_cost_usd, timeoutSeconds: args.timeout_seconds, schedule,
  };
}

export function createEvolverTool(get: () => EvolverService) {
  return defineJsonTool({
    name: "kulo_evolve", replay: "unsafe", outputLimits: { maxBytes: reviewBytes, maxLines: 200 },
    description: "observe 仅限 Evolver 私聊1–365天，其余1–3650天。diagnose 查分拣，feedback 纠正单条，沉默不算认可。" +
      "单来源 experiment 对照或 schedule 定期复盘。每轮4–34次、5–600秒，含提案、复核、无回执。" +
      "status 按 id 查对照得分、失败、实际分拣，review 重开卡或停止，rollback 请求回退。复盘、试验、采纳分别确认。",
    parameters,
    catchError: failure => isKuloHttpError(failure) ? undefined : toolErrorResult("复盘暂时不可用，请检查模型、数据来源或调度状态。"),
    execute: async (args, api, ctx) => {
      const sourceEntryId = await api.commit(tx => specialistSource(tx, api.conversationId, api.taskId), ctx);
      if (!sourceEntryId) throw error("请在当前用户对话中发起复盘。", 403);
      const result = await get().propose(Number(api.conversationId), sourceEntryId, parseEvolverToolInput(args), ctx.abortSignal);
      if (args.action === "observe" && "result" in result) {
        return rawToolResult(jsonToolResult(result.result, { details: compact({ privateContext: true, historyWindowKey: result.grant }) }));
      }
      return result;
    },
  });
}

export const createEvolverExtension = (get: () => EvolverService) =>
  defineExtension({ name: "kulo-evolver", tools: [createEvolverTool(get)] });
