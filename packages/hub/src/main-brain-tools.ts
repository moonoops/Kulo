import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { UserEntry, type EntryId, type Harness } from "@earendil-works/pi-durable";
import {
  CheckinSourcesSchema, MainCheckinScheduleSpecSchema, MAX_ASSISTANT_HISTORY_HOURS,
  type AssistantItemView, type AssistantWatchRule, type AssistantWorkspaceSnapshot,
  type IdentityVersion, type MainBrainMcpToolName, type MainCheckinScheduleSpec, type TopicAssistant,
} from "@kulo/protocol";
import type { AssistantCoordinator } from "./assistant-engine.js";
import type { AndroidCalls } from "./capability-kernel.js";
import { findAssistantHistory, readAssistantHistory } from "./assistant-history-view.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { findMutedAppsConflict, sanitizeQuietHoursInput, sanitizeWatchRuleInput } from "./assistant-proactive.js";
import type { AssistantDurableState } from "./assistant-state.js";
import { KuloUserEntry } from "./chat-submissions.js";
import type { LarkConnectorService } from "./connectors/lark-connector.js";
import type { SparkMailService, SparkStatusSnapshot } from "./connectors/spark-mail-service.js";
import { KuloHttpError } from "./core/errors.js";
import { compact, isRecord } from "./core/validation.js";
import type { MainCheckinScheduler } from "./main-checkin-scheduler.js";
import {
  canControlQuietHours, canControlScheduleTarget, canInspectScheduleTarget,
  extractUserEntryPlainText, hasExplicitProactivePreferenceWriteIntent, isAutomaticScheduleTurnEntry,
  ROOT_SCHEDULE_PLAN_GATE, scheduleAuthorityDenied, type ScheduleCaller,
} from "./schedule-authority.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";
import {
  buildBoundPendingAction, normalizeLarkReplyText, normalizeSparkDraftBodyText, normalizeSparkSingleLine,
  larkReplyBinding, type AssistantWatchRuleHost,
} from "./tools-assistant.js";
import { buildProactivePreferencesIdempotencyKeys, ensureWorkContinuityState, WorkContinuityDoc } from "./work-continuity-doc.js";

export { ROOT_SCHEDULE_PLAN_GATE };

export interface MainBrainToolArgHelpers {
  argsObj(v: unknown, allowed: readonly string[]): Record<string, unknown>;
  reqText(v: unknown, label: string, max: number): string;
  optText(v: unknown, label: string, max: number): string | undefined;
  optBool(v: unknown, label: string): boolean | undefined;
  optInt(v: unknown, label: string, min: number, max: number): number | undefined;
  optStrArr(v: unknown, label: string, maxItems: number, maxLen: number): string[] | undefined;
  badArg(message: string): never;
}

export interface MainBrainMessagesDeps {
  ledger: Pick<AssistantLedger, "searchDigests" | "readEventsByIds">;
  larkConnector: Pick<LarkConnectorService, "status" | "syncNow" | "listChats" | "readChat" | "searchMessages">
    & Partial<Pick<LarkConnectorService, "resolveReplyTargetDisplay">>;
  sparkMail: Pick<SparkMailService, "status" | "invokeRead">;
  proposeDecisionCard: (i: Parameters<AssistantCoordinator["proposeDecisionCard"]>[0]) => Promise<AssistantItemView>;
  isConversationInProactiveWake?: (conversationId: number) => Promise<boolean>;
  redact: (text: string) => string;
}

export interface MainBrainProactivePrefsWriteInput {
  action?: "write" | "rollback";
  expected: IdentityVersion;
  expectedPreferencesRevision?: number;
  conversationId?: number;
  sourceEntryId?: number;
  turnToken?: string;
  commandId?: string;
  content?: string;
  backupId?: string;
  summary: string;
}

export interface MainBrainScheduleDeps {
  mainCheckins: Pick<MainCheckinScheduler, "list" | "create" | "update" | "pause" | "resume" | "delete" | "redact" | "adjustNext">
    & Partial<Pick<MainCheckinScheduler, "resolveScheduleTurn">>;
  watchRules: AssistantWatchRuleHost;
  workspaceSnapshot: () => Promise<AssistantWorkspaceSnapshot>;
  assistantDocSnapshot: (ctx?: Context) => Promise<Readonly<AssistantDurableState> | undefined>;
  service?: (conversationId: number, sourceEntryId: number, raw: unknown) => Promise<unknown>;
  readProactivePreferences?: (
    projectId?: string,
    turnMeta?: { conversationId: number; sourceEntryId?: number; turnToken?: string },
  ) => Promise<unknown>;
  writeProactivePreferences?: (req: MainBrainProactivePrefsWriteInput) => Promise<unknown>;
  redact: (text: string) => string;
}
export interface MainBrainScheduleTurn {
  conversationId: number;
  topicId: string;
  turnToken?: string;
  inputEntryIds?: readonly number[];
  relayRequestId?: string;
  scopedTools?: readonly string[];
  assertScope?: () => Promise<void>;
}

