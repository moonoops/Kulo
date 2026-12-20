import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  CheckinSourcesSchema, MainCheckinScheduleSpecSchema,
  type AssistantItemView, type AssistantPendingAction, type AssistantWatchRule,
  type AssistantWorkspaceSnapshot, type MainBrainMcpToolName, type MainCheckinScheduleSpec,
} from "@kulo/protocol";
import type { AssistantCoordinator } from "./assistant-engine.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { findMutedAppsConflict, sanitizeQuietHoursInput, sanitizeWatchRuleInput } from "./assistant-proactive.js";
import type { AssistantDurableState } from "./assistant-state.js";
import type { LarkConnectorService } from "./connectors/lark-connector.js";
import type { SparkMailService } from "./connectors/spark-mail-service.js";
import { compact, isRecord } from "./core/validation.js";
import type { MainCheckinScheduler } from "./main-checkin-scheduler.js";
import type { AssistantWatchRuleHost } from "./tools-assistant.js";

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
  larkConnector: Pick<LarkConnectorService, "status" | "syncNow" | "listChats" | "readChat" | "searchMessages">;
  sparkMail: Pick<SparkMailService, "status" | "invokeRead">;
  proposeDecisionCard: (i: Parameters<AssistantCoordinator["proposeDecisionCard"]>[0]) => Promise<AssistantItemView>;
  isConversationInProactiveWake?: (conversationId: number) => Promise<boolean>;
  redact: (text: string) => string;
}

export interface MainBrainScheduleDeps {
  mainCheckins: Pick<MainCheckinScheduler, "list" | "create" | "update" | "pause" | "resume" | "delete" | "redact" | "adjustNext">;
  watchRules: AssistantWatchRuleHost;
  workspaceSnapshot: () => Promise<AssistantWorkspaceSnapshot>;
  assistantDocSnapshot: (ctx?: Context) => Promise<Readonly<AssistantDurableState> | undefined>;
  redact: (text: string) => string;
}

export interface MainBrainCapabilitySource {
  conversationId: number;
  topicId: string;
  envId: string;
  inputEntryIds: number[];
  sourceDeviceId?: string;
  callId: string;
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
  "kulo_memory" | "kulo_dispatch" | "kulo_tasks" | "kulo_messages" | "kulo_schedule"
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
): Promise<unknown> {
  const args = assertSafeCapabilityArgs(rawArgs, h);
  if (toolName === "kulo_life" && typeof args.action === "string" && args.action.startsWith("health_")) {
    turn.markPrivateHealth();
  }
  const key = MAIN_BRAIN_CAPABILITY_TOOL_MAP[toolName];
  const handler = capabilities?.[key];
  if (!handler) onUnavailable(toolName, key);
  return handler({ ...turn, callId: `mb-${toolName}:${turn.conversationId}:${randomUUID()}` }, args);
}

const MESSAGES_FIELDS = [
  "action", "query", "app", "hours", "limit", "event_ids", "profile", "chat_id", "text", "title",
  "env_id", "thread_id", "folder", "unread", "from", "to", "subject", "body",
] as const;

const SCHEDULE_FIELDS = [
  "action", "checkin_id", "plan_version", "expected_at", "next_at", "domain", "current_topic_only", "title", "instruction", "enabled", "delivery", "sources", "preference_ids",
  "schedule_kind", "hour", "minute", "timezone", "days_of_week", "every_seconds", "cron_expr",
  "rule_id", "label", "mode", "apps", "senders", "keywords", "chat_ids", "condition",
  "bind_current_topic", "expires_in_hours", "quiet_enabled", "quiet_start", "quiet_end",
  "quiet_timezone", "allow_watch_rules",
] as const;

