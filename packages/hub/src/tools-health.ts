import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, ToolTask, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { compile, int, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import * as P from "@kulo/protocol";
import type { AppleHealthProfileReadOptions } from "./connectors/apple-health-profile.js";
import type { AppleHealthQueryAction, AppleHealthQueryOptions } from "./connectors/apple-health-store.js";
import { defineJsonTool, optBool, optEnum, rawToolResult, toolObj } from "./core/tool-helpers.js";
import { isRecord } from "./core/validation.js";
import { privateConnectionChat } from "./connection-access.js";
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
export const HEALTH_LOCAL_DATE_SCHEMA = str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const parameters = toolObj({
  action: oneOf(READ_ACTIONS), date: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD" })),
  from_date: opt(HEALTH_LOCAL_DATE_SCHEMA), to_date: opt(HEALTH_LOCAL_DATE_SCHEMA),
  source: optEnum(P.TRAINING_SOURCE_APPS), category: optEnum(P.TRAINING_CATEGORIES), muscle_group: optEnum(P.TRAINING_MUSCLE_GROUPS),
  exercise: opt(str({ minLength: 1, maxLength: 120 })), include_sets: optBool(), days: opt(int({ minimum: 1, maximum: 365 })),
  metric: optEnum([...new Set([
    ...P.APPLE_HEALTH_DAILY_METRIC_KEYS_V2, ...P.APPLE_HEALTH_BODY_METRICS_V2,
    ...P.APPLE_HEALTH_TIMESERIES_METRICS, ...P.APPLE_HEALTH_BASELINE_METRICS, "sleep_hours",
  ] as const)]),
  activity_type: opt(str({ minLength: 1, maxLength: 128 })), workout_id: opt(str({ minLength: 1 })),
  include_segments: optBool(), max_points: opt(int({ minimum: 10, maximum: 1000 })), limit: opt(int({ minimum: 1, maximum: 50 })),
});
const validArguments = compile(parameters).check;
export { parameters as healthReadSchema };

export interface HealthToolAccessPort {
  getConfig(): Pick<P.AppleHealthOwnerConfig, "enabled" | "aiAccessEnabled">;
  isDegraded?(): boolean;
  getClearState(): { clearEpoch: number };
}
export interface HealthReadPort extends HealthToolAccessPort {
  getExtConfig?(): Pick<P.AppleHealthExtConfig, "sourceState" | "consentRevision" | "extAllowedCategories">;
  getCoverage(): unknown;
  getProfile(options: AppleHealthProfileReadOptions): unknown;
  getBaselines(options: { asOfDate?: string; days?: number; metrics?: readonly P.AppleHealthBaselineMetric[] }): unknown;
  getDigest(date?: string): unknown;
  queryTrainingLogs(query?: P.HealthTrainingLogsQuery): P.HealthTrainingLogsResponse;
  getTrainingSessionsForWorkout?(workoutHkUuid: string): P.HealthTrainingSession[];
  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions): { coverage: unknown };
}

const envelope = (payload: Record<string, unknown>) => ({ ...HEALTH_TOOL_PRIVACY, disclaimer: DISCLAIMER, coverage: null, ...payload });
export const healthTextOut = (text: string) => [{ type: "text" as const, text }];
export const healthToolResult = (payload: Record<string, unknown>, isError = false) =>
  ({ output: healthTextOut(JSON.stringify(envelope(payload))), ...(isError ? { isError: true } : {}) });
export const healthErr = (reason: string, message?: string) => healthToolResult(message ? { reason, message } : { reason }, true);
export function healthToolUnavailable(host: HealthToolAccessPort) {
  if (host.isDegraded?.()) return healthErr("health_subsystem_degraded", "The health subsystem is currently unavailable.");
  const { enabled, aiAccessEnabled } = host.getConfig();
  if (!enabled || !aiAccessEnabled) {
    return healthToolResult({
      enabled, aiAccessEnabled, reason: enabled ? "ai_access_disabled" : "health_source_disabled", setupHint: SETUP_HINT,
    });
  }
}
export const healthDataCleared = () =>
  healthToolResult({ reason: "health_data_cleared", message: "Health data was cleared and is no longer available." });
