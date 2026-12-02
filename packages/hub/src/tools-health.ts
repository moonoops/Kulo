import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, GenerationTask, hook, ToolTask, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { bool, compile, int, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  APPLE_HEALTH_BASELINE_METRICS, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  APPLE_HEALTH_TIMESERIES_METRICS, TRAINING_CATEGORIES, TRAINING_MUSCLE_GROUPS, TRAINING_SOURCE_APPS,
  type AppleHealthBaselineMetric, type AppleHealthOwnerConfig, type HealthTrainingLogsQuery,
  type HealthTrainingLogsResponse, type HealthTrainingSession,
} from "@kulo/protocol";
import type { AppleHealthProfileReadOptions } from "./connectors/apple-health-profile.js";
import type { AppleHealthQueryAction, AppleHealthQueryOptions } from "./connectors/apple-health-store.js";
import { isMainOrchestratorApi } from "./settings-doc.js";

const TOOL_NAME = "kulo_apple_health";
export const HEALTH_TOOL_LIMITS = { maxBytes: 24_000, maxLines: 200 };
export const HEALTH_TOOL_PRIVACY = { dataSource: "apple-health", sensitive: true, excludeFromMemory: true } as const;
const DISCLAIMER = "Apple Health wellness telemetry; not medical advice or diagnosis.";
const SETUP_HINT = "The owner can enable Apple Health and AI access in Settings → Connections → Apps → Apple Health.";
const READ_ACTIONS = [
  "status", "summary", "trends", "sleep", "sleep_stages", "workouts", "workout_detail",
  "timeseries", "profile_get", "baselines", "digest", "training_logs",
] as const;
const READ_ACTIONS_SET: ReadonlySet<string> = new Set(READ_ACTIONS);
const localDate = str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Local date (YYYY-MM-DD)." });
const parameters = obj({
  action: oneOf(READ_ACTIONS),
  date: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last local date in the window (YYYY-MM-DD)." })),
  from_date: opt(localDate), to_date: opt(localDate),
  source: opt(oneOf(TRAINING_SOURCE_APPS)), category: opt(oneOf(TRAINING_CATEGORIES)),
  muscle_group: opt(oneOf(TRAINING_MUSCLE_GROUPS)), exercise: opt(str({ minLength: 1, maxLength: 120 })),
  include_sets: opt(bool()),
  days: opt(int({ minimum: 1, maximum: 365, description: "Number of days to include." })),
  metric: opt(oneOf([...new Set([...APPLE_HEALTH_DAILY_METRIC_KEYS_V2, ...APPLE_HEALTH_BODY_METRICS_V2,
    ...APPLE_HEALTH_TIMESERIES_METRICS, ...APPLE_HEALTH_BASELINE_METRICS, "sleep_hours"] as const)])),
  activity_type: opt(str({ minLength: 1, maxLength: 128, description: "Workout activity, such as running." })),
  workout_id: opt(str({ minLength: 1, description: "Workout UUID for workout_detail." })),
  include_segments: opt(bool()),
  max_points: opt(int({ minimum: 10, maximum: 1000 })),
  limit: opt(int({ minimum: 1, maximum: 50 })),
});
const validArguments = compile(parameters).check;

export interface HealthToolAccessPort {
  getConfig(): Pick<AppleHealthOwnerConfig, "enabled" | "aiAccessEnabled">;
  isDegraded?(): boolean;
  getClearState(): { clearEpoch: number };
}

interface HealthReadPort extends HealthToolAccessPort {
  getCoverage(): unknown;
  getProfile(options: AppleHealthProfileReadOptions): unknown;
  getBaselines(options: { asOfDate?: string; days?: number; metrics?: readonly AppleHealthBaselineMetric[] }): unknown;
  getDigest(date?: string): unknown;
  queryTrainingLogs(query?: HealthTrainingLogsQuery): HealthTrainingLogsResponse;
  getTrainingSessionsForWorkout?(workoutHkUuid: string): HealthTrainingSession[];
  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions): { coverage: unknown };
}

const envelope = (payload: Record<string, unknown>) => ({ ...HEALTH_TOOL_PRIVACY, disclaimer: DISCLAIMER, coverage: null, ...payload });
const textOutput = (text: string) => [{ type: "text" as const, text }];

export function healthToolResult(payload: Record<string, unknown>, isError = false) {
  return { output: textOutput(JSON.stringify(envelope(payload))), ...(isError ? { isError: true } : {}) };
}

