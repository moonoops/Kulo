import {
  ApprovedRecurringPlanSchema, CheckinSourcesSchema, CUSTOMIZATION_REQUEST_FIELDS, isEffectiveQuietHours, isSparkEventDate, isSparkThreadId,
  MainCheckinScheduleSpecSchema, OngoingPauseUntilSchema, OngoingTaskActionInputSchema, parseCustomizationRequest,
  parseStrictIsoScheduleMs, PlanPreferenceIdsSchema,
} from "@kulo/protocol";
import { isObj } from "./external-agent-rpc.js";
import type { ToolContracts } from "./mcp-action-contract.js";
import { tryJson } from "./platform-fs.js";

type Args = Record<string, unknown>;
const nonblank = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const populated = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(nonblank);

// The Hub trims all command strings except explicit preference contents.
function nonblankFields(args: Args): string | undefined {
  for (const [key, value] of Object.entries(args)) {
    if (key === "content" && args.action === "prefs_write") continue;
    if ((typeof value === "string" && !nonblank(value)) ||
      (Array.isArray(value) && value.some(item => typeof item === "string" && !nonblank(item))))
      return "Use nonblank strings. Omit unused optional fields.";
  }
}
const planUsage = {
  create: 'plan_json is a JSON string with title, notify ("always" or "failure"), schedule and steps[{memberId,instruction}]. For daily use kind, hour, minute, timezone. Weekly also needs daysOfWeek.',
  change: 'plan_json is a JSON string with id, version (string) and action. For reschedule include either time ("HH:MM") or at (epoch ms).',
  pause_until: 'plan_json is a JSON string with changes[{id,version (string)}] and until (future epoch ms).',
};

function checkPlan(action: string, raw: unknown): string | undefined {
  const data = typeof raw === "string" && Buffer.byteLength(raw) <= 96_000 ? tryJson(raw) : undefined;
  if (action === "change") return OngoingTaskActionInputSchema.safeParse(data).success ? undefined : planUsage.change;
  if (action === "pause_until") return OngoingPauseUntilSchema.safeParse(data).success ? undefined : planUsage.pause_until;
  if (action === "create") {
    // Use the Hub's exact plan validator. The Hub supplies provenance after authorization.
    if (!isObj(data) || ["requestId", "version", "topicId", "boundConversationId", "sourceEntryId", "evolverId"]
      .some(key => Object.hasOwn(data, key)) || !ApprovedRecurringPlanSchema.safeParse({
        ...data, requestId: "validation", version: 1, topicId: "validation", boundConversationId: 1, sourceEntryId: 1,
      }).success) return planUsage.create;
  }
}

const timeFields = ["schedule_kind", "hour", "minute", "days_of_week", "timezone", "every_seconds", "cron_expr"];
const timeUsage = "Use hour+minute for daily, add days_of_week (0–6) for weekly. Cron needs cron_expr (5 fields). Supply an IANA timezone or use the default. Interval takes only every_seconds (1800–2592000).";
const checkinFields = ["title", "instruction", "enabled", "delivery", "sources", "preference_ids", ...timeFields];
const watchFields = ["label", "mode", "apps", "senders", "keywords", "chat_ids", "condition", "expires_in_hours", "preference_ids"];
const checkinId = { required: ["checkin_id"], only: [] };
const ruleId = { required: ["rule_id"], only: [] };
const taskId = { required: ["task_id"], only: [], usage: "Copy task_id from the receipt or look it up with status." };

function checkTime(a: Args): string | undefined {
  const kind = a.schedule_kind;
  // The Hub selects its own default zone. Use UTC only for the local shape check.
  const fields = {
    kind, hour: a.hour, minute: a.minute, daysOfWeek: a.days_of_week, everySeconds: a.every_seconds,
    expr: a.cron_expr, timezone: a.timezone ?? (kind === "interval" ? undefined : "UTC"),
  };
  const spec = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  if (!MainCheckinScheduleSpecSchema.safeParse(spec).success) return timeUsage;
}

