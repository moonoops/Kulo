import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, num, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  MainCheckinScheduleSpecSchema,
  type AssistantQuietHours, type AssistantWatchRule, type AssistantWorkspaceSnapshot,
  type MainCheckin, type MainCheckinCreateInput, type MainCheckinDomain,
  type MainCheckinPausedReason, type MainCheckinScheduleSpec, type MainCheckinUpdateInput,
} from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { findMutedAppsConflict, sanitizeQuietHoursInput, sanitizeWatchRuleInput } from "./assistant-watch-rules.js";
import { isMainOrchestratorApi } from "./settings-doc.js";
import { isActiveRootConversation, KuloStateDoc } from "./state.js";

export interface AssistantWatchRuleHost {
  list(): Promise<{ rules: AssistantWatchRule[]; quietHours?: AssistantQuietHours; mutedApps: string[] }>;
  create(draft: ReturnType<typeof sanitizeWatchRuleInput>): Promise<AssistantWatchRule>;
  update(
    ruleId: string,
    patch: Partial<Pick<AssistantWatchRule, "label" | "mode" | "status" | "apps" | "senders" | "keywords" | "chatIds" | "condition" | "targetTopicId" | "expiresAt">>,
  ): Promise<AssistantWatchRule | null>;
  remove(ruleId: string): Promise<boolean>;
  setQuietHours(quietHours: AssistantQuietHours): Promise<AssistantQuietHours>;
}

export interface AssistantWatchToolHost {
  watchRules?: AssistantWatchRuleHost;
  redact(text: string): string;
  workspaceSnapshot(): Promise<AssistantWorkspaceSnapshot>;
}

export interface MainCheckinToolHost {
  list(filter?: { domain?: MainCheckinDomain; topicId?: string }): Promise<MainCheckin[]>;
  create(input: MainCheckinCreateInput): Promise<MainCheckin>;
  update(id: string, patch: MainCheckinUpdateInput): Promise<MainCheckin | null>;
  pause(id: string, reason?: MainCheckinPausedReason): Promise<MainCheckin | null>;
  resume(id: string): Promise<MainCheckin | null>;
  delete(id: string): Promise<boolean>;
  redact(text: string): string;
}

const textResult = (value: unknown) => ({
  output: [{ type: "text" as const, text: JSON.stringify(value) }],
});

const toolError = (text: string) => ({
  isError: true, output: [{ type: "text" as const, text }],
});