export function healthToolUnavailable(host: HealthToolAccessPort) {
  if (host.isDegraded?.()) return healthToolResult({
    reason: "health_subsystem_degraded", message: "The health subsystem is currently unavailable.",
  }, true);
  const { enabled, aiAccessEnabled } = host.getConfig();
  if (!enabled || !aiAccessEnabled) return healthToolResult({
    enabled, aiAccessEnabled, reason: enabled ? "ai_access_disabled" : "health_source_disabled", setupHint: SETUP_HINT,
  });
}

export function healthDataCleared() {
  return healthToolResult({ reason: "health_data_cleared", message: "Health data was cleared and is no longer available." });
}

export function healthToolTurnStart(messages: readonly Message[]): number {
  return messages.findLastIndex(message => message.role === "user" ||
    (message.role === "assistant" && !message.content.some(block => block.type === "toolCall"))) + 1;
}

function mainChatOnly() {
  return healthToolResult({ reason: "main_chat_required", message: "Apple Health is available in the main chat." }, true);
}

function boundedRead<T extends { coverage: unknown }>(data: T) {
  const full = envelope({ ...data });
  let longestArray = 0;
  let limit = Infinity;
  for (;;) {
    const json = JSON.stringify(Number.isFinite(limit) ? { ...full, truncated: true } : full, (key, value: unknown) => {
      if (!Array.isArray(value)) return value;
      longestArray = Math.max(longestArray, value.length);
      if (value.length <= limit) return value;
      if (limit >= 2 && (key === "points" || key === "hrSeries")) {
        // Preserve both ends of the curve; the query's aggregates still describe the full window.
        return Array.from({ length: limit }, (_, i) => value[Math.round(i * (value.length - 1) / (limit - 1))]);
      }
      return value.slice(0, limit);
    });
    if (Buffer.byteLength(json) <= HEALTH_TOOL_LIMITS.maxBytes) return { output: textOutput(json) };
    if (!longestArray || limit === 0) {
      return healthToolResult({ reason: "result_too_large", truncated: true, message: "Try a smaller date window." }, true);
    }
    limit = Math.floor(Math.min(limit, longestArray) / 2);
  }
}

function isBaselineMetric(metric: string): metric is AppleHealthBaselineMetric {
  return APPLE_HEALTH_BASELINE_METRICS.some(value => value === metric);
}

function read(host: HealthReadPort, args: Static<typeof parameters>) {
  switch (args.action) {
    case "status": {
      const { enabled, aiAccessEnabled } = host.getConfig();
      return boundedRead({ coverage: host.getCoverage(), enabled, aiAccessEnabled });
    }
    case "profile_get": return boundedRead({ coverage: host.getCoverage(), profile: host.getProfile({
      includeRevisions: true, includeRevisionSnapshots: false,
    }) });
    case "baselines": return boundedRead({ coverage: host.getCoverage(), baselines: host.getBaselines({
      asOfDate: args.date, days: args.days, ...(args.metric && isBaselineMetric(args.metric) ? { metrics: [args.metric] } : {}),
    }) });
    case "digest": return boundedRead({ coverage: host.getCoverage(), digest: host.getDigest(args.date) });
    case "training_logs": return boundedRead({ coverage: host.getCoverage(), training: host.queryTrainingLogs({
      fromDate: args.from_date, toDate: args.to_date ?? args.date, days: args.days, source: args.source, category: args.category,
      muscleGroup: args.muscle_group, exercise: args.exercise, includeSets: args.include_sets, limit: args.limit,
    }) });
    default: {
      const data = host.query(args.action, {
        date: args.date, days: args.days, metric: args.metric, activityType: args.activity_type, workoutId: args.workout_id,
        includeSegments: args.include_segments, maxPoints: args.max_points, limit: args.limit,
      });
      if (args.action === "workout_detail" && args.workout_id && "workout" in data && data.workout && host.getTrainingSessionsForWorkout) {
        const sessions = "trainingSessions" in data ? data.trainingSessions : undefined;
        if (!Array.isArray(sessions) || sessions.some(session => !Array.isArray(session.workoutLinks) || !Array.isArray(session.exercises) ||
            session.exercises.some((exercise: { sets?: unknown }) => !Array.isArray(exercise.sets)))) {
          return boundedRead({ ...data, trainingSessions: host.getTrainingSessionsForWorkout(args.workout_id) });
        }
      }
      return boundedRead(data);
    }
  }
}