function checkSchedule(a: Args): string | undefined {
  const issue = nonblankFields(a);
  if (issue) return issue;
  if (typeof a.action === "string" && a.action.startsWith("plan_")) return checkPlan(a.action.slice(5), a.plan_json);
  if (a.preference_ids !== undefined && !PlanPreferenceIdsSchema.safeParse(a.preference_ids).success)
    return "Select one or more existing preference_ids, or omit preference_ids.";
  if (a.sources !== undefined && !CheckinSourcesSchema.safeParse(a.sources).success)
    return "Select one or more sources, or omit sources.";
  if (a.action === "prefs_write") {
    if ((a.content === undefined) === (a.backup_id === undefined))
      return "Provide exactly one of content (write) or backup_id (restore).";
    if (a.expected_preferences_revision !== undefined && a.plan_version !== undefined && a.expected_preferences_revision !== a.plan_version)
      return "Use the expected_preferences_revision from prefs_read and omit plan_version.";
  }
  if (a.action === "checkin_create" || a.action === "checkin_update") {
    if (!checkinFields.some(key => Object.hasOwn(a, key))) return "Provide at least one field to update.";
    if (timeFields.some(key => Object.hasOwn(a, key))) return checkTime(a);
  }
  if (a.action === "watch_create" || a.action === "watch_update") {
    if (a.expires_in_hours === 0) return "Set expires_in_hours to 1–2160 or omit it.";
    if (a.action === "watch_update" && !watchFields.some(key => Object.hasOwn(a, key))) return "Provide at least one field to update.";
    if (a.action === "watch_create" && !nonblank(a.condition) && ![a.apps, a.senders, a.keywords, a.chat_ids].some(populated))
      return "Provide at least one matching condition, using apps, senders, keywords, chat_ids or condition.";
  }
  if (a.action === "set_quiet_hours" && (!isEffectiveQuietHours({
    enabled: a.quiet_enabled, start: a.quiet_start, end: a.quiet_end, mode: a.quiet_mode,
    timezone: a.quiet_timezone, revision: a.expected_revision,
  }) || a.expected_revision === Number.MAX_SAFE_INTEGER))
    return "Use distinct HH:MM start/end, an IANA timezone and the actual revision returned by watch_list.";
}

function checkMessages(a: Args): string | undefined {
  const issue = nonblankFields(a);
  if (issue) return issue;
  if ((a.action === "lark_search" || a.action === "lark_read") && Number(a.hours) > 168)
    return "Lark reads and searches cover up to 168 hours.";
  if (a.action === "event_read" && !populated(a.event_ids)) return "Use 1–10 event_ids from the digest.";
  if (a.action === "lark_propose_reply" && a.thread_id !== undefined && !nonblank(a.reply_to_message_id))
    return "Keep the thread_id and provide reply_to_message_id from the original thread. Never fall back to sending to the group.";
  if (a.action === "lark_search" && String(a.query ?? "").length > 120) return "Use a search query up to 120 characters.";
  if (a.action === "spark_search" && (String(a.query).length > 300 || String(a.query).trim().startsWith("-")))
    return "Supply a search query up to 300 characters that does not start with a dash.";
  if (a.action === "spark_emails" && (String(a.folder ?? "").length > 80 || String(a.folder ?? "").trim().startsWith("-")))
    return "Supply a folder up to 80 characters that does not start with a dash.";
  if ((a.action === "spark_thread" || a.action === "spark_propose_draft") && typeof a.thread_id === "string" && !isSparkThreadId(a.thread_id.trim()))
    return "Use the exact thread_id from the original Spark result.";
  if (a.action === "spark_events" && [a.from, a.to].some(v => typeof v === "string" && !isSparkEventDate(v.trim())))
    return "Use ISO dates (YYYY-MM-DD) or date-times (YYYY-MM-DDTHH:MM:SSZ) for from and to.";
}

const limits = ["max_calls", "timeout_seconds", "max_total_calls", "max_cost_usd"];
function checkEvolve(a: Args): string | undefined {
  const issue = nonblankFields(a);
  if (issue) return issue;
  if (a.action === "observe" && Number(a.days) > 365) return "Observe accepts 1–365 days.";
  if (a.action === "feedback") {
    if (!populated(a.digest_ids) || a.digest_ids.length !== 1) return "Use exactly one digest ID in digest_ids.";
    if (a.expected_notify === false && populated(a.expected_rule_ids)) return "A matched rule requires notification. Check the intended rule IDs before retrying.";
  }
  if (a.action === "experiment" && !nonblank(a.app_id) && !populated(a.digest_ids)) return "Select app_id or digest_ids from a single authorized source.";
  if (a.action === "schedule") return checkTime(a);
}

function checkService(a: Args): string | undefined {
  // Additional services and permissions are discovered in the current caller's directory.
  const issue = nonblankFields(a);
  if (issue) return issue;
  if (a.service === "directory" && a.action === "list" || a.service === "evolver" && a.action === "cases" ||
    a.service === "orchestrator" && a.action === "list") {
    if (a.id !== undefined || a.text !== undefined || a.plan_json !== undefined) return "This lookup takes only service and action.";
  }
  if (a.service === "orchestrator") {
    if (a.action === "history" && (!nonblank(a.id) || a.plan_json !== undefined || a.text !== undefined))
      return "Use the top-level id returned by list. Omit plan_json and text.";
    if (typeof a.action === "string" && Object.hasOwn(planUsage, a.action)) {
      if (a.id !== undefined || a.text !== undefined) return "Pass all plan fields inside plan_json. Omit top-level id and text.";
      return checkPlan(a.action, a.plan_json);
    }
  }
  if (a.service === "evolver" && a.action === "submit" && (!nonblank(a.text) || a.id !== undefined || a.plan_json !== undefined))
    return "Provide only service, action and text for the submitted case.";
}

