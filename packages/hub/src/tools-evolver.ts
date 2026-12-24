import { defineExtension } from "@earendil-works/pi-durable";
import { arr, compile, int, opt } from "@earendil-works/pi-schema";
import { MainCheckinScheduleSpecSchema } from "@kulo/protocol";
import { isKuloHttpError } from "./core/errors.js";
import { defineJsonTool, optBool, optEnum, optInt, optStr, optStrArr, strEnum, toolErrorResult, toolObj } from "./core/tool-helpers.js";
import { compact, parseWithSchema } from "./core/validation.js";
import { error, type EvolverInput } from "./evolver-state.js";
import type { EvolverService } from "./evolver.js";
import { specialistSource } from "./specialist-source.js";

const parameters = toolObj({
  action: strEnum(["diagnose", "feedback", "experiment", "schedule", "review", "rollback", "status"]),
  id: optStr("复盘或策略的记录编号"), app_id: optStr("诊断返回的来源编号"),
  digest_ids: optStrArr("纠正时指定一个分拣记录编号"), days: optInt("1–3650"),
  expected_rule_ids: optStrArr("期望命中的订阅。静默或无订阅时填空列表"),
  expected_notify: optBool("无订阅命中仍需常规提醒时填 true"),
  max_calls: optInt("每轮调用上限 4–34，包括提案与复核"), timeout_seconds: optInt("每轮时限 5–600 秒"),
  schedule_kind: optEnum(["daily", "weekly", "interval", "cron"]),
  hour: optInt(), minute: optInt(), timezone: optStr("IANA"),
  days_of_week: opt(arr(int({ minimum: 0, maximum: 6 }))), every_seconds: optInt(), cron_expr: optStr(),
});
const validArguments = compile(parameters).check;

// Both Pi MCP and built-in calls can only propose. Decisions stay on authenticated cards.
export function parseEvolverToolInput(args: unknown): EvolverInput {
  if (!validArguments(args)) throw error("复盘参数无效。", 400);
  const schedule = args.action === "schedule" ? parseWithSchema(MainCheckinScheduleSpecSchema, compact({
    kind: args.schedule_kind, hour: args.hour, minute: args.minute, daysOfWeek: args.days_of_week,
    everySeconds: args.every_seconds, expr: args.cron_expr,
    timezone: args.timezone ?? (args.schedule_kind === "interval" ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone),
  }), { message: "复盘时间或时区无效。" }) : undefined;
  return {
    action: args.action, id: args.id, appIds: args.app_id ? [args.app_id] : undefined,
    digestIds: args.digest_ids, days: args.days, expectedRuleIds: args.expected_rule_ids,
    expectedNotify: args.expected_notify, maxCalls: args.max_calls, timeoutSeconds: args.timeout_seconds, schedule,
  };
}

export function createEvolverTool(get: () => EvolverService) {
  return defineJsonTool({
    name: "kulo_evolve", replay: "unsafe", outputLimits: { maxBytes: 24_000, maxLines: 200 },
    description: [
      "分拣复盘、提醒漏报和误提醒。diagnose 只查记录，先核对同步、订阅和投递。",
      "feedback 按用户指出的一条记录提交纠正，未反馈的静默不能推定为正确。",
      "experiment 单次对照，schedule 周期复盘，均按一个 app_id 限定。status 查状态，review 重开原提案，rollback 请求回退。",
      "只可请求确认卡，用户在原对话确认前不得宣称已执行、已纠正或已采纳。",
    ].join(" "),
    parameters,
    catchError: failure => isKuloHttpError(failure) ? undefined : toolErrorResult("复盘暂时不可用，请检查模型、数据来源或调度状态。"),
    execute: async (args, api, ctx) => {
      const sourceEntryId = await api.commit(tx => specialistSource(tx, api.conversationId, api.taskId), ctx);
      if (!sourceEntryId) throw error("请在当前用户对话中发起复盘。", 403);
      return get().propose(Number(api.conversationId), sourceEntryId, parseEvolverToolInput(args));
    },
  });
}

export const createEvolverExtension = (get: () => EvolverService) =>
  defineExtension({ name: "kulo-evolver", tools: [createEvolverTool(get)] });