export interface MainBrainCapabilitySource {
  inlineTextBytes?: number;
  progressEvidence?: import("./work-progress-evidence.js").ProgressEvidence;
  relayRequestId?: string;
  enabledTools?: readonly string[];
  scopedTools?: readonly string[];
  supportsImages?: boolean;
  assistant?: TopicAssistant;
  conversationId: number;
  topicId: string;
  envId: string;
  inputEntryIds: number[];
  source?: import("./chat-submissions.js").ChatMessageSource;
  sourceDeviceId?: string;
  callId: string;
  androidCalls?: AndroidCalls;
  assertScope?: () => Promise<void>;
  markPrivateHealth: () => void;
}
export type MainBrainCapabilityHandler = (src: MainBrainCapabilitySource, args: Record<string, unknown>) => Promise<unknown>;
export interface MainBrainCapabilitiesDeps {
  browser?: MainBrainCapabilityHandler;
  desktop?: MainBrainCapabilityHandler;
  android?: MainBrainCapabilityHandler;
  skill?: MainBrainCapabilityHandler;
  connections?: MainBrainCapabilityHandler;
  web?: MainBrainCapabilityHandler;
  present?: MainBrainCapabilityHandler;
  life?: MainBrainCapabilityHandler;
}
export type MainBrainCapabilityToolName = Exclude<
  MainBrainMcpToolName,
  "kulo_memory" | "kulo_dispatch" | "kulo_tasks" | "kulo_watch" | "kulo_messages" | "kulo_schedule" | "kulo_service" | "kulo_evolve" | "kulo_customization" | "kulo_tool_output_read" | "kulo_batch_read"
>;
export const MAIN_BRAIN_CAPABILITY_TOOL_MAP: Readonly<Record<MainBrainCapabilityToolName, keyof MainBrainCapabilitiesDeps>> = {
  kulo_browser: "browser",
  kulo_desktop: "desktop",
  kulo_android: "android",
  kulo_skill: "skill",
  kulo_connections: "connections",
  kulo_web: "web",
  kulo_present: "present",
  kulo_life: "life",
};
const CAPABILITY_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertSafeCapabilityArgs(value: unknown, h: MainBrainToolArgHelpers): Record<string, unknown> {
  if (!isRecord(value)) h.badArg("参数无效。");
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === "string") {
      if (node.includes("\0")) h.badArg("参数包含非法空字符。");
      continue;
    }
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) h.badArg("参数包含循环引用。");
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) h.badArg("参数无效。");
    for (const [k, v] of Object.entries(node)) {
      if (CAPABILITY_FORBIDDEN_KEYS.has(k)) h.badArg(`不支持字段 '${k}'。`);
      if (typeof v === "string" && v.includes("\0")) h.badArg("参数包含非法空字符。");
      if (v !== null && (typeof v === "object" || typeof v === "string")) stack.push(v);
    }
  }
  return value;
}

export async function dispatchMainBrainCapability(
  capabilities: MainBrainCapabilitiesDeps | undefined,
  toolName: MainBrainCapabilityToolName,
  rawArgs: unknown,
  turn: Omit<MainBrainCapabilitySource, "callId">,
  h: MainBrainToolArgHelpers,
  onUnavailable: (toolName: MainBrainCapabilityToolName, key: keyof MainBrainCapabilitiesDeps) => never,
  callId?: string,
): Promise<unknown> {
  const args = assertSafeCapabilityArgs(rawArgs, h);
  if (toolName === "kulo_life" && typeof args.action === "string" && args.action.startsWith("health_")) {
    turn.markPrivateHealth();
  }
  const key = MAIN_BRAIN_CAPABILITY_TOOL_MAP[toolName];
  const handler = capabilities?.[key];
  if (!handler) onUnavailable(toolName, key);
  return handler({ ...turn, callId: callId ?? `mb-${toolName}:${turn.conversationId}:${randomUUID()}` }, args);
}

const MESSAGES_FIELDS = [
  "action", "query", "app", "hours", "limit", "event_ids", "profile", "chat_id", "reply_to_message_id", "text", "title",
  "env_id", "thread_id", "folder", "unread", "from", "to", "subject", "body",
] as const;

const SCHEDULE_FIELDS = [
  "action", "id", "plan_json", "content", "summary", "directory_revision", "expected_sha256", "backup_id",
  "expected_preferences_revision",
  "checkin_id", "plan_version", "expected_at", "next_at", "domain", "current_topic_only", "title", "instruction", "enabled", "delivery", "sources", "preference_ids",
  "schedule_kind", "hour", "minute", "timezone", "days_of_week", "every_seconds", "cron_expr",
  "rule_id", "label", "mode", "apps", "senders", "keywords", "chat_ids", "condition",
  "bind_current_topic", "expires_in_hours", "quiet_enabled", "quiet_start", "quiet_end",
  "quiet_timezone", "quiet_mode", "expected_revision",
] as const;

const ROOT_PLAN_ACTION_MAP = {
  plan_list: "list",
  plan_history: "history",
  plan_create: "create",
  plan_change: "change",
  plan_pause_until: "pause_until",
} as const;