export function createAssistantWatchTool(get: () => AssistantWatchToolHost) {
  return defineTool({
    name: "kulo_assistant_watch",
    description: "Manage user-requested proactive wakeup watch rules and quiet hours (default empty until requested): watch specific people, chats, apps, keywords, or conditions for instant event-driven wakeup (one-shot or continuous) instead of creating polling schedules. 关键词：关注规则 盯住 盯梢 提醒我 主动唤醒 必提醒 重要联系人 关键词唤醒 安静时段 免打扰 watch rule",
    parameters: obj({
      action: oneOf(["list", "create", "update", "pause", "resume", "delete", "set_quiet_hours"]),
      rule_id: opt(str({ description: "Target watch rule ID when action is update/pause/resume/delete." })),
      label: opt(str({ description: "Concise Chinese/English label for the watch rule (<=60 chars)." })),
      mode: opt(oneOf(["once", "continuous"], { description: "'continuous' is the default for apple-health rules. Other apps default to 'once', which completes after the first alert." })),
      apps: opt(arr(str(), { description: "Optional app aliases or bundle IDs (e.g. apple-health, lark, spark, wechat, home-assistant)." })),
      senders: opt(arr(str(), { description: "Optional sender or group name filters (ASCII >=2 chars)." })),
      keywords: opt(arr(str(), { description: "Optional title/body keyword filters (ASCII >=2 chars)." })),
      chat_ids: opt(arr(str(), { description: "Optional exact chat IDs (e.g. Feishu oc_xxx)." })),
      condition: opt(str({ description: "Optional natural-language condition. The main agent evaluates apple-health conditions with read-only health access." })),
      bind_current_topic: opt(bool({ description: "Bind rule wakeup to current non-root topic (default true outside main chat)." })),
      expires_in_hours: opt(num({ description: "Optional expiry window in hours (0-2160)." })),
      quiet_enabled: opt(bool({ description: "Enable/disable quiet hours when action='set_quiet_hours'." })),
      quiet_start: opt(str({ description: "Quiet hours start in 24h HH:MM (e.g. '23:00')." })),
      quiet_end: opt(str({ description: "Quiet hours end in 24h HH:MM (e.g. '08:00')." })),
      quiet_timezone: opt(str({ description: "Optional IANA timezone (e.g. 'Asia/Shanghai')." })),
      allow_watch_rules: opt(bool({ description: "Allow watch rules to break through quiet hours (HA safety always breaks through)." })),
    }),
    deferred: true,
    replay: "safe",
    outputLimits: { maxBytes: 24_000, maxLines: 200 },
    execute: async (args, api, context) => {
      const { allowed, isSettings } = await isMainOrchestratorApi(api, context);
      if (!allowed || isSettings) {
        return { isError: true, output: [{ type: "text", text: "仅主对话或话题编排器可管理主动关注规则。" }] };
      }
      const host = get();
      if (!host.watchRules) {
        return { isError: true, output: [{ type: "text", text: "当前中枢尚未初始化关注规则服务。" }] };
      }
      const summarizeSources = async () => {
        const [ws, doc] = await Promise.all([host.workspaceSnapshot(), api.snapshot(AssistantDoc, context)]);
        const readyEnvs = ws.sources.filter((s) => s.permission === "granted").map((s) => s.envName);
        const unreadyEnvs = ws.sources
          .filter((s) => s.permission !== "granted")
          .map((s) => ({ name: s.envName, permission: s.permission }));
        return {
          activeSources: {
            macosNotifications: { enabled: ws.enabled, readyEnvs, unreadyEnvs },
            lark: { enabled: Boolean(ws.lark?.enabled), readyProfiles: (ws.lark?.profiles ?? []).filter((p) => p.ready).map((p) => p.name) },
            spark: { enabled: Boolean(ws.spark?.enabled) },
            appleHealth: {
              enabled: Boolean(doc?.appleHealth?.enabled),
              aiAccessEnabled: Boolean(doc?.appleHealth?.aiAccessEnabled),
              sourceState: doc?.appleHealthExt?.sourceState ?? "never_configured",
            },
            homeAssistant: { enabled: Boolean(ws.homeAssistant?.enabled), connected: Boolean(ws.homeAssistant?.connected) },
          },
          mutedApps: ws.mutedApps,
        };
      };
      try {
        if (args.action === "list") {
          const [state, sources] = await Promise.all([host.watchRules.list(), summarizeSources()]);
          return textResult({ rules: state.rules, quietHours: state.quietHours ?? null, ...sources });
        }
        if (args.action === "set_quiet_hours") {
          const qh = sanitizeQuietHoursInput({
            enabled: args.quiet_enabled !== false,
            start: args.quiet_start,
            end: args.quiet_end,
            timezone: args.quiet_timezone,
            allowWatchRules: args.allow_watch_rules,
          });
          const saved = await host.watchRules.setQuietHours(qh);
          return textResult({ quietHours: saved });
        }
        if (args.action === "create") {
          const stateDoc = await api.snapshot(KuloStateDoc, context);
          const currentTopicId = stateDoc?.conversationToTopic?.[String(api.conversationId)];
          const targetTopicId =
            args.bind_current_topic !== false && currentTopicId && currentTopicId !== "root"
              ? currentTopicId
              : undefined;
          const draft = sanitizeWatchRuleInput(
            {
              label: args.label,
              mode: args.mode,
              apps: args.apps,
              senders: args.senders,
              keywords: args.keywords,
              chatIds: args.chat_ids,
              condition: args.condition,
              targetTopicId,
              expiresInHours: args.expires_in_hours,
            },
            (t) => host.redact(t),
          );
          const sources = await summarizeSources();
          const rule = await host.watchRules.create(draft);
          const mutedConflicts = findMutedAppsConflict(rule.apps, sources.mutedApps);
          const anySourceOn =
            sources.activeSources.macosNotifications.enabled ||
            sources.activeSources.lark.enabled ||
            sources.activeSources.spark.enabled ||
            sources.activeSources.homeAssistant.enabled ||
            (sources.activeSources.appleHealth.enabled && sources.activeSources.appleHealth.aiAccessEnabled);
          return textResult({
            created: true,
            rule,
            ...sources,
            ...(mutedConflicts.length ? { mutedHint: `注意：相关应用（${mutedConflicts.join(", ")}）当前处于静音列表，可能需要先取消静音才能触发。` } : {}),
            ...(!anySourceOn ? { sourceHint: "当前尚未开启任何消息采集源（如 macOS 通知中心或飞书桥接），请询问或帮用户开启对应连接源使规则生效。" } : {}),
          });
        }
        const ruleId = args.rule_id?.trim();
        if (!ruleId) {
          return { isError: true, output: [{ type: "text", text: `${args.action} 需要提供 rule_id。` }] };
        }
        if (args.action === "delete") {
          const deleted = await host.watchRules.remove(ruleId);
          return deleted
            ? textResult({ deleted: true, ruleId })
            : { isError: true, output: [{ type: "text", text: `未找到关注规则 '${ruleId}'。` }] };
        }
        if (args.action === "pause" || args.action === "resume") {
          const updated = await host.watchRules.update(ruleId, { status: args.action === "pause" ? "paused" : "active" });
          return updated
            ? textResult({ rule: updated })
            : { isError: true, output: [{ type: "text", text: `未找到关注规则 '${ruleId}'。` }] };
        }
        const existing = (await host.watchRules.list()).rules.find((r) => r.id === ruleId);
        if (!existing) {
          return { isError: true, output: [{ type: "text", text: `未找到关注规则 '${ruleId}'。` }] };
        }
        const draft = sanitizeWatchRuleInput(
          {
            label: args.label ?? existing.label,
            mode: args.mode ?? existing.mode,
            apps: args.apps ?? existing.apps,
            senders: args.senders ?? existing.senders,
            keywords: args.keywords ?? existing.keywords,
            chatIds: args.chat_ids ?? existing.chatIds,
            condition: args.condition ?? existing.condition,
            targetTopicId: existing.targetTopicId,
            expiresInHours: args.expires_in_hours,
            expiresAt: args.expires_in_hours === undefined ? existing.expiresAt : undefined,
          },
          (t) => host.redact(t),
        );
        const updated = await host.watchRules.update(ruleId, draft);
        return textResult({ rule: updated });
      } catch (error) {
        return { isError: true, output: [{ type: "text", text: host.redact(error instanceof Error ? error.message : "关注规则操作失败。") }] };
      }
    },
  });
}