export const healthToolTurnStart = (messages: readonly Message[]): number =>
  messages.findLastIndex((m) => m.role === "user" || (m.role === "assistant" && !m.content.some((b) => b.type === "toolCall"))) + 1;
export const isMainHealthChat = async (api: Parameters<typeof isMainOrchestratorApi>[0], context: Context) => {
  const { allowed, isSettings, state } = await isMainOrchestratorApi(api, context);
  return allowed && !isSettings && privateConnectionChat(state, Number(api.conversationId));
};
export function healthAfterToolBase(
  reply: { isError?: boolean; details?: unknown; diagnostics?: ReadonlyArray<{ code?: string }> },
  invalidErr: () => ToolExecutionResult,
) {
  if (reply.isError) return reply.diagnostics?.some((d) => d.code === "invalid_arguments") ? invalidErr() : undefined;
  const r = reply.details;
  return isRecord(r) && r.dataSource === HEALTH_TOOL_PRIVACY.dataSource ? r : undefined;
}
export function mapHealthToolReplay(
  messages: readonly Message[], start: number, toolName: string, convId: number,
  onMatch: (msg: Extract<Message, { role: "toolResult" }>, details: Record<string, unknown>) => Message,
): Message[] {
  return messages.map((msg, i) => {
    if (i < start || msg.role !== "toolResult" || msg.toolName !== toolName || msg.isError) return msg;
    const d = msg.details;
    if (!isRecord(d) || d.dataSource !== HEALTH_TOOL_PRIVACY.dataSource || d.conversationId !== convId) return msg;
    return onMatch(msg, d);
  });
}
const mainChatOnly = () => healthErr("main_chat_required", "Apple Health is available in the main chat.");

function boundedRead<T extends { coverage: unknown }>(data: T) {
  const full = envelope({ ...data });
  let longest = 0, limit = Infinity;
  for (;;) {
    const json = JSON.stringify(Number.isFinite(limit) ? { ...full, truncated: true } : full, (key, val: unknown) => {
      if (!Array.isArray(val)) return val;
      longest = Math.max(longest, val.length);
      if (val.length <= limit) return val;
      return limit >= 2 && (key === "points" || key === "hrSeries")
        ? Array.from({ length: limit }, (_, i) => val[Math.round(i * (val.length - 1) / (limit - 1))])
        : val.slice(0, limit);
    });
    if (Buffer.byteLength(json) <= HEALTH_TOOL_LIMITS.maxBytes) return { output: healthTextOut(json) };
    if (!longest || limit === 0) return healthToolResult({ reason: "result_too_large", truncated: true, message: "Try a smaller date window." }, true);
    limit = Math.floor(Math.min(limit, longest) / 2);
  }
}

const isBaselineMetric = (m: string): m is P.AppleHealthBaselineMetric => P.APPLE_HEALTH_BASELINE_METRICS.some((v) => v === m);

function readPayload(host: HealthReadPort, a: Static<typeof parameters>) {
  const withCov = (extra: Record<string, unknown>) => ({ coverage: host.getCoverage(), ...extra });
  if (a.action === "status") return withCov(host.getConfig());
  if (a.action === "profile_get") return withCov({ profile: host.getProfile({ includeRevisions: true, includeRevisionSnapshots: false }) });
  if (a.action === "digest") return withCov({ digest: host.getDigest(a.date) });
  if (a.action === "baselines") {
    return withCov({ baselines: host.getBaselines({ asOfDate: a.date, days: a.days, ...(a.metric && isBaselineMetric(a.metric) ? { metrics: [a.metric] } : {}) }) });
  }
  if (a.action === "training_logs") {
    return withCov({ training: host.queryTrainingLogs({
      fromDate: a.from_date, toDate: a.to_date ?? a.date, days: a.days, source: a.source, category: a.category,
      muscleGroup: a.muscle_group, exercise: a.exercise, includeSets: a.include_sets, limit: a.limit,
    }) });
  }
  const data = host.query(a.action, {
    date: a.date, days: a.days, metric: a.metric, activityType: a.activity_type, workoutId: a.workout_id,
    includeSegments: a.include_segments, maxPoints: a.max_points, limit: a.limit,
  });
  if (a.action === "workout_detail" && a.workout_id && "workout" in data && data.workout && host.getTrainingSessionsForWorkout) {
    const s = "trainingSessions" in data ? data.trainingSessions : undefined;
    const incomplete = !Array.isArray(s) || s.some((x) =>
      !Array.isArray(x.workoutLinks) || !Array.isArray(x.exercises)
      || x.exercises.some((e: { sets?: unknown }) => !Array.isArray(e.sets)),
    );
    if (incomplete) return { ...data, trainingSessions: host.getTrainingSessionsForWorkout(a.workout_id) };
  }
  return data;
}

