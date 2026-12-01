import { defineExtension, defineTool, GenerationTask, hook, ToolTask, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { compile, int, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { APPLE_HEALTH_BODY_METRICS, APPLE_HEALTH_DAILY_METRIC_KEYS, type AppleHealthOwnerConfig } from "@kulo/protocol";
import type { AppleHealthQueryAction, AppleHealthQueryOptions } from "./connectors/apple-health-store.js";
import { isMainOrchestratorApi } from "./settings-doc.js";

const TOOL_NAME = "kulo_apple_health";
const OUTPUT_LIMITS = { maxBytes: 24_000, maxLines: 200 };
const PRIVACY = { dataSource: "apple-health", sensitive: true, excludeFromMemory: true } as const;
const DISCLAIMER = "Apple Health wellness telemetry; not medical advice or diagnosis.";
const SETUP_HINT = "The owner can enable Apple Health and AI access in Settings → Connections → Apps → Apple Health.";

const parameters = obj({
  action: oneOf(["status", "summary", "trends", "sleep", "workouts"]),
  date: opt(str({ pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Last local date in the window (YYYY-MM-DD)." })),
  days: opt(int({ minimum: 1, maximum: 365, description: "Number of days to include." })),
  metric: opt(oneOf([...APPLE_HEALTH_DAILY_METRIC_KEYS, ...APPLE_HEALTH_BODY_METRICS, "sleep_hours"] as const)),
  activity_type: opt(str({ minLength: 1, maxLength: 128, description: "Workout activity, such as running." })),
  limit: opt(int({ minimum: 1, maximum: 50, description: "Maximum number of workouts." })),
});
const validArguments = compile(parameters).check;

interface HealthToolPort {
  getConfig(): Pick<AppleHealthOwnerConfig, "enabled" | "aiAccessEnabled">;
  getCoverage(): unknown;
  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions): { coverage: unknown };
}

function result(payload: Record<string, unknown>, isError = false) {
  const text = JSON.stringify({ ...PRIVACY, disclaimer: DISCLAIMER, coverage: null, ...payload });
  return { output: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) };
}

// Preserve valid JSON and full-window statistics when a long series exceeds the provider budget.
function boundedRead(data: { coverage: unknown }): ToolExecutionResult {
  let reply = result({ ...data });
  const series = Object.entries(data).filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]));
  let rowLimit = Math.max(0, ...series.map(([, rows]) => rows.length));
  while (Buffer.byteLength(reply.output[0]!.text) > OUTPUT_LIMITS.maxBytes) {
    if (rowLimit === 0) return result({ reason: "result_too_large", setupHint: "Try a smaller date window." }, true);
    rowLimit = Math.floor(rowLimit / 2);
    const shorter = Object.fromEntries(series.map(([name, rows]) => [name, rows.slice(0, rowLimit)]));
    reply = result({ ...data, ...shorter, truncated: true });
  }
  return { ...reply, details: PRIVACY };
}

function executeQuery(host: HealthToolPort, args: Static<typeof parameters>) {
  const { enabled, aiAccessEnabled } = host.getConfig();
  if (!enabled || !aiAccessEnabled) {
    return result({ enabled, aiAccessEnabled, reason: enabled ? "ai_access_disabled" : "health_source_disabled", setupHint: SETUP_HINT });
  }
  try {
    if (args.action === "status") {
      return { ...result({ enabled, aiAccessEnabled, coverage: host.getCoverage() }), details: PRIVACY };
    }
    return boundedRead(host.query(args.action, {
      date: args.date, days: args.days, metric: args.metric, activityType: args.activity_type, limit: args.limit,
    }));
  } catch {
    // A storage error can contain source data. Keep it out of diagnostics and durable tool output.
    return result({ reason: "health_query_failed", message: "The Hub could not read the requested health data." }, true);
  }
}

function mainChatOnly() {
  return result({ reason: "main_chat_required", message: "Apple Health is available in the main chat." }, true);
}

export function createHealthToolsExtension(getHealth: () => HealthToolPort) {
  return defineExtension({
    name: "kulo-apple-health",
    tools: [defineTool({
      name: TOOL_NAME,
      description: "Query synced Apple Health wellness data or check AI access. State any coverage gaps. Treat results as private user data. 关键词：Apple Health HealthKit 健康 步数 热量 心率 HRV 血氧 睡眠 锻炼 体重 趋势",
      parameters,
      replay: "safe",
      deferred: true,
      outputLimits: OUTPUT_LIMITS,
      execute: async (args, api, context) => {
        const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
        if (!allowed || isSettings) return mainChatOnly();
        if (!validArguments(args)) return result({ reason: "invalid_health_query" }, true);
        return executeQuery(getHealth(), args);
      },
    })],
    hooks: [
      // History and memory extraction consume tool message text, independent of details.
      // Commit only a receipt. A recovered generation can re-read the query from health.sqlite.
      hook(ToolTask, {
        afterTool: (call, reply, api) => {
          if (call.name !== TOOL_NAME || reply.isError || !reply.details || typeof reply.details !== "object"
            || !("dataSource" in reply.details) || reply.details.dataSource !== PRIVACY.dataSource) return;
          return { output: [], details: { ...PRIVACY, conversationId: Number(api.conversationId) } };
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          // A comparison may need several tool rounds. Only rehydrate calls made for the current user turn.
          const start = messages.findLastIndex((message) => message.role === "user") + 1;
          const queries = new Map<string, Static<typeof parameters>>();
          for (const message of messages.slice(start)) {
            if (message.role !== "assistant") continue;
            for (const block of message.content) {
              if (block.type === "toolCall" && block.name === TOOL_NAME && validArguments(block.arguments)) {
                queries.set(block.id, block.arguments);
              }
            }
          }
          if (!queries.size) return;
          const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
          return { messages: messages.map((message, index) => {
            if (index < start || message.role !== "toolResult" || message.toolName !== TOOL_NAME || message.isError) return message;
            const receipt = message.details;
            if (!receipt || typeof receipt !== "object" || !("dataSource" in receipt) || receipt.dataSource !== PRIVACY.dataSource
              || receipt.conversationId !== Number(api.conversationId)) return message;
            const args = queries.get(message.toolCallId);
            if (!args) return message;
            const read = allowed && !isSettings ? executeQuery(getHealth(), args) : mainChatOnly();
            return { ...message, content: read.output ?? [], isError: read.isError ?? false };
          }) };
        },
      }),
    ],
  });
}