const checkinParameters = obj({
  action: oneOf(["list", "create", "update", "pause", "resume", "delete"]),
  checkin_id: opt(str({ description: "Required for update, pause, resume and delete." })),
  domain: opt(oneOf(["health", "general"], { description: "Filter list results or choose a domain on create (default health)." })),
  current_topic_only: opt(bool({ description: "List only check-ins bound to this topic." })),
  title: opt(str({ minLength: 1, maxLength: 120, description: "Short name for the check-in." })),
  instruction: opt(str({ minLength: 1, maxLength: 1000, description: "What to review and when to notify the user." })),
  enabled: opt(bool({ description: "Enable or pause this check-in (default true on create)." })),
  schedule_kind: opt(oneOf(["daily", "weekly", "interval"], { description: "When creating or replacing a schedule, supply its complete timing." })),
  hour: opt(int({ minimum: 0, maximum: 23, description: "Local hour for daily or weekly schedules." })),
  minute: opt(int({ minimum: 0, maximum: 59, description: "Local minute for daily or weekly schedules." })),
  timezone: opt(str({ description: "IANA time zone for daily or weekly schedules, e.g. Asia/Shanghai." })),
  days_of_week: opt(arr(int({ minimum: 0, maximum: 6 }), { description: "Weekly schedule days (0 = Sunday, 6 = Saturday)." })),
  every_seconds: opt(int({ minimum: 1800, maximum: 30 * 86400, description: "Interval in seconds." })),
});