export function readLocalHealth(host: HealthReadPort, args: Static<typeof parameters>) {
  if (healthToolUnavailable(host) || host.getExtConfig?.().sourceState === "owner_paused") throw new Error("health_unavailable");
  const payload = readPayload(host, args);
  const allowed = new Set(["coverage", "enabled", "aiAccessEnabled", "profile", "digest", "baselines", "training",
    "dailyMetrics", "sleepNights", "workouts", "bodySamples", "activitySummaries", "metric", "unit", "series", "statistics",
    "sleepSegments", "from", "to", "hotRetentionDays", "segments", "workout", "hrSeries", "hrSummary", "trainingSessions",
    "points", "originalCount", "downsampled"]);
  return envelope(Object.fromEntries(Object.entries(payload).filter(([k]) => allowed.has(k))));
}

function executeQuery(host: HealthReadPort, args: Static<typeof parameters>, receiptEpoch?: number | null): ToolExecutionResult {
  try {
    const unavailable = healthToolUnavailable(host);
    if (unavailable) return { ...unavailable, details: { ...HEALTH_TOOL_PRIVACY, mode: "read" } };
    if (receiptEpoch === null) return healthToolResult({ reason: "health_data_unavailable", message: "This query had no access to health data." });
    const { clearEpoch } = host.getClearState();
    if (receiptEpoch !== undefined && clearEpoch !== receiptEpoch) return healthDataCleared();
    return { ...boundedRead(readPayload(host, args)), details: { ...HEALTH_TOOL_PRIVACY, mode: "read", clearEpoch } };
  } catch {
    return healthErr("health_query_failed", "The Hub could not read the requested health data.");
  }
}

export function createHealthToolsExtension(getHealth: () => HealthReadPort) {
  return defineExtension({
    name: "kulo-apple-health",
    tools: [defineJsonTool({
      name: TOOL_NAME, parameters, replay: "safe", outputLimits: HEALTH_TOOL_LIMITS,
      description: "Query private synced Apple Health data (summary, sleep, heart/HRV, workouts, training logs, baselines, digest) and coverage gaps.",
      execute: async (args, api, context) => {
        if (!(await isMainHealthChat(api, context))) return rawToolResult(mainChatOnly());
        return rawToolResult(validArguments(args) ? executeQuery(getHealth(), args) : healthErr("invalid_health_query"));
      },
    })],
    hooks: [
      hook(ToolTask, {
        afterTool: (call, reply, api) => {
          if (call.name !== TOOL_NAME) return;
          const r = healthAfterToolBase(reply, () => healthErr("invalid_health_query"));
          if (!r || !("mode" in r)) return r as ToolExecutionResult | undefined;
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
          const ok = await isMainHealthChat(api, context);
          return {
            messages: mapHealthToolReplay(messages, start, TOOL_NAME, Number(api.conversationId), (msg, r) => {
              const args = queries.get(msg.toolCallId);
              if (r.mode === "write" || !args || (r.clearEpoch !== undefined && typeof r.clearEpoch !== "number")) return msg;
              const res = ok
                ? executeQuery(getHealth(), args, (r.clearEpoch as number | undefined) ?? (r.mode === "read" ? null : 0))
                : mainChatOnly();
              return { ...msg, content: res.output ?? [], isError: res.isError ?? false };
            }),
          };
        },
      }),
    ],
  });
}
