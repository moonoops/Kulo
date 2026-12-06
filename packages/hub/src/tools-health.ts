import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, GenerationTask, hook, ToolTask, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { compile, int, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  APPLE_HEALTH_BASELINE_METRICS, APPLE_HEALTH_BODY_METRICS_V2, APPLE_HEALTH_DAILY_METRIC_KEYS_V2,
  APPLE_HEALTH_TIMESERIES_METRICS, TRAINING_CATEGORIES, TRAINING_MUSCLE_GROUPS, TRAINING_SOURCE_APPS,
  type AppleHealthBaselineMetric, type AppleHealthOwnerConfig, type HealthTrainingLogsQuery,
  type HealthTrainingLogsResponse, type HealthTrainingSession,
} from "@kulo/protocol";
import type { AppleHealthProfileReadOptions } from "./connectors/apple-health-profile.js";
import type { AppleHealthQueryAction, AppleHealthQueryOptions } from "./connectors/apple-health-store.js";
import { optBool, optEnum, toolObj } from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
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
const localDate = str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const parameters = toolObj({
  action: oneOf(READ_ACTIONS),
  date: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD" })),
  from_date: opt(localDate), to_date: opt(localDate),
  source: optEnum(TRAINING_SOURCE_APPS), category: optEnum(TRAINING_CATEGORIES), muscle_group: optEnum(TRAINING_MUSCLE_GROUPS),
  exercise: opt(str({ minLength: 1, maxLength: 120 })), include_sets: optBool(),
  days: opt(int({ minimum: 1, maximum: 365 })),
  metric: optEnum([...new Set([
    ...APPLE_HEALTH_DAILY_METRIC_KEYS_V2, ...APPLE_HEALTH_BODY_METRICS_V2,
    ...APPLE_HEALTH_TIMESERIES_METRICS, ...APPLE_HEALTH_BASELINE_METRICS, "sleep_hours",
  ] as const)]),
  activity_type: opt(str({ minLength: 1, maxLength: 128 })), workout_id: opt(str({ minLength: 1 })),
  include_segments: optBool(), max_points: opt(int({ minimum: 10, maximum: 1000 })), limit: opt(int({ minimum: 1, maximum: 50 })),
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
const textOut = (text: string) => [{ type: "text" as const, text }];
export const healthToolResult = (payload: Record<string, unknown>, isError = false) =>
  ({ output: textOut(JSON.stringify(envelope(payload))), ...(isError ? { isError: true } : {}) });

export function healthToolUnavailable(host: HealthToolAccessPort) {
  if (host.isDegraded?.()) return healthToolResult({ reason: "health_subsystem_degraded", message: "The health subsystem is currently unavailable." }, true);
  const { enabled, aiAccessEnabled } = host.getConfig();
  if (!enabled || !aiAccessEnabled) {
    return healthToolResult({ enabled, aiAccessEnabled, reason: enabled ? "ai_access_disabled" : "health_source_disabled", setupHint: SETUP_HINT });
  }
}
export const healthDataCleared = () => healthToolResult({ reason: "health_data_cleared", message: "Health data was cleared and is no longer available." });
export const healthToolTurnStart = (messages: readonly Message[]): number =>
  messages.findLastIndex((m) => m.role === "user" || (m.role === "assistant" && !m.content.some((b) => b.type === "toolCall"))) + 1;
const mainChatOnly = () => healthToolResult({ reason: "main_chat_required", message: "Apple Health is available in the main chat." }, true);

function boundedRead<T extends { coverage: unknown }>(data: T) {
  const full = envelope({ ...data });
  let longest = 0, limit = Infinity;
  for (;;) {
    const json = JSON.stringify(Number.isFinite(limit) ? { ...full, truncated: true } : full, (key, val: unknown) => {
      if (!Array.isArray(val)) return val;
      longest = Math.max(longest, val.length);
      if (val.length <= limit) return val;
      if (limit >= 2 && (key === "points" || key === "hrSeries")) {
        return Array.from({ length: limit }, (_, i) => val[Math.round(i * (val.length - 1) / (limit - 1))]);
      }
      return val.slice(0, limit);
    });
    if (Buffer.byteLength(json) <= HEALTH_TOOL_LIMITS.maxBytes) return { output: textOut(json) };
    if (!longest || limit === 0) return healthToolResult({ reason: "result_too_large", truncated: true, message: "Try a smaller date window." }, true);
    limit = Math.floor(Math.min(limit, longest) / 2);
  }
}

const isBaselineMetric = (m: string): m is AppleHealthBaselineMetric => APPLE_HEALTH_BASELINE_METRICS.some((v) => v === m);

function read(host: HealthReadPort, args: Static<typeof parameters>) {
  switch (args.action) {
    case "status": { const { enabled, aiAccessEnabled } = host.getConfig(); return boundedRead({ coverage: host.getCoverage(), enabled, aiAccessEnabled }); }
    case "profile_get": return boundedRead({ coverage: host.getCoverage(), profile: host.getProfile({ includeRevisions: true, includeRevisionSnapshots: false }) });
    case "baselines": return boundedRead({
      coverage: host.getCoverage(),
      baselines: host.getBaselines({
        asOfDate: args.date, days: args.days,
        ...(args.metric && isBaselineMetric(args.metric) ? { metrics: [args.metric] } : {}),
      }),
    });
    case "digest": return boundedRead({ coverage: host.getCoverage(), digest: host.getDigest(args.date) });
    case "training_logs": return boundedRead({ coverage: host.getCoverage(), training: host.queryTrainingLogs({
      fromDate: args.from_date, toDate: args.to_date ?? args.date, days: args.days, source: args.source,
      category: args.category, muscleGroup: args.muscle_group, exercise: args.exercise, includeSets: args.include_sets, limit: args.limit,
    }) });
    default: {
      const data = host.query(args.action, {
        date: args.date, days: args.days, metric: args.metric, activityType: args.activity_type,
        workoutId: args.workout_id, includeSegments: args.include_segments, maxPoints: args.max_points, limit: args.limit,
      });
      if (args.action === "workout_detail" && args.workout_id && "workout" in data && data.workout && host.getTrainingSessionsForWorkout) {
        const sessions = "trainingSessions" in data ? data.trainingSessions : undefined;
        const needsHydration = !Array.isArray(sessions) || sessions.some((s) =>
          !Array.isArray(s.workoutLinks) || !Array.isArray(s.exercises)
          || s.exercises.some((e: { sets?: unknown }) => !Array.isArray(e.sets)),
        );
        if (needsHydration) {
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
    if (receiptEpoch === null) return healthToolResult({ reason: "health_data_unavailable", message: "This query had no access to health data." });
    const { clearEpoch } = host.getClearState();
    if (receiptEpoch !== undefined && clearEpoch !== receiptEpoch) return healthDataCleared();
    return { ...read(host, args), details: { ...HEALTH_TOOL_PRIVACY, mode: "read", clearEpoch } };
  } catch { return healthToolResult({ reason: "health_query_failed", message: "The Hub could not read the requested health data." }, true); }
}

export function createHealthToolsExtension(getHealth: () => HealthReadPort) {
  return defineExtension({
    name: "kulo-apple-health",
    tools: [defineTool({
      name: TOOL_NAME, parameters, replay: "safe", outputLimits: HEALTH_TOOL_LIMITS,
      description: "Query private synced Apple Health data (summary, sleep, heart/HRV, workouts, training logs, baselines, digest) and coverage gaps.",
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
            return reply.diagnostics?.some((d) => d.code === "invalid_arguments")
              ? healthToolResult({ reason: "invalid_health_query" }, true) : undefined;
          }
          const r = reply.details;
          if (!isRecord(r) || r.dataSource !== HEALTH_TOOL_PRIVACY.dataSource) return;
          return {
            output: [],
            details: {
              ...HEALTH_TOOL_PRIVACY, mode: "read", conversationId: Number(api.conversationId),
              ...(typeof r.clearEpoch === "number" ? { clearEpoch: r.clearEpoch } : {}),
            },
          };
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          const start = healthToolTurnStart(messages), queries = new Map<string, Static<typeof parameters>>();
          for (const msg of messages.slice(start)) {
            if (msg.role !== "assistant") continue;
            for (const b of msg.content) {
              if (b.type === "toolCall" && b.name === TOOL_NAME && validArguments(b.arguments) && READ_ACTIONS_SET.has(b.arguments.action)) {
                queries.set(b.id, b.arguments);
              }
            }
          }
          if (!queries.size) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          return {
            messages: messages.map((msg, i) => {
              if (i < start || msg.role !== "toolResult" || msg.toolName !== TOOL_NAME || msg.isError) return msg;
              const r = msg.details;
              if (!isRecord(r) || r.dataSource !== HEALTH_TOOL_PRIVACY.dataSource || r.mode === "write" || r.conversationId !== Number(api.conversationId)) {
                return msg;
              }
              const args = queries.get(msg.toolCallId);
              if (!args || (r.clearEpoch !== undefined && typeof r.clearEpoch !== "number")) return msg;
              const epoch = (r.clearEpoch as number | undefined) ?? (r.mode === "read" ? null : 0);
              const res = allowed && !isSettings ? executeQuery(getHealth(), args, epoch) : mainChatOnly();
              return { ...msg, content: res.output ?? [], isError: res.isError ?? false };
            }),
          };
        },
      }),
    ],
  });
}