function readCheckinSchedule(args: Static<typeof checkinParameters>): MainCheckinScheduleSpec | undefined {
  const fields = {
    ...(args.hour !== undefined && { hour: args.hour }),
    ...(args.minute !== undefined && { minute: args.minute }),
    ...(args.timezone !== undefined && { timezone: args.timezone }),
    ...(args.days_of_week !== undefined && { daysOfWeek: args.days_of_week }),
    ...(args.every_seconds !== undefined && { everySeconds: args.every_seconds }),
  };
  if (!args.schedule_kind && !Object.keys(fields).length) return undefined;
  return MainCheckinScheduleSpecSchema.parse({ kind: args.schedule_kind, ...fields });
}

export function createMainCheckinTool(get: () => MainCheckinToolHost) {
  return defineTool({
    name: "kulo_main_checkin",
    description: "Schedule recurring main-agent check-ins for this conversation, or manage existing check-ins. Use when the user asks for a periodic review. 关键词：定时复盘 健康复盘 定期提醒 主动跟进",
    parameters: checkinParameters,
    deferred: true,
    replay: "unsafe",
    outputLimits: { maxBytes: 24_000, maxLines: 200 },
    execute: async (args, api, context) => {
      const { allowed, state, isSettings } = await isMainOrchestratorApi(api, context);
      if (!allowed || isSettings) return toolError("仅主对话或话题编排器可管理定时复盘。");
      const topicId = state?.conversationToTopic?.[String(api.conversationId)] ??
        (isActiveRootConversation(api.conversationId, state) ? "root" : undefined);
      const host = get();
      try {
        if (args.action === "list") {
          if (args.current_topic_only && !topicId) return toolError("当前会话没有绑定话题。");
          const checkins = await host.list({
            ...(args.domain && { domain: args.domain }),
            ...(args.current_topic_only && { topicId }),
          });
          return textResult({ checkins });
        }
        if (args.action === "create") {
          if (!topicId) return toolError("当前会话没有绑定话题。");
          const title = args.title?.trim();
          const instruction = args.instruction?.trim();
          const schedule = readCheckinSchedule(args);
          if (!title || !instruction || !schedule) return toolError("创建定时复盘需要 title、instruction 和完整的 schedule_kind 时间设置。");
          const checkin = await host.create({
            topicId, boundConversationId: Number(api.conversationId), domain: args.domain ?? "health",
            title: host.redact(title), instruction: host.redact(instruction), schedule, enabled: args.enabled ?? true,
          });
          return textResult({ checkin });
        }
        const id = args.checkin_id?.trim();
        if (!id) return toolError(`${args.action} 需要提供 checkin_id。`);
        const missing = `未找到定时复盘 '${id}'。`;
        if (args.action === "delete") {
          return (await host.delete(id)) ? textResult({ deleted: true, checkinId: id }) : toolError(missing);
        }
        let checkin: MainCheckin | null;
        if (args.action === "update") {
          const schedule = readCheckinSchedule(args);
          const patch = {
            ...(args.title !== undefined && { title: host.redact(args.title.trim()) }),
            ...(args.instruction !== undefined && { instruction: host.redact(args.instruction.trim()) }),
            ...(args.enabled !== undefined && { enabled: args.enabled }),
            ...(schedule && { schedule }),
          };
          if (!Object.keys(patch).length) return toolError("更新定时复盘至少需要一个可修改的字段。");
          checkin = await host.update(id, patch);
        } else if (args.action === "pause") {
          checkin = await host.pause(id);
        } else if (args.action === "resume") {
          checkin = await host.resume(id);
        } else {
          return toolError("未知的定时复盘操作。");
        }
        return checkin ? textResult({ checkin }) : toolError(missing);
      } catch (error) {
        return toolError(host.redact(error instanceof Error ? error.message : "定时复盘操作失败。"));
      }
    },
  });
}

export function createMainCheckinToolsExtension(get: () => MainCheckinToolHost) {
  return defineExtension({ name: "kulo-main-checkin-tools", tools: [createMainCheckinTool(get)] });
}