export async function dispatchMainBrainMessages(
  deps: MainBrainMessagesDeps,
  rawArgs: unknown,
  turn: { conversationId: number },
  h: MainBrainToolArgHelpers,
): Promise<unknown> {
  const a = h.argsObj(rawArgs, MESSAGES_FIELDS);
  const action = h.reqText(a.action, "action", 40);
  if (action === "digests") {
    const hours = h.optInt(a.hours, "hours", 1, 336) ?? 24;
    const limit = h.optInt(a.limit, "limit", 1, 50) ?? 20;
    const items = await deps.ledger.searchDigests({
      query: h.optText(a.query, "query", 500),
      appId: h.optText(a.app, "app", 120),
      sinceMs: Date.now() - hours * 3_600_000,
      limit,
      foldShadowedNotifications: true,
    });
    return {
      untrustedData: true, count: items.length,
      digests: items.map(({ createdAt, appLabel: app, disposition: _d, situationKey: _k, ...rest }) =>
        compact({ ...rest, at: new Date(createdAt).toISOString(), app })),
    };
  }
  if (action === "event_read") {
    const ids = h.optStrArr(a.event_ids, "event_ids", 10, 160);
    if (!ids?.length) h.badArg("需要至少一个 event_id。");
    const events = await deps.ledger.readEventsByIds(ids, deps.redact);
    return {
      untrustedData: true,
      events: events.map((ev) => compact({
        id: ev.id, at: new Date(ev.occurredAt).toISOString(), app: ev.appLabel, appId: ev.appId,
        driverId: ev.driverId, title: ev.title, subtitle: ev.subtitle, threadHint: ev.threadHint,
        direction: ev.direction, messageMeta: ev.messageMeta, sender: ev.sender ?? ev.title, excerpt: ev.body.slice(0, 600),
      })),
    };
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
    const text = h.reqText(a.text, "text", 4000);
    const profile = h.optText(a.profile, "profile", 120) ?? "default";
    const title = h.optText(a.title, "title", 120) ?? "飞书回复待确认";
    const suppressAlertNotification = Boolean(await deps.isConversationInProactiveWake?.(turn.conversationId));
    return {
      proposed: true,
      card: await deps.proposeDecisionCard(compact({
        situationKey: `lark:${profile}:${chatId}`, sourceApp: `lark:${profile}`,
        sourceLabel: profile === "default" ? "飞书" : `飞书 (${profile})`,
        title: title.slice(0, 80), summary: text.slice(0, 140), suppressAlertNotification,
        pendingAction: {
          actionId: `lark-reply-${randomUUID().slice(0, 8)}`, kind: "lark_send_reply" as const,
          label: "确认发送", targetLabel: chatId.slice(0, 120), previewText: text.slice(0, 400),
          driverId: "lark-cli" as const, operation: "im.messages.send",
          params: { profile, chatId, text: text.slice(0, 4_000) },
        } as AssistantPendingAction,
      })),
    };
  }
  if (action === "spark_status") {
    return deps.sparkMail.status(compact({ force: true, envId: h.optText(a.env_id, "env_id", 120) }));
  }
  if (action === "spark_propose_draft") {
    const body = h.reqText(a.body, "body", 8000);
    const envId = h.optText(a.env_id, "env_id", 120);
    const st = await deps.sparkMail.status(compact({ envId }));
    const to = h.optText(a.to, "to", 200), subj = h.optText(a.subject, "subject", 240);
    const threadId = h.optText(a.thread_id, "thread_id", 200);
    const rcpt = to ? (subj ? `${to} · ${subj}` : to) : (subj || "Spark 草稿箱");
    const suppressAlertNotification = Boolean(await deps.isConversationInProactiveWake?.(turn.conversationId));
    return {
      proposed: true,
      card: await deps.proposeDecisionCard(compact({
        situationKey: `spark-mail:${threadId || to || subj || randomUUID()}`,
        sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark Mail", envName: st.envName,
        title: (h.optText(a.title, "title", 120) || subj || "邮件回复草稿待确认").slice(0, 80),
        summary: `已预拟草稿（${rcpt.slice(0, 80)}），确认后存至 Spark 草稿箱。`,
        suppressAlertNotification,
        pendingAction: compact({
          actionId: `spark-draft-${randomUUID().slice(0, 8)}`, kind: "spark_create_draft" as const,
          label: "确认存为草稿", targetLabel: rcpt.slice(0, 120), previewText: body.slice(0, 400),
          driverId: "spark-mail" as const, envId: st.envId, operation: "create_draft",
          params: compact({ replyToThreadId: threadId, to, subject: subj, body: body.slice(0, 8_000) }),
        }) as AssistantPendingAction,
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
  turn: { conversationId: number; topicId: string },
  h: MainBrainToolArgHelpers,
): Promise<unknown> {
  const a = h.argsObj(rawArgs, SCHEDULE_FIELDS);
  const action = h.reqText(a.action, "action", 40);
  const domain = h.optText(a.domain, "domain", 20) as "general" | "health" | undefined;
  if (domain && domain !== "general" && domain !== "health") h.badArg("domain 仅支持 general 或 health。");
  const delivery = h.optText(a.delivery, "delivery", 20) as "always" | "lark_changes" | undefined;
  const sources = a.sources !== undefined ? CheckinSourcesSchema.parse(a.sources) : undefined;
  const preferenceIds = h.optStrArr(a.preference_ids, "preference_ids", 16, 128);
  if (delivery && delivery !== "always" && delivery !== "lark_changes") h.badArg("delivery 仅支持 always 或 lark_changes。");

  if (action === "checkin_list") {
    const curOnly = h.optBool(a.current_topic_only, "current_topic_only");
    return {
      checkins: await deps.mainCheckins.list(compact({ domain, topicId: curOnly ? turn.topicId : undefined }), BACKGROUND_CONTEXT),
    };
  }
  if (action === "checkin_create") {
    const title = h.reqText(a.title, "title", 120);
    const instruction = h.reqText(a.instruction, "instruction", 1000);
    const schedule = parseScheduleSpec(a, h);
    if (!schedule) h.badArg("需要有效的 schedule_kind 与调度参数。");
    return {
      checkin: await deps.mainCheckins.create({
        topicId: turn.topicId, boundConversationId: turn.conversationId, domain: domain ?? "general",
        title: deps.mainCheckins.redact(title), instruction: deps.mainCheckins.redact(instruction),
        schedule, enabled: h.optBool(a.enabled, "enabled") ?? true, ...compact({ delivery, sources, preferenceIds }),
      }, BACKGROUND_CONTEXT),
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
    return { checkin: await deps.mainCheckins.adjustNext(id, { conversationId: turn.conversationId, version, nextRunAt }, at) };
  }
  if (action === "checkin_update" || action === "checkin_pause" || action === "checkin_resume" || action === "checkin_delete") {
    const id = h.reqText(a.checkin_id, "checkin_id", 120);
    if (action === "checkin_delete") {
      if (!(await deps.mainCheckins.delete(id, BACKGROUND_CONTEXT))) throw new Error(`未找到定时计划 '${id}'。`);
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
      checkin = await deps.mainCheckins.update(id, patch, BACKGROUND_CONTEXT);
    } else {
      checkin = action === "checkin_pause"
        ? await deps.mainCheckins.pause(id, "owner_paused", BACKGROUND_CONTEXT)
        : await deps.mainCheckins.resume(id, BACKGROUND_CONTEXT);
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
    return { rules: st.rules, quietHours: st.quietHours ?? null, ...src };
  }
  if (action === "set_quiet_hours") {
    const qh = sanitizeQuietHoursInput({
      enabled: h.optBool(a.quiet_enabled, "quiet_enabled") !== false,
      start: h.optText(a.quiet_start, "quiet_start", 16),
      end: h.optText(a.quiet_end, "quiet_end", 16),
      timezone: h.optText(a.quiet_timezone, "quiet_timezone", 128),
      allowWatchRules: h.optBool(a.allow_watch_rules, "allow_watch_rules"),
    });
    return { quietHours: await deps.watchRules.setQuietHours(qh) };
  }
  if (action === "watch_create") {
    const bindTopic = h.optBool(a.bind_current_topic, "bind_current_topic") !== false && turn.topicId !== "root" ? turn.topicId : undefined;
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
    if (action === "watch_delete") {
      if (!(await deps.watchRules.remove(id))) throw new Error(`未找到关注规则 '${id}'。`);
      return { deleted: true, ruleId: id };
    }
    if (action === "watch_pause" || action === "watch_resume") {
      const rule = await deps.watchRules.update(id, { status: action === "watch_pause" ? "paused" : "active" });
      if (!rule) throw new Error(`未找到关注规则 '${id}'。`);
      return { rule };
    }
    const cur = (await deps.watchRules.list()).rules.find((r) => r.id === id);
    if (!cur) throw new Error(`未找到关注规则 '${id}'。`);
    return { rule: await deps.watchRules.update(id, toWatchDraft(cur)) };
  }
  h.badArg(`不支持的 kulo_schedule 操作 '${action}'。`);
}