const customizationActions = Object.fromEntries(Object.entries(CUSTOMIZATION_REQUEST_FIELDS).map(([action, { req, opt }]) => {
  const fields = [...req, ...(opt ?? []).map(key => key + "?")].join(", ");
  return [action, {
    required: req.length ? ["request"] : [],
    usage: `request is a JSON string containing {${fields}}.` +
      (action === "write" ? " Use text for content. Explicit null deletes a file, never infer deletion." : ""),
  }];
}));

export const opsContracts: ToolContracts = {
  kulo_dispatch: {
    usage: "Supply goal, optional scope and target_device. Keep the original task_id after dispatch. Never repeat a submitted task.",
    check: a => {
      const issue = nonblankFields(a);
      if (issue) return issue;
      if (a.read_only === true && a.workspace_mode !== undefined && a.workspace_mode !== "read_only") return "Keep read_only=true with workspace_mode=read_only or omit workspace_mode.";
      if ((a.repeat_every_seconds !== undefined || a.preference_ids !== undefined) && !a.execute_at)
        return "Both repeat_every_seconds and preference_ids require execute_at.";
      if (typeof a.execute_at === "string" && parseStrictIsoScheduleMs(a.execute_at.trim()) === undefined)
        return "Use a valid ISO 8601 execute_at with timezone (Z or ±HH:MM).";
      if (a.preference_ids !== undefined && !PlanPreferenceIdsSchema.safeParse(a.preference_ids).success)
        return "Supply 1–16 existing preference_ids or omit this option.";
    },
  },
  kulo_tasks: {
    actions: {
      status: { only: ["task_id"], usage: "Omit task_id to list authorized tasks." },
      conversation: { only: ["limit"], usage: "Optional limit 1–20." },
      inspect: taskId, stop: { ...taskId, only: ["reason"] },
      steer: { required: ["task_id", "text"], only: ["interrupt"] },
      diff: { ...taskId, only: ["file_path"], usage: "Use file_path for a single file." },
      apply: { ...taskId, only: ["paths", "allow_conflicts", "ask_user", "command_id"], usage: "For selected files use a nonempty paths array. Omit paths only for all changes." },
      approve_permission: {
        required: ["task_id", "permission_id", "run_epoch"], only: ["mode", "choice_id", "reason"],
        usage: "Use mode=ask_user to ask. For mode=decide supply an authorized choice_id from the permission request.",
      },
      decide_host_action: { required: ["request_id", "decision"], only: ["reason"] },
      transfer: { required: ["task_id", "mode"], only: ["member_id"], usage: "Use mode=supervisor or owner and the target member_id." },
      environment: { only: [], usage: "No additional fields." }, members: { only: [], usage: "No additional fields." },
    },
    check: a => {
      const issue = nonblankFields(a);
      if (issue) return issue;
      if (a.action === "apply" && a.paths !== undefined && !populated(a.paths))
        return "For selected files pass a nonempty paths array. Do not broaden the selection.";
      if (a.action === "transfer" && a.mode !== "supervisor" && a.mode !== "owner") return "Use mode=supervisor or owner.";
      if (a.action === "approve_permission") {
        if (a.mode === "ask_user") return;
        if (a.mode !== undefined && a.mode !== "decide" || !nonblank(a.choice_id))
          return "Use mode=ask_user or mode=decide with the exact authorized choice_id.";
      }
    },
  },
  kulo_messages: {
    actions: {
      digests: { only: ["query", "app", "hours", "limit"], usage: "Use app to select a digest source." },
      event_read: { required: ["event_ids"], only: [], usage: "Supply 1–10 event IDs from digests." },
      lark_status: { only: [], usage: "No additional fields." }, lark_sync: { only: [], usage: "No additional fields." },
      lark_chats: { only: ["query", "profile", "limit"], usage: "Filter chat names with query." },
      lark_read: { required: ["chat_id"], only: ["profile", "hours", "limit"], usage: "Read at most 168 hours. Use lark_search for a query." },
      lark_search: { only: ["query", "profile", "hours", "limit", "chat_id"], usage: "Use query (up to 120 chars) and optionally chat_id. Max 168 hours." },
      lark_propose_reply: {
        required: ["chat_id", "text"], only: ["profile", "thread_id", "reply_to_message_id", "title"],
        usage: "For thread replies supply both thread_id and reply_to_message_id. User confirms before sending.",
      },
      spark_status: { only: ["env_id"], usage: "Select a device using env_id." },
      spark_emails: { only: ["env_id", "folder", "unread", "limit"], usage: "List by folder and unread. Use spark_search for a query." },
      spark_search: { required: ["query"], only: ["limit", "env_id"], usage: "Query up to 300 characters." },
      spark_thread: { required: ["thread_id"], only: ["env_id"] },
      spark_events: { only: ["env_id", "from", "to"], usage: "Use ISO dates in from and to." },
      spark_propose_draft: { required: ["body"], only: ["title", "to", "subject", "thread_id", "env_id"], usage: "User confirms before saving the draft." },
    },
    check: checkMessages,
  },
  kulo_schedule: {
    actions: {
      checkin_list: { only: ["domain", "current_topic_only"], usage: "Read checkin_id and current schedule versions here." },
      checkin_create: { required: ["title", "instruction", "schedule_kind"], only: ["domain", ...checkinFields], usage: timeUsage },
      checkin_update: { required: ["checkin_id"], only: checkinFields, usage: "Change at least one field. When changing time, provide the complete schedule." },
      checkin_pause: checkinId, checkin_resume: checkinId, checkin_delete: checkinId,
      checkin_skip: { required: ["checkin_id", "plan_version", "expected_at"], only: [], usage: "Use expected_at in epoch ms. Omit next_at." },
      checkin_move: { required: ["checkin_id", "plan_version", "expected_at", "next_at"], only: [], usage: "Use epoch ms for expected_at and next_at." },
      watch_list: { only: [], usage: "Read current rules and quiet hours here." },
      watch_create: { required: ["label"], only: ["bind_current_topic", ...watchFields], usage: "Supply at least one match field such as keywords or condition." },
      watch_update: { required: ["rule_id"], only: watchFields, usage: "Specify the changed rule fields." },
      watch_pause: ruleId, watch_resume: ruleId, watch_delete: ruleId,
      set_quiet_hours: { required: ["quiet_enabled", "quiet_start", "quiet_end", "quiet_timezone", "quiet_mode", "expected_revision"], only: [],
        usage: "Read watch_list first. Keep all fields even when disabling." },
      plan_list: { only: [], usage: "Read authorized plans and current versions." },
      plan_history: { required: ["id"], only: [] },
      plan_create: { required: ["plan_json"], only: [], usage: planUsage.create },
      plan_change: { required: ["plan_json"], only: [], usage: planUsage.change },
      plan_pause_until: { required: ["plan_json"], only: [], usage: planUsage.pause_until },
      prefs_read: { only: [], usage: "Read the latest preferences and version first." },
      prefs_write: { required: ["summary", "directory_revision", "expected_sha256"], only: ["content", "backup_id", "expected_preferences_revision", "plan_version"],
        usage: "Use the revision from prefs_read. Send exactly one of content or backup_id." },
    },
    check: checkSchedule,
  },
  kulo_watch: {
    actions: {
      watch: { required: ["ref"], only: ["after", "note"], usage: "Copy the visible group request ref and its cursor as after." },
      cancel: { required: ["ref"], only: [], usage: "Use watch_id as ref." },
    },
    check: nonblankFields,
  },
  kulo_service: {
    usage: 'Use service="directory", action="list" to discover authorized service/action pairs.',
    check: checkService,
  },
  kulo_evolve: {
    actions: {
      observe: { only: ["days", "include_delivery_replies"], usage: "Use 1–365 days. Include delivery replies only on explicit request." },
      diagnose: { only: ["days", "app_id", "digest_ids"], usage: "Select a source with app_id or specific records with digest_ids." },
      feedback: { required: ["digest_ids", "expected_rule_ids"], only: ["app_id", "days", "expected_notify", ...limits],
        usage: "One digest ID. Select expected rule IDs or explicitly use [] for none." },
      experiment: { only: ["app_id", "days", "digest_ids", "candidate_instructions", ...limits], usage: "Select a single app_id or its digest_ids. Keep all budget limits." },
      schedule: { required: ["app_id", "schedule_kind"], only: ["days", ...timeFields, ...limits], usage: "Schedule by app_id without digest_ids. Keep all budget limits." },
      review: { required: ["id"], only: [] },
      rollback: { only: ["id", "app_id"], usage: "Select a single active policy with its id or app_id." },
      status: { only: ["id", "app_id"], usage: "Use id to inspect one run." },
    },
    check: checkEvolve,
  },
  kulo_customization: {
    actions: customizationActions,
    check: a => {
      const parsed = parseCustomizationRequest(a.action as string, a.request as string | undefined);
      return typeof parsed === "string" ? parsed : undefined;
    },
  },
};