export async function dispatchMainBrainMessages(
  deps: MainBrainMessagesDeps,
  rawArgs: unknown,
  turn: { conversationId: number },
  h: MainBrainToolArgHelpers,
): Promise<unknown> {
  const a = h.argsObj(rawArgs, MESSAGES_FIELDS);
  const action = h.reqText(a.action, "action", 40);
  if (action === "digests") {
    return findAssistantHistory(deps.ledger, {
      query: h.optText(a.query, "query", 500), appId: h.optText(a.app, "app", 120),
      hours: h.optInt(a.hours, "hours", 1, MAX_ASSISTANT_HISTORY_HOURS) ?? 24,
      limit: h.optInt(a.limit, "limit", 1, 50) ?? 20,
    });
  }
  if (action === "event_read") {
    const ids = h.optStrArr(a.event_ids, "event_ids", 10, 160);
    if (!ids?.length) h.badArg("需要至少一个 event_id。");
    return readAssistantHistory(deps.ledger, ids, deps.redact);
  }
  if (action === "lark_status") return deps.larkConnector.status();
  if (action === "lark_sync") return deps.larkConnector.syncNow();
  if (action === "lark_chats" || action === "lark_read" || action === "lark_search") {
    const q = compact({
      profile: h.optText(a.profile, "profile", 120),
      query: h.optText(a.query, "query", 500),
      hours: h.optInt(a.hours, "hours", 1, 336),
      limit: h.optInt(a.limit, "limit", 1, 50),
    });
    if (action === "lark_chats") return { untrustedData: true, ...(await deps.larkConnector.listChats(q)) };
    if (action === "lark_read") {
      return { untrustedData: true, ...(await deps.larkConnector.readChat({ ...q, chatId: h.reqText(a.chat_id, "chat_id", 160) })) };
    }
    return {
      untrustedData: true,
      ...(await deps.larkConnector.searchMessages(compact({ ...q, chatId: h.optText(a.chat_id, "chat_id", 160) }))),
    };
  }
  if (action === "lark_propose_reply") {
    const chatId = h.reqText(a.chat_id, "chat_id", 160);
    const fullBody = normalizeLarkReplyText(deps.redact(h.reqText(a.text, "text", 4000)));
    if (!fullBody) h.badArg("回复内容不能为空。");
    const threadId = h.optText(a.thread_id, "thread_id", 200);
    const replyToMessageId = h.optText(a.reply_to_message_id, "reply_to_message_id", 200);
    if (threadId && !replyToMessageId) {
      throw Object.assign(
        new KuloHttpError(400, "lark_thread_reply_anchor_required", "飞书话题回复必须提供被回复消息 ID（reply_to_message_id），已拒绝退化为全群发送。"),
        { preDispatch: true },
      );
    }
    const title = h.optText(a.title, "title", 120) ?? "飞书回复待确认";
    const binding = larkReplyBinding(await deps.larkConnector.status({ force: true }), h.optText(a.profile, "profile", 120));
    if (!binding) return h.badArg("请明确选择已连接且可用的飞书账号。");
    const { profile, accountId, envId, sourceVersion } = binding;
    const [suppressAlertNotification, targetDisplay] = await Promise.all([
      Promise.resolve(deps.isConversationInProactiveWake?.(turn.conversationId)).then(Boolean),
      deps.larkConnector.resolveReplyTargetDisplay?.({ profile, chatId, threadId, replyToMessageId }).catch(() => undefined),
    ]);
    const situationKey = `lark:${profile}:${chatId}${threadId ? `:${threadId}` : ""}${replyToMessageId ? `:${replyToMessageId}` : ""}`;
    return {
      proposed: true,
      card: await deps.proposeDecisionCard(compact({
        situationKey, sourceApp: `lark:${profile}`,
        sourceLabel: binding.label,
        title: title.slice(0, 80), summary: fullBody.slice(0, 140), suppressAlertNotification,
        pendingAction: buildBoundPendingAction({
          pfx: "lark-reply", kind: "lark_send_reply",
          label: "确认发送", targetLabel: targetDisplay?.chatName ?? chatId, fullBody,
          driverId: "lark-cli", operation: replyToMessageId ? "im.messages.reply" : "im.messages.send",
          params: compact({ profile, chatId, threadId, replyToMessageId, text: fullBody }),
          binding: compact({
            driverId: "lark-cli" as const, envId, sourceVersion,
            profile,
            accountId,
            chatId,
            chatName: targetDisplay?.chatName,
            threadId,
            replyToMessageId,
            replyTargetSender: targetDisplay?.replyTargetSender,
            replyTargetPreview: targetDisplay?.replyTargetPreview,
            recipient: targetDisplay?.chatName ?? chatId,
            matter: compact({
              accountKey: accountId ?? `lark:${profile}`,
              chatId,
              threadId,
              replyToMessageId,
              matterKey: situationKey,
            }),
          }),
        }),
      })),
    };
  }
  if (action === "spark_status") {
    return deps.sparkMail.status(compact({ force: true, envId: h.optText(a.env_id, "env_id", 120) }));
  }
  if (action === "spark_propose_draft") {
    const fullBody = normalizeSparkDraftBodyText(deps.redact(h.reqText(a.body, "body", 8000)));
    if (!fullBody) h.badArg("草稿正文不能为空。");
    const envId = normalizeSparkSingleLine(h.optText(a.env_id, "env_id", 120), 120) || undefined;
    const st = (await deps.sparkMail.status(compact({ force: true, envId }))) as SparkStatusSnapshot;
    if ((st.accountCount ?? 0) > 1 || (st.accountIds?.length ?? 0) > 1
        || (st.available === true && !st.accountId && (st.accountCount !== undefined || st.accountIds !== undefined))) {
      throw Object.assign(
        new KuloHttpError(409, "spark_multi_account_ambiguous", "目标设备存在多个或无法唯一核验的 Spark 账号，Spark CLI 无法指定发件人，已拒绝生成草稿确认卡。"),
        { preDispatch: true },
      );
    }
    const to = normalizeSparkSingleLine(h.optText(a.to, "to", 200), 320) || undefined;
    const subj = normalizeSparkSingleLine(h.optText(a.subject, "subject", 240), 240) || undefined;
    const threadId = normalizeSparkSingleLine(h.optText(a.thread_id, "thread_id", 200), 200) || undefined;
    const boundEnvId = st.envId ?? envId;
    const rcpt = to ? (subj ? `${to} · ${subj}` : to) : (subj || "Spark 草稿箱");
    const suppressAlertNotification = Boolean(await deps.isConversationInProactiveWake?.(turn.conversationId));
    const situationKey = `spark-mail:${st.connectionId ? st.connectionId + ":" : ""}${threadId || to || subj || randomUUID()}`;
    return {
      proposed: true,
      card: await deps.proposeDecisionCard(compact({
        situationKey,
        sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark Mail", envName: st.envName,
        title: (h.optText(a.title, "title", 120) || subj || "邮件回复草稿待确认").slice(0, 80),
        summary: `已预拟草稿（${rcpt.slice(0, 80)}），确认后存至 Spark 草稿箱。`,
        suppressAlertNotification,
        pendingAction: buildBoundPendingAction({
          pfx: "spark-draft", kind: "spark_create_draft",
          label: "确认存为草稿", targetLabel: rcpt, fullBody,
          driverId: "spark-mail", envId: boundEnvId, operation: "create_draft",
          params: compact({ replyToThreadId: threadId, to, subject: subj, body: fullBody }),
          binding: compact({
            driverId: "spark-mail" as const, connectionId: st.connectionId, connectionRevision: st.connectionRevision,
            envId: boundEnvId,
            accountId: st.accountId,
            threadId,
            recipient: to,
            subject: subj,
            sourceVersion: st.accountFingerprint,
            matter: compact({
              accountKey: st.accountId ? `spark-mail:${boundEnvId ?? ""}:${st.accountId}` : boundEnvId ? `spark-mail:${boundEnvId}` : "spark-mail",
              threadId,
              matterKey: situationKey,
              sourceVersion: st.accountFingerprint,
            }),
          }),
        }),
      })),
    };
  }
  const sparkOpMap = {
    spark_emails: "list_emails", spark_search: "search", spark_thread: "read_thread", spark_events: "list_events",
  } as const;
  if (Object.hasOwn(sparkOpMap, action)) {
    const op = sparkOpMap[action as keyof typeof sparkOpMap];
    const threadId = action === "spark_thread" ? h.reqText(a.thread_id, "thread_id", 200) : h.optText(a.thread_id, "thread_id", 200);
    const res = await deps.sparkMail.invokeRead(op, compact({
      query: h.optText(a.query, "query", 500), threadId, folder: h.optText(a.folder, "folder", 120),
      unread: h.optBool(a.unread, "unread"), limit: h.optInt(a.limit, "limit", 1, 50),
      from: h.optText(a.from, "from", 200), to: h.optText(a.to, "to", 200),
    }), h.optText(a.env_id, "env_id", 120));
    if (!res.ok) throw new Error(res.error || "Spark Mail 读取失败。");
    return { untrustedData: true, ...res };
  }
  h.badArg(`不支持的 kulo_messages 操作 '${action}'。`);
}

