import { randomUUID } from "node:crypto";
import { defineExtension, GenerationTask, hook, ToolTask, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { arr, int, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  CheckinSourcesSchema, MainCheckinScheduleSpecSchema, MAX_ASSISTANT_HISTORY_HOURS,
  type AssistantItemView, type AssistantPendingAction, type AssistantPendingActionBinding,
  type AssistantQuietHours, type AssistantWatchRule, type AssistantWorkspaceSnapshot,
  type HomeAssistantAnnounceConfig, type HomeAssistantSentinelConfig, type HomeAssistantSnapshot,
  type LarkConnectorSnapshot, type MainCheckinScheduleSpec, type SparkConnectorSnapshot,
} from "@kulo/protocol";
import type { AssistantCoordinator } from "./assistant-engine.js";
import { findAssistantHistory, readAssistantHistory } from "./assistant-history-view.js";
import type { AssistantLedger } from "./assistant-ledger.js";
import { findMutedAppsConflict, sanitizeQuietHoursInput, sanitizeWatchRuleInput } from "./assistant-proactive.js";
import { AssistantDoc, computePendingActionPayloadHash } from "./assistant-state.js";
import { assertSafeHaServiceCallDeep, sanitizeServiceData, type HomeAssistantService } from "./connectors/home-assistant.js";
import { normalizeLarkReplyText, type LarkConnectorService } from "./connectors/lark-connector.js";
import type { SparkMailService, SparkStatusSnapshot } from "./connectors/spark-mail-service.js";
import {
  defineJsonTool, optBool as b, optEnum as e, optNum as n, optStr as s, optStrArr as sa,
  rawToolResult, strEnum, toolErrorResult, toolObj,
} from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import type { MainCheckinScheduler } from "./main-checkin-scheduler.js";
import {
  canControlQuietHours, canControlScheduleTarget, canInspectScheduleTarget,
  detectAutomaticTurnFromDescendingEntries, resolveScheduleCallerFromState,
  scheduleAuthorityDenied, type ScheduleCaller,
} from "./schedule-authority.js";
import { privateConnectionChat } from "./connection-access.js";
import { isMainOrchestratorApi } from "./settings-doc.js";
import { isActiveRootConversation, KuloStateDoc, type KuloDurableState } from "./state.js";
import { settleConversationTicketDeliveries } from "./workspace-workflow.js";

export { computePendingActionPayloadHash, normalizeLarkReplyText };

export const normalizeSparkDraftBodyText = (raw: unknown): string =>
  typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "").trim().slice(0, 8_000) : "";

export const normalizeSparkSingleLine = (raw: unknown, max: number): string =>
  typeof raw === "string" ? raw.replace(/[\r\n\t]+/g, " ").replace(/[\x00-\x1f\x7f]/gu, "").trim().slice(0, max) : "";

let pendingActionRevisionSeq = 0;
export const nextPendingActionRevision = (): number => ++pendingActionRevisionSeq;

export function resolveLarkProfileAccountId(snap: LarkConnectorSnapshot | undefined, profile: string): string | undefined {
  const pv = snap?.profiles?.find((p) => p.name === profile);
  const openId = pv?.openId?.trim();
  if (!openId) return undefined;
  return `${pv?.appId?.trim() || profile}:${openId}`;
}

export function larkReplyBinding(snap: LarkConnectorSnapshot, requested?: string) {
  const selected = snap.selectedProfiles ?? [];
  const profile = requested?.trim() || (selected.length === 1 ? selected[0] : selected.length ? undefined : "default");
  if (!profile || (selected.length && !selected.includes(profile))) return;
  const view = snap.profiles?.find((p) => p.name === profile);
  const accountId = resolveLarkProfileAccountId(snap, profile);
  if (profile.startsWith("connection-") || snap.profiles?.some((p) => p.deviceId)) {
    if (!snap.enabled || !selected.includes(profile) || !view?.ready || !accountId || !view.deviceId || !view.connectionRevision) return;
  }
  return { profile, accountId, envId: view?.deviceId, sourceVersion: view?.connectionRevision?.toString(),
    label: view?.accountLabel ? "飞书 · " + view.accountLabel : profile === "default" ? "飞书" : "飞书 (" + profile + ")" };
}