function executeQuery(host: HealthReadPort, args: Static<typeof parameters>, receiptEpoch?: number | null): ToolExecutionResult {
  try {
    const unavailable = healthToolUnavailable(host);
    if (unavailable) return { ...unavailable, details: { ...HEALTH_TOOL_PRIVACY, mode: "read" } };
    // A v2 receipt without an epoch belongs to a query denied before SQLite was accessed.
    if (receiptEpoch === null) return healthToolResult({ reason: "health_data_unavailable", message: "This query had no access to health data." });
    const { clearEpoch } = host.getClearState();
    if (receiptEpoch !== undefined && clearEpoch !== receiptEpoch) return healthDataCleared();
    return { ...read(host, args), details: { ...HEALTH_TOOL_PRIVACY, mode: "read", clearEpoch } };
  } catch {
    // SQLite diagnostics can contain source data.
    return healthToolResult({ reason: "health_query_failed", message: "The Hub could not read the requested health data." }, true);
  }
}

export function createHealthToolsExtension(getHealth: () => HealthReadPort) {
  return defineExtension({
    name: "kulo-apple-health",
    tools: [defineTool({
      name: TOOL_NAME,
      description: "Query private synced Apple Health wellness data and report coverage gaps. 关键词：Apple Health HealthKit 健康 步数 热量 心率 HRV 血氧 睡眠 锻炼 体重 趋势 呼吸频率 心率曲线 睡眠分期 腕温 健康档案 基线 恢复 血压 血糖 训练记录 动作 组数 重量 训记 e1RM",
      parameters, replay: "safe", deferred: true, outputLimits: HEALTH_TOOL_LIMITS,
      execute: async (args, api, context) => {
        const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
        if (!allowed || isSettings) return mainChatOnly();
        if (!validArguments(args)) return healthToolResult({ reason: "invalid_health_query" }, true);
        return executeQuery(getHealth(), args);
      },
    })],
    hooks: [
      hook(ToolTask, {
        afterTool: (call, reply, api) => {
          if (call.name !== TOOL_NAME) return;
          if (reply.isError) {
            if (reply.diagnostics?.some(diagnostic => diagnostic.code === "invalid_arguments")) {
              return healthToolResult({ reason: "invalid_health_query" }, true);
            }
            return;
          }
          const receipt = reply.details;
          if (!receipt || typeof receipt !== "object" || !("dataSource" in receipt) || receipt.dataSource !== HEALTH_TOOL_PRIVACY.dataSource) return;
          return { output: [], details: { ...HEALTH_TOOL_PRIVACY, mode: "read", conversationId: Number(api.conversationId),
            ...(typeof receipt.clearEpoch === "number" ? { clearEpoch: receipt.clearEpoch } : {}) } };
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          const start = healthToolTurnStart(messages);
          const queries = new Map<string, Static<typeof parameters>>();
          for (const message of messages.slice(start)) {
            if (message.role !== "assistant") continue;
            for (const block of message.content) {
              if (block.type === "toolCall" && block.name === TOOL_NAME && validArguments(block.arguments) &&
                  READ_ACTIONS_SET.has(block.arguments.action)) queries.set(block.id, block.arguments);
            }
          }
          if (!queries.size) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          return { messages: messages.map((message, index) => {
            if (index < start || message.role !== "toolResult" || message.toolName !== TOOL_NAME || message.isError) return message;
            const receipt = message.details;
            if (!receipt || typeof receipt !== "object" || !("dataSource" in receipt) || receipt.dataSource !== HEALTH_TOOL_PRIVACY.dataSource ||
                receipt.mode === "write" || receipt.conversationId !== Number(api.conversationId)) return message;
            const args = queries.get(message.toolCallId);
            if (!args || (receipt.clearEpoch !== undefined && typeof receipt.clearEpoch !== "number")) return message;
            // Legacy receipts predate epoch stamping; they are safe only before the first clear.
            const epoch = receipt.clearEpoch ?? (receipt.mode === "read" ? null : 0);
            const read = allowed && !isSettings ? executeQuery(getHealth(), args, epoch) : mainChatOnly();
            return { ...message, content: read.output ?? [], isError: read.isError ?? false };
          }) };
        },
      }),
    ],
  });
}