function parseScheduleSpec(a: Record<string, unknown>, h: MainBrainToolArgHelpers): MainCheckinScheduleSpec | undefined {
  const kind = h.optText(a.schedule_kind, "schedule_kind", 32);
  let daysOfWeek: number[] | undefined;
  if (a.days_of_week !== undefined) {
    if (!Array.isArray(a.days_of_week) || a.days_of_week.length > 7 || !a.days_of_week.every((d) => typeof d === "number" && Number.isSafeInteger(d) && d >= 0 && d <= 6)) {
      h.badArg("days_of_week 无效。");
    }
    daysOfWeek = [...a.days_of_week];
  }
  const explicitTz = h.optText(a.timezone, "timezone", 128);
  const needsTz = kind === "daily" || kind === "weekly" || kind === "cron";
  const timezone = explicitTz ?? (needsTz ? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC") : undefined);
  const fields = compact({
    hour: h.optInt(a.hour, "hour", 0, 23),
    minute: h.optInt(a.minute, "minute", 0, 59),
    timezone,
    daysOfWeek,
    everySeconds: h.optInt(a.every_seconds, "every_seconds", 1800, 30 * 86400),
    expr: h.optText(a.cron_expr, "cron_expr", 120),
  });
  if (!kind && !Object.keys(fields).length) return undefined;
  const parsed = MainCheckinScheduleSpecSchema.safeParse({ kind, ...fields });
  if (!parsed.success) h.badArg("调度参数 schedule_kind 或字段无效。");
  return parsed.data;
}

export async function dispatchMainBrainSchedule(
  deps: MainBrainScheduleDeps,
  rawArgs: unknown,
  turn: MainBrainScheduleTurn,
  h: MainBrainToolArgHelpers,
): Promise<unknown> {
  const a = h.argsObj(rawArgs, SCHEDULE_FIELDS);
  const action = h.reqText(a.action, "action", 40);
  if (Object.hasOwn(ROOT_PLAN_ACTION_MAP, action)) {
    if (a.plan_version !== undefined) {
      h.badArg("持续计划动作请使用字符串修订版本（在 plan_json 的 version 字段传入），勿传数字 plan_version。");
    }
    const subAction = ROOT_PLAN_ACTION_MAP[action as keyof typeof ROOT_PLAN_ACTION_MAP];
    const id = subAction === "history" ? h.reqText(a.id, "id", 256) : h.optText(a.id, "id", 256);
    const planJson = subAction === "create" || subAction === "change" || subAction === "pause_until"
      ? h.reqText(a.plan_json, "plan_json", 30_000)
      : h.optText(a.plan_json, "plan_json", 30_000);
    if ((subAction === "list" && (id !== undefined || planJson !== undefined))
        || (subAction === "history" && planJson !== undefined)
        || ((subAction === "create" || subAction === "change" || subAction === "pause_until") && id !== undefined)) {
      h.badArg(`kulo_schedule(${action}) 包含多余或不匹配的参数。`);
    }
    const sourceEntryId = turn.inputEntryIds?.at(-1);
    if (turn.topicId !== "root" || turn.scopedTools || turn.relayRequestId
        || !sourceEntryId || !Number.isSafeInteger(sourceEntryId) || sourceEntryId <= 0) {
      throw new KuloHttpError(403, "workspace_scope_denied", "持续计划操作仅允许在 Kulo 主会话的当前用户请求中执行。");
    }
    if (!deps.service) throw new KuloHttpError(503, "main_brain_tool_unavailable", "持续计划服务暂不可用。");
    await turn.assertScope?.();
    const res = await deps.service(turn.conversationId, sourceEntryId, {
      ...compact({ service: "orchestrator", action: subAction, id, plan_json: planJson }),
      [ROOT_SCHEDULE_PLAN_GATE]: true,
    });
    await turn.assertScope?.();
    return res;
  }
  if (a.id !== undefined || a.plan_json !== undefined) {
    h.badArg("id 与 plan_json 仅适用于 plan_* 持续计划动作。");
  }
  const resolvedTurn = deps.mainCheckins.resolveScheduleTurn
    ? await deps.mainCheckins.resolveScheduleTurn(turn, BACKGROUND_CONTEXT)
    : {
        state: undefined,
        caller: {
          conversationId: turn.conversationId,
          topicId: turn.topicId,
          callerId: turn.topicId === "root" && !turn.scopedTools ? "kulo" : "member",
          isWorker: false,
          isManagement: false,
          isAutomaticTurn: Boolean(turn.relayRequestId),
        } satisfies ScheduleCaller,
      };
  const { caller, state: liveState } = resolvedTurn;
  if (action === "prefs_read" || action === "prefs_write") {
    if (turn.topicId !== "root" || turn.scopedTools || caller.callerId !== "kulo" || caller.isWorker) {
      throw scheduleAuthorityDenied("主动提醒偏好仅允许在 Kulo 主会话中访问。");
    }
    const projectId = liveState?.topics?.[turn.topicId]?.projectId ?? undefined;
    const sourceEntryId = turn.inputEntryIds?.at(-1);
    await turn.assertScope?.();
    if (action === "prefs_read") {
      if (
        a.content !== undefined || a.summary !== undefined || a.directory_revision !== undefined
        || a.expected_sha256 !== undefined || a.backup_id !== undefined
        || a.expected_preferences_revision !== undefined || a.plan_version !== undefined
      ) {
        h.badArg("prefs_read 不接受写入或版本参数。");
      }
      if (!deps.readProactivePreferences) throw new KuloHttpError(503, "main_brain_tool_unavailable", "主动提醒偏好读取暂不可用。");
      return deps.readProactivePreferences(projectId, {
        conversationId: turn.conversationId,
        sourceEntryId,
        turnToken: turn.turnToken,
      });
    }
    if (turn.relayRequestId || caller.isAutomaticTurn || !sourceEntryId || !Number.isSafeInteger(sourceEntryId) || sourceEntryId <= 0) {
      throw scheduleAuthorityDenied("自动唤醒、卡片动作或后台回执回合严禁写入主动提醒偏好。");
    }
    if (!deps.writeProactivePreferences) throw new KuloHttpError(503, "main_brain_tool_unavailable", "主动提醒偏好更新暂不可用。");
    const summary = deps.redact(h.reqText(a.summary, "summary", 256));
    const directoryRevision = h.optInt(a.directory_revision, "directory_revision", 0, Number.MAX_SAFE_INTEGER);
    if (directoryRevision === undefined) h.badArg("需要 directory_revision。");
    const expectedPreferencesRevision = h.optInt(a.expected_preferences_revision, "expected_preferences_revision", 0, Number.MAX_SAFE_INTEGER)
      ?? h.optInt(a.plan_version, "plan_version", 0, Number.MAX_SAFE_INTEGER);
    const rawSha = h.reqText(a.expected_sha256, "expected_sha256", 128);
    const backupId = h.optText(a.backup_id, "backup_id", 256);
    const hasContent = typeof a.content === "string";
    if (hasContent === Boolean(backupId)) {
      h.badArg("prefs_write 须二选一提供 content（写入）或 backup_id（回滚）。");
    }
    const content = hasContent ? (a.content as string).slice(0, 16_000) : undefined;
    const expected: IdentityVersion = {
      directoryRevision,
      sha256: rawSha === "missing" || rawSha === "null" ? null : rawSha,
    };
    const writeAction: "write" | "rollback" = backupId ? "rollback" : "write";
    const res = await deps.writeProactivePreferences(compact({
      action: writeAction,
      expected,
      expectedPreferencesRevision,
      conversationId: turn.conversationId,
      sourceEntryId,
      turnToken: turn.turnToken,
      content,
      backupId,
      summary,
    }));
    await turn.assertScope?.();
    return res;
  }
  if (
    a.content !== undefined || a.summary !== undefined || a.directory_revision !== undefined
    || a.expected_sha256 !== undefined || a.backup_id !== undefined || a.expected_preferences_revision !== undefined
  ) {
    h.badArg("content / summary / directory_revision / expected_sha256 / backup_id 仅适用于 prefs_write。");
  }
  if (action !== "checkin_list" && action !== "watch_list" && caller.isAutomaticTurn) {
    throw scheduleAuthorityDenied("自动唤醒或验收回调回合禁止创建、修改或暂停任何排程计划与免打扰设置。");
  }
  await turn.assertScope?.();

  const domain = h.optText(a.domain, "domain", 20) as "general" | "health" | undefined;
  if (domain && domain !== "general" && domain !== "health") h.badArg("domain 仅支持 general 或 health。");
  const delivery = h.optText(a.delivery, "delivery", 20) as "always" | "lark_changes" | undefined;
  const sources = a.sources !== undefined ? CheckinSourcesSchema.parse(a.sources) : undefined;
  const preferenceIds = h.optStrArr(a.preference_ids, "preference_ids", 16, 128);
  if (delivery && delivery !== "always" && delivery !== "lark_changes") h.badArg("delivery 仅支持 always 或 lark_changes。");

  if (action === "checkin_list") {
    const curOnly = h.optBool(a.current_topic_only, "current_topic_only") || caller.isAutomaticTurn;
    return {
      checkins: await deps.mainCheckins.list(compact({ domain, topicId: curOnly ? turn.topicId : undefined }), BACKGROUND_CONTEXT, caller),
    };
  }
  if (action === "checkin_create") {
    if (liveState && !canControlScheduleTarget(liveState, caller, { topicId: turn.topicId })) {
      throw scheduleAuthorityDenied();
    }
    const title = h.reqText(a.title, "title", 120);
    const instruction = h.reqText(a.instruction, "instruction", 1000);
    const schedule = parseScheduleSpec(a, h);
    if (!schedule) h.badArg("需要有效的 schedule_kind 与调度参数。");
    return {
      checkin: await deps.mainCheckins.create({
        topicId: turn.topicId, boundConversationId: turn.conversationId, domain: domain ?? "general",
        title: deps.mainCheckins.redact(title), instruction: deps.mainCheckins.redact(instruction),
        schedule, enabled: h.optBool(a.enabled, "enabled") ?? true, ...compact({ delivery, sources, preferenceIds }),
      }, BACKGROUND_CONTEXT, caller),
    };
  }
  if (action === "checkin_skip" || action === "checkin_move") {
    const id = h.reqText(a.checkin_id, "checkin_id", 120);
    const version = h.optInt(a.plan_version, "plan_version", 1, Number.MAX_SAFE_INTEGER);
    const nextRunAt = h.optInt(a.expected_at, "expected_at", 1, Number.MAX_SAFE_INTEGER);
    const at = h.optInt(a.next_at, "next_at", 1, Number.MAX_SAFE_INTEGER);
    if (!version || !nextRunAt || (action === "checkin_move") !== (at !== undefined)) {
      return h.badArg("请先查看计划，提交 plan_version、expected_at。只改下次执行时间时需提供 next_at（毫秒）。");
    }
    return { checkin: await deps.mainCheckins.adjustNext(id, { conversationId: turn.conversationId, version, nextRunAt }, at, BACKGROUND_CONTEXT, caller) };
  }
  if (action === "checkin_update" || action === "checkin_pause" || action === "checkin_resume" || action === "checkin_delete") {
    const id = h.reqText(a.checkin_id, "checkin_id", 120);
    if (action === "checkin_delete") {
      if (!(await deps.mainCheckins.delete(id, BACKGROUND_CONTEXT, caller))) throw new Error(`未找到定时计划 '${id}'。`);
      return { deleted: true, checkinId: id };
    }
    let checkin;
    if (action === "checkin_update") {
      const title = h.optText(a.title, "title", 120);
      const instruction = h.optText(a.instruction, "instruction", 1000);
      const patch = compact({
        title: title !== undefined ? deps.mainCheckins.redact(title) : undefined,
        instruction: instruction !== undefined ? deps.mainCheckins.redact(instruction) : undefined,
        enabled: h.optBool(a.enabled, "enabled"),
        schedule: parseScheduleSpec(a, h), delivery, sources, preferenceIds,
      });
      if (!Object.keys(patch).length) h.badArg("至少需提供一个更新字段。");
      checkin = await deps.mainCheckins.update(id, patch, BACKGROUND_CONTEXT, caller);
    } else {
      checkin = action === "checkin_pause"
        ? await deps.mainCheckins.pause(id, "owner_paused", BACKGROUND_CONTEXT, caller)
        : await deps.mainCheckins.resume(id, BACKGROUND_CONTEXT, caller);
    }
    if (!checkin) throw new Error(`未找到定时计划 '${id}'。`);
    return { checkin };
  }

  const summarizeSources = async () => {
    const [ws, doc] = await Promise.all([deps.workspaceSnapshot(), deps.assistantDocSnapshot(BACKGROUND_CONTEXT)]);
    return {
      activeSources: {
        macosNotifications: {
          enabled: ws.enabled,
          readyEnvs: ws.sources.filter((x) => x.permission === "granted").map((x) => x.envName),
          unreadyEnvs: ws.sources.filter((x) => x.permission !== "granted").map((x) => ({ name: x.envName, permission: x.permission })),
        },
        lark: { enabled: Boolean(ws.lark?.enabled), readyProfiles: (ws.lark?.profiles ?? []).filter((p) => p.ready).map((p) => p.name) },
        spark: { enabled: Boolean(ws.spark?.enabled) },
        appleHealth: { enabled: Boolean(doc?.appleHealth?.enabled), aiAccessEnabled: Boolean(doc?.appleHealth?.aiAccessEnabled), sourceState: doc?.appleHealthExt?.sourceState ?? "never_configured" },
        homeAssistant: { enabled: Boolean(ws.homeAssistant?.enabled), connected: Boolean(ws.homeAssistant?.connected) },
      },
      mutedApps: ws.mutedApps,
    };
  };
  const toWatchDraft = (cur?: AssistantWatchRule, topic?: string) => sanitizeWatchRuleInput({
    preferenceIds,
    label: h.optText(a.label, "label", 120) ?? cur?.label,
    mode: (h.optText(a.mode, "mode", 20) as AssistantWatchRule["mode"] | undefined) ?? cur?.mode,
    apps: h.optStrArr(a.apps, "apps", 16, 120) ?? cur?.apps,
    senders: h.optStrArr(a.senders, "senders", 16, 120) ?? cur?.senders,
    keywords: h.optStrArr(a.keywords, "keywords", 16, 120) ?? cur?.keywords,
    chatIds: h.optStrArr(a.chat_ids, "chat_ids", 16, 160) ?? cur?.chatIds,
    condition: h.optText(a.condition, "condition", 500) ?? cur?.condition,
    targetTopicId: cur ? cur.targetTopicId : topic,
    expiresInHours: h.optInt(a.expires_in_hours, "expires_in_hours", 0, 2160),
    expiresAt: cur && a.expires_in_hours === undefined ? cur.expiresAt : undefined,
  }, deps.redact);

  if (action === "watch_list") {
    const [st, src] = await Promise.all([deps.watchRules.list(), summarizeSources()]);
    const rules = liveState
      ? st.rules.filter((r) => canInspectScheduleTarget(liveState, caller, { topicId: r.targetTopicId || "root" }))
      : st.rules;
    return { rules, quietHours: st.quietHours ?? null, ...src };
  }
  if (action === "set_quiet_hours") {
    if (!canControlQuietHours(caller)) {
      throw scheduleAuthorityDenied("仅主会话或排程管理会话在当前本人指令下可修改全局免打扰时段。");
    }
    const qh = sanitizeQuietHoursInput({
      enabled: h.optBool(a.quiet_enabled, "quiet_enabled"),
      start: h.optText(a.quiet_start, "quiet_start", 16),
      end: h.optText(a.quiet_end, "quiet_end", 16),
      timezone: h.optText(a.quiet_timezone, "quiet_timezone", 128),
      mode: a.quiet_mode, revision: h.optInt(a.expected_revision, "expected_revision", 0, Number.MAX_SAFE_INTEGER),
    });
    return { quietHours: await deps.watchRules.setQuietHours(qh, { conversationId: turn.conversationId, inputEntryIds: turn.inputEntryIds ?? [] }) };
  }
  if (action === "watch_create") {
    const bindTopic = h.optBool(a.bind_current_topic, "bind_current_topic") !== false && turn.topicId !== "root" ? turn.topicId : undefined;
    if (liveState && !canControlScheduleTarget(liveState, caller, { topicId: bindTopic || "root" })) {
      throw scheduleAuthorityDenied();
    }
    const [src, rule] = await Promise.all([summarizeSources(), deps.watchRules.create(toWatchDraft(undefined, bindTopic))]);
    const conflicts = findMutedAppsConflict(rule.apps, src.mutedApps);
    const sm = src.activeSources;
    const anyOn = sm.macosNotifications.enabled || sm.lark.enabled || sm.spark.enabled ||
      sm.homeAssistant.enabled || (sm.appleHealth.enabled && sm.appleHealth.aiAccessEnabled);
    return compact({
      created: true, rule, ...src,
      mutedHint: conflicts.length ? `应用（${conflicts.join(", ")}）在静音列表。` : undefined,
      sourceHint: !anyOn ? "尚未开启任何消息采集源。" : undefined,
    });
  }
  if (action === "watch_update" || action === "watch_pause" || action === "watch_resume" || action === "watch_delete") {
    const id = h.reqText(a.rule_id, "rule_id", 120);
    const cur = (await deps.watchRules.list()).rules.find((r) => r.id === id);
    if (!cur) throw new Error(`未找到关注规则 '${id}'。`);
    if (liveState && !canControlScheduleTarget(liveState, caller, { topicId: cur.targetTopicId || "root" })) {
      throw scheduleAuthorityDenied();
    }
    if (action === "watch_delete") {
      if (!(await deps.watchRules.remove(id))) throw new Error(`未找到关注规则 '${id}'。`);
      return { deleted: true, ruleId: id };
    }
    if (action === "watch_pause" || action === "watch_resume") {
      const rule = await deps.watchRules.update(id, { status: action === "watch_pause" ? "paused" : "active" });
      if (!rule) throw new Error(`未找到关注规则 '${id}'。`);
      return { rule };
    }
    return { rule: await deps.watchRules.update(id, toWatchDraft(cur)) };
  }
  h.badArg(`不支持的 kulo_schedule 操作 '${action}'。`);
}

export function createGuardedMainBrainScheduleDeps(
  harness: Harness,
  schedule: MainBrainScheduleDeps | undefined,
): MainBrainScheduleDeps | undefined {
  if (!schedule) return undefined;
  type PrefsReadLease = { directoryRevision: number; sha256: string | null; preferencesRevision: number };
  const singleUsePrefsReadByTurn = new Map<string, PrefsReadLease>();
  const turnKeysOf = (meta?: { conversationId?: number; sourceEntryId?: number; turnToken?: string }): string[] => {
    const keys: string[] = [];
    if (meta?.turnToken) keys.push(`tok:${meta.turnToken}`);
    if (meta?.conversationId && meta?.sourceEntryId) keys.push(`entry:${meta.conversationId}:${meta.sourceEntryId}`);
    return keys;
  };
  const rememberSingleUsePrefsRead = (
    lease: PrefsReadLease,
    meta?: { conversationId?: number; sourceEntryId?: number; turnToken?: string },
  ) => {
    for (const k of turnKeysOf(meta)) {
      singleUsePrefsReadByTurn.set(k, lease);
      if (singleUsePrefsReadByTurn.size > 128) {
        const oldest = singleUsePrefsReadByTurn.keys().next().value;
        if (oldest !== undefined) singleUsePrefsReadByTurn.delete(oldest);
      }
    }
  };
  const consumeSingleUsePrefsReadBeforeQueue = (
    expected: IdentityVersion | undefined,
    meta?: { conversationId?: number; sourceEntryId?: number; turnToken?: string },
  ): number | undefined => {
    const keys = turnKeysOf(meta);
    let matched: PrefsReadLease | undefined;
    for (const k of keys) {
      const cur = singleUsePrefsReadByTurn.get(k);
      if (cur && !matched) matched = cur;
      singleUsePrefsReadByTurn.delete(k);
    }
    if (!matched || !expected) return undefined;
    if (expected.directoryRevision !== matched.directoryRevision || expected.sha256 !== matched.sha256) return undefined;
    return matched.preferencesRevision;
  };
  let prefsLockChain: Promise<void> = Promise.resolve();
  const withPrefsWriteLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = prefsLockChain.then(fn, fn);
    prefsLockChain = next.then(() => {}, () => {});
    return next;
  };
  return {
    ...schedule,
    readProactivePreferences: schedule.readProactivePreferences && (async (projectId, turnMeta) => {
      const res = await schedule.readProactivePreferences!(projectId, turnMeta);
      if (isRecord(res) && isRecord(res.version) && typeof res.version.directoryRevision === "number") {
        const rev = typeof res.version.preferencesRevision === "number"
          ? res.version.preferencesRevision
          : (typeof res.proactivePreferencesRevision === "number" ? res.proactivePreferencesRevision : 0);
        rememberSingleUsePrefsRead({
          directoryRevision: res.version.directoryRevision,
          sha256: typeof res.version.sha256 === "string" ? res.version.sha256 : null,
          preferencesRevision: rev,
        }, turnMeta);
      }
      return res;
    }),
    writeProactivePreferences: schedule.writeProactivePreferences && ((req) => {
      const consumedReadRev = consumeSingleUsePrefsReadBeforeQueue(req.expected, req);
      const arrivalExpectedRev = req.expectedPreferencesRevision ?? req.expected?.preferencesRevision ?? consumedReadRev;
      return withPrefsWriteLock(async () => {
        if (!req.conversationId || !req.sourceEntryId || req.sourceEntryId <= 0) {
          throw scheduleAuthorityDenied("主动提醒偏好写入必须绑定当前 Kulo 主会话的真实用户消息条目。");
        }
        const act: "write" | "rollback" = req.action ?? "write";
        const { opDigest, idempKey, cmdKey } = buildProactivePreferencesIdempotencyKeys({
          userEntryId: req.sourceEntryId, action: act, content: req.content, backupId: req.backupId, commandId: req.commandId,
        });
        const preCheck = await harness.commit(async (tx) => {
          const [st, cont] = await Promise.all([tx.doc(KuloStateDoc), tx.doc(WorkContinuityDoc)]);
          ensureWorkContinuityState(cont);
          if (!isActiveRootConversation(req.conversationId!, st) || st.topics?.root?.archived) {
            throw scheduleAuthorityDenied("主动提醒偏好仅允许在活跃的 Kulo 主会话中更新。");
          }
          const entry = await tx.entry(req.sourceEntryId! as EntryId);
          if (!entry || Number(entry.conversationId) !== req.conversationId
              || !(KuloUserEntry.is(entry) || UserEntry.is(entry)) || isAutomaticScheduleTurnEntry(entry)) {
            throw scheduleAuthorityDenied("自动唤醒、卡片动作或后台回执回合严禁写入主动提醒偏好。");
          }
          const userText = extractUserEntryPlainText(entry).trim();
          if (!hasExplicitProactivePreferenceWriteIntent(userText, act)) {
            throw scheduleAuthorityDenied("当前用户消息未包含明确的提醒或免打扰偏好修改意图，禁止顺手改写偏好。");
          }
          if (cmdKey && cont.proactivePreferencesCommandDigests?.[cmdKey] && cont.proactivePreferencesCommandDigests[cmdKey] !== opDigest) {
            throw new KuloHttpError(409, "proactive_preferences_command_conflict", "同一幂等 commandId 不能用于不同的偏好修改内容。");
          }
          const idempotentRev = cont.proactivePreferencesReceipts?.[idempKey]?.proactivePreferencesRevision
            ?? (cmdKey ? cont.proactivePreferencesReceipts?.[cmdKey]?.proactivePreferencesRevision : undefined)
            ?? cont.proactivePreferencesCommands?.[idempKey]
            ?? (cmdKey ? cont.proactivePreferencesCommands?.[cmdKey] : undefined);
          return { currentRev: cont.proactivePreferencesRevision ?? 0, idempotentRev };
        }, BACKGROUND_CONTEXT);

        if (preCheck.idempotentRev === undefined) {
          if (arrivalExpectedRev !== undefined) {
            if (arrivalExpectedRev !== preCheck.currentRev) {
              throw new KuloHttpError(
                409, "identityConflict",
                `主动提醒偏好单调版本冲突（expected=${arrivalExpectedRev}, actual=${preCheck.currentRev}），请先重新执行 prefs_read。`,
              );
            }
          } else if (preCheck.currentRev > 0) {
            throw new KuloHttpError(
              409, "identityConflict",
              `主动提醒偏好版本已演进至 revision=${preCheck.currentRev}，缺少明确 expected_preferences_revision 的旧写请求已被拒绝，请先重新执行 prefs_read。`,
            );
          }
        }
        const expectedWithRev: IdentityVersion | undefined = req.expected && arrivalExpectedRev !== undefined
          ? { ...req.expected, preferencesRevision: arrivalExpectedRev }
          : req.expected;
        return schedule.writeProactivePreferences!({
          ...req,
          ...(expectedWithRev ? { expected: expectedWithRev } : {}),
          ...(arrivalExpectedRev !== undefined ? { expectedPreferencesRevision: arrivalExpectedRev } : {}),
        });
      });
    }),
  };
}