export function buildBoundPendingAction(input: {
  pfx: string;
  kind: AssistantPendingAction["kind"];
  label: string;
  targetLabel: string;
  fullBody: string;
  previewText?: string;
  driverId: AssistantPendingAction["driverId"];
  envId?: string;
  operation: string;
  params: Record<string, unknown>;
  binding: AssistantPendingActionBinding;
}): AssistantPendingAction {
  const binding = compact({ ...input.binding, driverId: input.binding.driverId ?? input.driverId });
  const envId = binding.envId ?? input.envId;
  const fullBody = input.fullBody;
  const previewText = (input.previewText ?? fullBody).slice(0, 400);
  const payloadHash = computePendingActionPayloadHash({
    kind: input.kind,
    driverId: input.driverId,
    operation: input.operation,
    envId,
    fullBody,
    binding,
    params: input.params,
  });
  return compact({
    actionId: `${input.pfx}-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    kind: input.kind,
    label: input.label,
    targetLabel: input.targetLabel.slice(0, 120),
    previewText,
    fullBody,
    payloadHash,
    actionRevision: nextPendingActionRevision(),
    binding,
    driverId: input.driverId,
    envId,
    operation: input.operation,
    params: input.params,
  }) as AssistantPendingAction;
}

type WatchPatch = Partial<Pick<AssistantWatchRule, "label" | "mode" | "status" | "apps" | "senders" | "keywords" | "chatIds" | "condition" | "targetTopicId" | "expiresAt">>;

export interface AssistantWatchRuleHost {
  list(): Promise<{ rules: AssistantWatchRule[]; quietHours?: AssistantQuietHours; mutedApps: string[] }>;
  create(draft: ReturnType<typeof sanitizeWatchRuleInput>): Promise<AssistantWatchRule>;
  update(ruleId: string, patch: WatchPatch): Promise<AssistantWatchRule | null>;
  remove(ruleId: string): Promise<boolean>;
  setQuietHours(qh: AssistantQuietHours, turn?: import("./quiet-policy.js").QuietToolTurn): Promise<AssistantQuietHours>;
}
interface WatchToolHost {
  watchRules?: AssistantWatchRuleHost; redact(t: string): string;
  workspaceSnapshot(): Promise<AssistantWorkspaceSnapshot>;
}
type CheckinToolHost = Pick<MainCheckinScheduler, "list" | "create" | "update" | "pause" | "resume" | "delete" | "redact" | "adjustNext">
  & Partial<Pick<MainCheckinScheduler, "runWhenActive">>;

const activeBuiltInToolCallers = new Map<number, { caller: ScheduleCaller; state?: Readonly<KuloDurableState> }>();
const BUILTIN_SCHEDULE_TOOLS = new Set(["kulo_assistant_watch", "kulo_main_checkin"]);
const createBuiltInScheduleCallerHook = () => hook(ToolTask, {
  beforeTool: async (call, api, ctx) => {
    if (!BUILTIN_SCHEDULE_TOOLS.has(call.name)) return undefined;
    const [state, entriesPage] = await Promise.all([
      api.snapshot(KuloStateDoc, ctx),
      api.entries({ order: "descending" }, 80, undefined, ctx),
    ]);
    const isAuto = detectAutomaticTurnFromDescendingEntries(entriesPage.items);
    const caller = resolveScheduleCallerFromState(state, {
      conversationId: Number(api.conversationId),
      isAutomaticTurn: isAuto,
    });
    activeBuiltInToolCallers.set(Number(api.conversationId), { caller, state });
    if (activeBuiltInToolCallers.size > 256) {
      const first = activeBuiltInToolCallers.keys().next().value;
      if (first !== undefined) activeBuiltInToolCallers.delete(first);
    }
    return undefined;
  },
  afterTool: (_res, _call, api) => {
    activeBuiltInToolCallers.delete(Number(api.conversationId));
    return undefined;
  },
});
function readBuiltInToolCaller(api: ToolExecutionApi, state: Readonly<KuloDurableState> | undefined) {
  const cached = activeBuiltInToolCallers.get(Number(api.conversationId));
  if (cached) return cached;
  return {
    state,
    caller: resolveScheduleCallerFromState(state, {
      conversationId: Number(api.conversationId),
      isAutomaticTurn: false,
    }),
  };
}
interface AssistantToolsHost extends WatchToolHost {
  ledger: AssistantLedger; sparkMail: SparkMailService;
  homeAssistant: HomeAssistantService; larkConnector: LarkConnectorService;
  isConversationInProactiveWake?(id: number): Promise<boolean>;
  configureNotifications(i: { enabled?: boolean; muteApp?: string; unmuteApp?: string }): Promise<AssistantWorkspaceSnapshot>;
  configureSpark(i: { enabled: boolean }): Promise<SparkConnectorSnapshot>;
  configureHomeAssistant(i: {
    enabled?: boolean; baseUrl?: string; token?: string; clearToken?: boolean;
    sentinel?: Partial<HomeAssistantSentinelConfig>; announce?: Partial<HomeAssistantAnnounceConfig>;
  }): Promise<HomeAssistantSnapshot>;
  configureLark(i: { enabled?: boolean; selectedProfiles?: string[] }): Promise<LarkConnectorSnapshot>;
  proposeDecisionCard(i: Parameters<AssistantCoordinator["proposeDecisionCard"]>[0]): Promise<AssistantItemView>;
}

const LIMITS = { maxBytes: 24_000, maxLines: 200 };
const fail = (m: string) => rawToolResult(toolErrorResult(m));
const req = (v: string | undefined, m: string) => {
  const t = v?.trim();
  if (!t) throw new Error(m);
  return t;
};
const parseObj = <T>(raw: string | undefined, name: string) => JSON.parse(req(raw, `缺少 ${name}`)) as T;
const settingsStatus = ({ enabled, revision, backgroundModel, advice }: AssistantWorkspaceSnapshot) => ({ enabled, revision, backgroundModel, advice });
const guardMain = (allowSettings = false) =>
  async (api: ToolExecutionApi, ctx: Parameters<typeof isMainOrchestratorApi>[1]) => {
    const r = await isMainOrchestratorApi(api, ctx);
    return !r.allowed || (r.isSettings ? !allowSettings : !privateConnectionChat(r.state, Number(api.conversationId)))
      ? (allowSettings ? "仅主对话或设置助手可用。" : "仅主对话或话题可用。") : undefined;
  };
const redactCatch = (get: () => { redact(t: string): string }, fb: string) =>
  (err: unknown) => toolErrorResult(get().redact(err instanceof Error ? err.message : fb));

type CardOpts = {
  key: string; app: string; src: string; envName?: string; title: string; summary: string;
  wake?: boolean; pfx: string; kind: AssistantPendingAction["kind"]; label: string;
  target: string; preview: string; fullBody?: string; binding?: AssistantPendingActionBinding;
  driver: AssistantPendingAction["driverId"]; envId?: string; op: string; params: Record<string, unknown>;
};

const cardRes = async (host: AssistantToolsHost, api: ToolExecutionApi, o: CardOpts, extra: Record<string, unknown> = {}) => {
  const suppressAlertNotification = o.wake
    ? Boolean(await host.isConversationInProactiveWake?.(Number(api.conversationId))) : undefined;
  const fullBody = o.fullBody ?? o.preview;
  const binding = o.binding ?? compact({
    driverId: o.driver,
    envId: o.envId,
    recipient: o.target.slice(0, 120),
    matter: compact({ accountKey: o.app, matterKey: o.key }),
  });
  return {
    proposed: true, ...extra,
    card: await host.proposeDecisionCard(compact({
      situationKey: o.key, sourceApp: o.app, sourceLabel: o.src, envName: o.envName,
      title: o.title.slice(0, 80), summary: o.summary.slice(0, 300), suppressAlertNotification,
      pendingAction: buildBoundPendingAction({
        pfx: o.pfx, kind: o.kind, label: o.label, targetLabel: o.target,
        fullBody, previewText: o.preview, driverId: o.driver, envId: o.envId,
        operation: o.op, params: o.params, binding,
      }),
    })),
  };
};
const haCardRes = (h: AssistantToolsHost, api: ToolExecutionApi, o: Omit<CardOpts, "app" | "src" | "driver">, extra?: Record<string, unknown>) =>
  cardRes(h, api, { ...o, app: "home-assistant", src: "智能家居", driver: "home-assistant" }, extra);

export function createAssistantWatchTool(get: () => WatchToolHost) {
  return defineJsonTool({
    name: "kulo_assistant_watch",
    description: "Watch rules & quiet hours. update/pause/resume/delete require rule_id. 关键词：关注规则 盯住 盯梢 提醒我 主动唤醒 必提醒 重要联系人 关键词唤醒 安静时段 免打扰 watch rule",
    parameters: toolObj({
      action: strEnum(["list", "create", "update", "pause", "resume", "delete", "set_quiet_hours"]),
      rule_id: s(), label: s(), mode: e(["once", "continuous"]),
      apps: sa(), senders: sa(), keywords: sa(), chat_ids: sa(), condition: s(), preference_ids: sa(),
      bind_current_topic: b(), expires_in_hours: n("0-2160"),
      quiet_enabled: b(), quiet_start: s("HH:MM"), quiet_end: s("HH:MM"), quiet_timezone: s("IANA"), quiet_mode: e(["smart", "strict"]), expected_revision: n("watch_list revision"),
    }),
    deferred: true, replay: "safe", outputLimits: LIMITS,
    guard: guardMain(), catchError: redactCatch(get, "关注规则操作失败。"),
    execute: async (a, api, ctx) => {
      const host = get(), wr = host.watchRules;
      if (!wr) return fail("未初始化关注规则服务。");
      const toDraft = (cur?: AssistantWatchRule, topic?: string) => sanitizeWatchRuleInput({
        label: a.label ?? cur?.label, mode: a.mode ?? cur?.mode, apps: a.apps ?? cur?.apps, preferenceIds: a.preference_ids,
        senders: a.senders ?? cur?.senders, keywords: a.keywords ?? cur?.keywords,
        chatIds: a.chat_ids ?? cur?.chatIds, condition: a.condition ?? cur?.condition,
        targetTopicId: cur ? cur.targetTopicId : topic, expiresInHours: a.expires_in_hours,
        expiresAt: cur && a.expires_in_hours === undefined ? cur.expiresAt : undefined,
      }, (t) => host.redact(t));
      const summarize = async () => {
        const [ws, doc] = await Promise.all([host.workspaceSnapshot(), api.snapshot(AssistantDoc, ctx)]);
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
      if (a.action === "list") {
        const [st, src, kState] = await Promise.all([wr.list(), summarize(), api.snapshot(KuloStateDoc, ctx)]);
        const { caller } = readBuiltInToolCaller(api, kState);
        const rules = kState
          ? st.rules.filter((r) => canInspectScheduleTarget(kState, caller, { topicId: r.targetTopicId || "root" }))
          : st.rules;
        return { rules, quietHours: st.quietHours ?? null, ...src };
      }
      const kState = await api.snapshot(KuloStateDoc, ctx);
      const { caller } = readBuiltInToolCaller(api, kState);
      if (caller.isAutomaticTurn) {
        return fail("自动唤醒或验收回调回合禁止创建、修改或删除关注规则与免打扰设置。");
      }
      if (a.action === "set_quiet_hours") {
        if (!canControlQuietHours(caller)) return fail("仅主会话或排程管理会话在当前本人指令下可修改全局免打扰时段。");
        const qh = sanitizeQuietHoursInput({
          enabled: a.quiet_enabled, start: a.quiet_start, end: a.quiet_end, timezone: a.quiet_timezone, mode: a.quiet_mode, revision: a.expected_revision,
        });
        return { quietHours: await wr.setQuietHours(qh, { conversationId: Number(api.conversationId) }) };
      }
      if (a.action === "create") {
        const cur = kState?.conversationToTopic?.[String(api.conversationId)];
        const topic = a.bind_current_topic !== false && cur && cur !== "root" ? cur : undefined;
        if (kState && !canControlScheduleTarget(kState, caller, { topicId: topic || "root" })) {
          return fail(scheduleAuthorityDenied().message);
        }
        const [src, rule] = await Promise.all([summarize(), wr.create(toDraft(undefined, topic))]);
        const conflicts = findMutedAppsConflict(rule.apps, src.mutedApps), sm = src.activeSources;
        const anyOn = sm.macosNotifications.enabled || sm.lark.enabled || sm.spark.enabled ||
          sm.homeAssistant.enabled || (sm.appleHealth.enabled && sm.appleHealth.aiAccessEnabled);
        return compact({
          created: true, rule, ...src,
          mutedHint: conflicts.length ? `应用（${conflicts.join(", ")}）在静音列表。` : undefined,
          sourceHint: !anyOn ? "尚未开启任何消息采集源。" : undefined,
        });
      }
      const id = req(a.rule_id, "需要 rule_id。"), notFound = `未找到规则 '${id}'。`;
      const cur = (await wr.list()).rules.find((r) => r.id === id);
      if (!cur) return fail(notFound);
      if (kState && !canControlScheduleTarget(kState, caller, { topicId: cur.targetTopicId || "root" })) {
        return fail(scheduleAuthorityDenied().message);
      }
      if (a.action === "delete") return (await wr.remove(id)) ? { deleted: true, ruleId: id } : fail(notFound);
      if (a.action === "pause" || a.action === "resume") {
        const u = await wr.update(id, { status: a.action === "pause" ? "paused" : "active" });
        return u ? { rule: u } : fail(notFound);
      }
      return { rule: await wr.update(id, toDraft(cur)) };
    },
  });
}

const checkinParams = toolObj({
  action: strEnum(["list", "create", "update", "pause", "resume", "delete", "skip", "move"]),
  plan_version: opt(int({ minimum: 1 })), expected_at: opt(int({ minimum: 1 })), next_at: opt(int({ minimum: 1 })),
  checkin_id: s(), domain: e(["health", "general"]), current_topic_only: b(),
  delivery: e(["always", "lark_changes"]), sources: sa(), preference_ids: sa(),
  title: opt(str({ minLength: 1, maxLength: 120 })), instruction: opt(str({ minLength: 1, maxLength: 1000 })),
  enabled: b(), schedule_kind: e(["daily", "weekly", "interval", "cron"]),
  hour: opt(int({ minimum: 0, maximum: 23 })), minute: opt(int({ minimum: 0, maximum: 59 })),
  timezone: s("IANA"), days_of_week: opt(arr(int({ minimum: 0, maximum: 6 }))),
  every_seconds: opt(int({ minimum: 1800, maximum: 30 * 86400 })),
  cron_expr: s("5-field cron (min >=15m interval)"),
});
const readSchedule = (a: Static<typeof checkinParams>): MainCheckinScheduleSpec | undefined => {
  const needsTz = a.schedule_kind === "daily" || a.schedule_kind === "weekly" || a.schedule_kind === "cron";
  const f = compact({
    hour: a.hour, minute: a.minute,
    timezone: a.timezone ?? (needsTz ? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC") : undefined),
    daysOfWeek: a.days_of_week, everySeconds: a.every_seconds, expr: a.cron_expr,
  });
  return !a.schedule_kind && !Object.keys(f).length ? undefined : MainCheckinScheduleSpecSchema.parse({ kind: a.schedule_kind, ...f });
};

export function createMainCheckinTool(get: () => CheckinToolHost) {
  return defineJsonTool({
    name: "kulo_main_checkin",
    description: "Recurring check-ins. create needs title, instruction and schedule_kind. Except list/create, supply checkin_id. Skip/move the next occurrence using plan_version=version, expected_at=nextRunAt, next_at (move only, epoch ms). Set sources (lark, spark, home-assistant, macos-notifications) and preference_ids for required dependencies. Use delivery=always for promised reports, lark_changes only for change-only Lark monitoring. 关键词：定时复盘 健康复盘 定期提醒 主动跟进",
    parameters: checkinParams, deferred: true, replay: "unsafe", outputLimits: LIMITS,
    catchError: redactCatch(get, "定时复盘操作失败。"),
    execute: async (a, api, ctx) => {
      const { allowed, state, isSettings } = await isMainOrchestratorApi(api, ctx);
      if (!allowed || isSettings || !privateConnectionChat(state, Number(api.conversationId))) return fail("仅主对话或话题可用。");
      const topicId = state?.conversationToTopic?.[String(api.conversationId)] ??
        (isActiveRootConversation(api.conversationId, state) ? "root" : undefined);
      const { caller } = readBuiltInToolCaller(api, state);
      const host = get();
      if (a.action === "list") {
        if ((a.current_topic_only || caller.isAutomaticTurn) && !topicId) return fail("当前会话无绑定话题。");
        const onlyCur = Boolean(a.current_topic_only || caller.isAutomaticTurn);
        return { checkins: await host.list(compact({ domain: a.domain, topicId: onlyCur ? topicId : undefined }), ctx, caller) };
      }
      if (caller.isAutomaticTurn) {
        return fail("自动唤醒或验收回调回合禁止创建、修改或删除定时计划。");
      }
      if (a.action === "create") {
        if (!topicId) return fail("当前会话无绑定话题。");
        if (state && !canControlScheduleTarget(state, caller, { topicId })) return fail(scheduleAuthorityDenied().message);
        const title = a.title?.trim(), instruction = a.instruction?.trim(), schedule = readSchedule(a);
        if (!title || !instruction || !schedule) return fail("需要 title、instruction 和 schedule_kind。");
        return {
          checkin: await host.create({
            topicId, boundConversationId: Number(api.conversationId), domain: a.domain ?? (a.delivery || a.sources ? "general" : "health"),
            ...compact({ delivery: a.delivery, sources: a.sources && CheckinSourcesSchema.parse(a.sources), preferenceIds: a.preference_ids }),
            title: host.redact(title), instruction: host.redact(instruction), schedule, enabled: a.enabled ?? true,
          }, ctx, caller),
        };
      }
      const id = req(a.checkin_id, "需要 checkin_id。"), missing = `未找到 '${id}'。`;
      if (a.action === "skip" || a.action === "move") {
        if (!a.plan_version || !a.expected_at || (a.action === "move") !== (a.next_at !== undefined)) {
          return fail("请提交 plan_version、expected_at。只改下次执行时间时需提供 next_at（毫秒）。");
        }
        return { checkin: await host.adjustNext(id, {
          conversationId: Number(api.conversationId), version: a.plan_version, nextRunAt: a.expected_at,
        }, a.next_at, ctx, caller) };
      }
      if (a.action === "delete") return (await host.delete(id, ctx, caller)) ? { deleted: true, checkinId: id } : fail(missing);
      let checkin;
      if (a.action === "update") {
        const patch = compact({
          title: a.title !== undefined ? host.redact(a.title.trim()) : undefined,
          instruction: a.instruction !== undefined ? host.redact(a.instruction.trim()) : undefined,
          enabled: a.enabled, schedule: readSchedule(a), delivery: a.delivery, preferenceIds: a.preference_ids,
          sources: a.sources && CheckinSourcesSchema.parse(a.sources),
        });
        if (!Object.keys(patch).length) return fail("至少需一个更新字段。");
        checkin = await host.update(id, patch, ctx, caller);
      } else checkin = a.action === "pause" ? await host.pause(id, "owner_paused", ctx, caller) : await host.resume(id, ctx, caller);
      return checkin ? { checkin } : fail(missing);
    },
  });
}

const pendingTicketSettlementByTask = new Set<number>();

export const createMainCheckinToolsExtension = (get: () => CheckinToolHost) =>
  defineExtension({
    name: "kulo-main-checkin-tools",
    tools: [createMainCheckinTool(get)],
    hooks: [
      createBuiltInScheduleCallerHook(),
      hook(GenerationTask, {
        beforeRequest: async (_messages, api, ctx) => {
          const cid = Number(api.conversationId);
          const st = await api.snapshot(KuloStateDoc, ctx);
          const hasCandidates = Object.values(st?.tickets ?? {}).some((t) =>
            t.originConversationId === cid && t.status === "ready" && Boolean(t.delegation && t.finalRelay),
          );
          if (hasCandidates) {
            pendingTicketSettlementByTask.add(api.taskId);
            if (pendingTicketSettlementByTask.size > 128) {
              const oldest = pendingTicketSettlementByTask.values().next().value;
              if (oldest !== undefined) pendingTicketSettlementByTask.delete(oldest);
            }
          } else {
            pendingTicketSettlementByTask.delete(api.taskId);
          }
          return undefined;
        },
        afterRun: async (_res, api, ctx) => {
          const hasCandidates = pendingTicketSettlementByTask.delete(api.taskId);
          if (!hasCandidates || ctx.abortSignal?.aborted) return undefined;
          await get().runWhenActive?.(async (harness, c) => {
            await settleConversationTicketDeliveries(harness, Number(api.conversationId), c);
          }, ctx);
          return undefined;
        },
      }),
    ],
  });

export function createAssistantToolsExtension(get: () => AssistantToolsHost) {
  return defineExtension({
    name: "kulo-assistant-tools",
    hooks: [createBuiltInScheduleCallerHook()],
    tools: [
      defineJsonTool({
        name: "kulo_assistant_digests",
        description: "Search digests (untrusted). 关键词：近期通知 摘要 飞书 Lark 飞书消息 群聊 私聊 未回复 巡检 微信消息 QQ消息 新通知 动态 个人助理 收件箱",
        parameters: toolObj({ query: s(), app: s(), hours: n(`1-${MAX_ASSISTANT_HISTORY_HOURS}, default 24`), limit: n("1-50") }),
        deferred: true, replay: "safe", outputLimits: LIMITS, guard: guardMain(),
        execute: async (a) => {
          const hours = Number.isFinite(a.hours) ? Math.max(1, Math.min(MAX_ASSISTANT_HISTORY_HOURS, a.hours!)) : 24;
          const limit = Number.isSafeInteger(a.limit) ? Math.max(1, Math.min(50, a.limit!)) : 20;
          return findAssistantHistory(get().ledger, { query: a.query, appId: a.app, hours, limit });
        },
      }),
      defineJsonTool({
        name: "kulo_assistant_event_read",
        description: "Read raw events by IDs (untrusted). 关键词：读取通知原文 查看消息详情 飞书原文 微信原文 通知详情",
        parameters: toolObj({ event_ids: arr(str()) }),
        deferred: true, replay: "safe", outputLimits: { maxBytes: 16_000, maxLines: 150 }, guard: guardMain(),
        execute: async (a) => {
          const host = get();
          return readAssistantHistory(host.ledger, a.event_ids, (t) => host.redact(t));
        },
      }),
      defineJsonTool({
        name: "kulo_assistant_read",
        description: "Read assistant status. 关键词：通知中心 个人助理 连接状态 本机加速 oMLX 本地小模型 本机小模型 潜意识模型 Subconscious model 硬件建议",
        parameters: toolObj({}), deferred: true, replay: "safe", outputLimits: LIMITS,
        guard: guardMain(true), execute: async (_a, api, ctx) => {
          const snapshot = await get().workspaceSnapshot();
          return (await isMainOrchestratorApi(api, ctx)).isSettings ? settingsStatus(snapshot) : snapshot;
        },
      }),
      defineJsonTool({
        name: "kulo_assistant_configure",
        description: "Configure notifications. 关键词：开启通知中心 关闭通知 静音应用。后台推理由用户在 Kulo 的潜意识模型设置中确认。",
        parameters: toolObj({
          enabled: b(), mute_app: s(), unmute_app: s(),
        }),
        deferred: true, replay: "safe", guard: guardMain(true),
        execute: async (a, api, ctx) => {
          const host = get();
          let snapshot = await host.workspaceSnapshot();
          if (a.enabled !== undefined || a.mute_app !== undefined || a.unmute_app !== undefined) {
            snapshot = await host.configureNotifications(compact({ enabled: a.enabled, muteApp: a.mute_app, unmuteApp: a.unmute_app }));
          }
          return { snapshot: (await isMainOrchestratorApi(api, ctx)).isSettings ? settingsStatus(snapshot) : snapshot };
        },
      }),
      defineJsonTool({
        name: "kulo_spark_mail",
        description: "Spark Mail query or L2 draft. thread needs thread_id, propose_draft needs body. 关键词：Spark 邮件 查邮件 邮件线索 邮件草稿 回复草稿 日程 Spark Mail",
        parameters: toolObj({
          action: strEnum(["status", "emails", "search", "thread", "events", "propose_draft", "configure"]),
          env_id: s(), query: s(), thread_id: s(), folder: s(), unread: b(), limit: n("1-50"),
          from: s(), to: s(), subject: s(), body: s(), title: s(), enabled: b(),
        }),
        deferred: true, replay: "safe", outputLimits: LIMITS,
        guard: guardMain(true), catchError: redactCatch(get, "Spark Mail 失败。"),
        execute: async (a, api, ctx) => {
          if ((await isMainOrchestratorApi(api, ctx)).isSettings) return fail("设置助手不能访问私人邮件连接。");
          const host = get();
          if (a.action === "status") return host.sparkMail.status(compact({ force: true, envId: a.env_id }));
          if (a.action === "configure") return host.configureSpark({ enabled: a.enabled !== false });
          if (a.action === "propose_draft") {
            const fullBody = normalizeSparkDraftBodyText(host.redact(req(a.body, "需要 body。")));
            if (!fullBody) return fail("草稿正文不能为空。");
            const reqEnvId = normalizeSparkSingleLine(a.env_id, 120) || undefined;
            const st = (await host.sparkMail.status(compact({ force: true, envId: reqEnvId }))) as SparkStatusSnapshot;
            if ((st.accountCount ?? 0) > 1 || (st.accountIds?.length ?? 0) > 1
                || (st.available === true && !st.accountId && (st.accountCount !== undefined || st.accountIds !== undefined))) {
              return fail("目标设备存在多个或无法唯一核验的 Spark 账号，Spark CLI 无法指定发件人，已拒绝生成草稿确认卡。");
            }
            const to = normalizeSparkSingleLine(a.to, 320) || undefined;
            const subj = normalizeSparkSingleLine(a.subject, 240) || undefined;
            const threadId = normalizeSparkSingleLine(a.thread_id, 200) || undefined;
            const boundEnvId = st.envId ?? reqEnvId;
            const rcpt = to ? (subj ? `${to} · ${subj}` : to) : (subj || "Spark 草稿箱");
            const situationKey = `spark-mail:${st.connectionId ? st.connectionId + ":" : ""}${threadId || to || subj || randomUUID()}`;
            return cardRes(host, api, {
              key: situationKey,
              app: "com.readdle.SparkDesktop", src: "Spark Mail", envName: st.envName,
              title: a.title?.trim() || subj || "邮件回复草稿待确认",
              summary: `已预拟草稿（${rcpt.slice(0, 80)}），确认后存至 Spark 草稿箱。`,
              wake: true, pfx: "spark-draft", kind: "spark_create_draft", label: "确认存为草稿",
              target: rcpt, preview: fullBody, fullBody, driver: "spark-mail", envId: boundEnvId,
              op: "create_draft",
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
            });
          }
          const op = ({ emails: "list_emails", thread: "read_thread", events: "list_events", search: "search" } as const)[a.action];
          const res = await host.sparkMail.invokeRead(op, compact({
            query: a.query, threadId: a.thread_id, folder: a.folder, unread: a.unread, limit: a.limit, from: a.from, to: a.to,
          }), a.env_id);
          return res.ok ? { untrustedData: true, ...res } : fail(res.error || "Spark Mail 失败。");
        },
      }),
      defineJsonTool({
        name: "kulo_home_assistant",
        description: "Home Assistant. call_service/propose_action(domain,service), get_automation/get_traces/propose_delete_automation(config_id), get_history(entity_ids), announce(text), propose_automation(automation_json), configure_sentinel(sentinel_json), configure_announce(announce_json). *_json 用 JSON 字符串。",
        parameters: toolObj({
          action: strEnum([
            "status", "entities", "migration_guide", "deploy_local", "configure", "call_service", "propose_action",
            "list_automations", "get_automation", "get_traces", "get_history", "propose_automation",
            "propose_delete_automation", "restore_automation", "announce", "configure_sentinel", "configure_announce",
          ]),
          domain: s(), service: s(), entity_id: s(), service_data_json: s("JSON-encoded service data object."), area: s(), query: s(),
          include_attributes: b(), base_url: s(), enabled: b(), confirmed: b(), install_xiaomi_home: b(),
          config_id: s(), automation_json: s(), backup_id: s(), entity_ids: sa(), hours: n(), text: s(),
          speaker_entity_id: s(), force: b(), sentinel_json: s(), announce_json: s(), title: s(), preview: s(),
        }),
        replay: "safe", outputLimits: LIMITS, guard: guardMain(true), catchError: redactCatch(get, "HA 操作失败。"),
        execute: async (a, api, ctx) => {
          if ((await isMainOrchestratorApi(api, ctx)).isSettings) return fail("设置助手不可读取或控制家庭设备。");
          const host = get(), ha = host.homeAssistant;
          const target = a.action.startsWith("propose_") ? await ha.actionBinding() : undefined;
          const card = (o: Omit<CardOpts, "app" | "src" | "driver">, extra?: Record<string, unknown>) => {
            if (!target) return fail("Home Assistant 连接已变更，请重新确认。");
            return haCardRes(host, api, { ...o, envId: target.envId, binding: {
              ...target, recipient: o.target.slice(0, 120), matter: { accountKey: target.connectionId, matterKey: o.key },
            } }, extra);
          };
          switch (a.action) {
            case "status": return ha.status({ includeMigration: true });
            case "migration_guide": return ha.adviseMigration();
            case "deploy_local": return ha.deployLocalContainer({ confirmed: a.confirmed === true, installXiaomiHome: a.install_xiaomi_home !== false });
            case "configure": return host.configureHomeAssistant(compact({ enabled: a.enabled, baseUrl: a.base_url }));
            case "configure_sentinel": return host.configureHomeAssistant({ sentinel: parseObj<Partial<HomeAssistantSentinelConfig>>(a.sentinel_json, "sentinel_json") });
            case "configure_announce": return host.configureHomeAssistant({ announce: parseObj<Partial<HomeAssistantAnnounceConfig>>(a.announce_json, "announce_json") });
            case "entities": {
              const q = compact({ domain: a.domain, area: a.area, query: a.query, includeAttributes: a.include_attributes });
              if (ha.listEntities(q).totalCount === 0) await ha.syncNow().catch(() => {});
              return ha.listEntities(q);
            }
            case "list_automations": return { automations: ha.listAutomations() };
            case "get_automation": return ha.getAutomationConfig(req(a.config_id, "需要 config_id。"));
            case "get_traces": return ha.getTraces(req(a.config_id, "需要 config_id。"));
            case "get_history": return a.entity_ids?.length ? ha.getHistory({ entityIds: a.entity_ids, hours: a.hours }) : fail("需要 entity_ids。");
            case "announce": return ha.announce(compact({ text: req(a.text, "需要 text。"), speakerEntityId: a.speaker_entity_id, urgency: "high" as const, force: a.force !== false }));
            case "restore_automation": return ha.restoreAutomationBackup(compact({ backupId: a.backup_id, configId: a.config_id }));
            case "propose_automation": {
              const v = await ha.validateAutomationDraft(parseObj<Record<string, unknown>>(a.automation_json, "automation_json"));
              const configId = a.config_id?.trim() || `kulo_${randomUUID().replaceAll("-", "").slice(0, 12)}`, sum = a.preview?.trim() || v.humanSummary;
              return card({
                key: `ha:auto:${configId}`, title: a.title?.trim() || `家居配置：${v.alias}`,
                summary: sum, pfx: "ha-auto", kind: "ha_upsert_automation", label: "确认生效", target: v.alias,
                preview: sum, op: "upsert_automation", params: { configId, config: v.normalized },
              }, { configId, summary: v.humanSummary });
            }
            case "propose_delete_automation": {
              const configId = req(a.config_id, "需要 config_id。"), m = ha.listAutomations().find((x) => x.configId === configId);
              if (m && !m.editable) return fail(`「${m.name}」为只读配置，无法删除。`);
              if (m && /(?:alarm|security|smoke|gas|leak|门锁|安防|烟雾|燃气|漏水)/i.test(`${m.name} ${m.entityId}`)) return fail(`物理安防红线：禁止删除「${m.name}」。`);
              const label = m?.name ?? configId, prev = a.preview?.trim() || `移除自动化：${label}`;
              return card({
                key: `ha:auto-del:${configId}`, title: a.title?.trim() || `移除家居配置：${label}`,
                summary: prev, pfx: "ha-del", kind: "ha_delete_automation", label: "确认移除", target: label,
                preview: prev, op: "delete_automation", params: { configId },
              }, { configId });
            }
            case "propose_action": {
              if (!a.domain || !a.service) return fail("需要 domain 与 service。");
              const sd = sanitizeServiceData(a.service_data_json), ents = ha.listEntities();
              const map = new Map(ents.entities.map((x) => [x.entityId, x])), t = a.entity_id ? map.get(a.entity_id) : undefined;
              await assertSafeHaServiceCallDeep({
                domain: a.domain, service: a.service, entityId: a.entity_id, deviceClass: t?.deviceClass,
                serviceData: sd, triggerSource: "user_confirmed_l2", context: { entities: map, stale: ents.stale },
              });
              const tgt = t?.name || a.entity_id || `${a.domain}.${a.service}`;
              const prev = a.preview?.trim() ? `${a.domain}.${a.service} → ${tgt}（${a.preview.trim()}）` : `${a.domain}.${a.service} → ${tgt}`;
              return card({
                key: `ha:${a.entity_id || `${a.domain}.${a.service}`}`, title: a.title?.trim() || `家居控制：${tgt}`,
                summary: prev, wake: true, pfx: "ha", kind: "ha_call_service", label: "确认执行", target: tgt,
                preview: prev, op: `${a.domain}.${a.service}`, params: compact({ domain: a.domain, service: a.service, entityId: a.entity_id, serviceData: sd }),
              });
            }
            default:
              if (!a.domain || !a.service) return fail("需要 domain 与 service。");
              return ha.callService(compact({ domain: a.domain, service: a.service, entityId: a.entity_id, serviceData: sanitizeServiceData(a.service_data_json), triggerSource: "user_direct" as const }));
          }
        },
      }),
      defineJsonTool({
        name: "kulo_lark_bridge",
        description: "Feishu/Lark IM. read_chat(chat_id), propose_reply(chat_id,text). thread_id requires reply_to_message_id.",
        parameters: toolObj({
          action: strEnum(["status", "sync_now", "configure", "list_chats", "read_chat", "search_messages", "propose_reply"]),
          enabled: b(), profiles: sa(), profile: s(), chat_id: s("oc_xxx"), thread_id: s("omt_xxx"), reply_to_message_id: s("om_xxx"),
          query: s(), hours: n(), limit: n("1-50"), text: s(), title: s(),
        }),
        replay: "safe", outputLimits: LIMITS, catchError: redactCatch(get, "飞书桥接失败。"),
        execute: async (a, api, ctx) => {
          const { allowed, isSettings, state } = await isMainOrchestratorApi(api, ctx);
          if (!allowed || (!isSettings && !privateConnectionChat(state, Number(api.conversationId)))) return fail("仅主对话、话题或设置助手可用。");
          const host = get(), lark = host.larkConnector;
          if (isSettings) return a.action === "status" ? { managedInConnections: true } : fail("设置助手不可操作私人飞书连接。");
          if (a.action === "status") return lark.status();
          if (a.action === "sync_now") return lark.syncNow();
          if (a.action === "configure") return host.configureLark(compact({ enabled: a.enabled, selectedProfiles: a.profiles }));
          const q = compact({ profile: a.profile, query: a.query, hours: a.hours, limit: a.limit });
          if (a.action === "list_chats") return lark.listChats(q);
          if (a.action === "read_chat") return lark.readChat({ ...q, chatId: req(a.chat_id, "需要 chat_id。") });
          if (a.action === "search_messages") return lark.searchMessages(compact({ ...q, chatId: a.chat_id?.trim() || undefined }));
          const chatId = req(a.chat_id, "需要 chat_id 与 text。");
          const fullBody = normalizeLarkReplyText(host.redact(req(a.text, "需要 chat_id 与 text。")));
          if (!fullBody) return fail("回复内容不能为空。");
          const threadId = a.thread_id?.trim() || undefined;
          const replyToMessageId = a.reply_to_message_id?.trim() || undefined;
          if (threadId && !replyToMessageId) {
            return fail("飞书话题回复必须提供被回复消息 ID（reply_to_message_id），已拒绝退化为全群发送。");
          }
          const binding = larkReplyBinding(await lark.status({ force: true }), a.profile);
          if (!binding) return fail("请明确选择已连接且可用的飞书账号。");
          const { profile, accountId, envId, sourceVersion } = binding;
          const targetDisplay = await lark.resolveReplyTargetDisplay?.({ profile, chatId, threadId, replyToMessageId }).catch(() => undefined);
          const situationKey = `lark:${profile}:${chatId}${threadId ? `:${threadId}` : ""}${replyToMessageId ? `:${replyToMessageId}` : ""}`;
          return cardRes(host, api, {
            key: situationKey, app: `lark:${profile}`,
            src: binding.label,
            title: a.title?.trim() || "飞书回复待确认", summary: fullBody.slice(0, 140),
            wake: true, pfx: "lark-reply", kind: "lark_send_reply", label: "确认发送",
            target: targetDisplay?.chatName ?? chatId, preview: fullBody, fullBody, driver: "lark-cli",
            op: replyToMessageId ? "im.messages.reply" : "im.messages.send",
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
          });
        },
      }),
      createAssistantWatchTool(get),
    ],
  });
}
