import type { MainSessionNotificationEvent, TopicSummary } from "@kulo/protocol";
import { previewText } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

export const NEUTRAL_HEALTH_SUMMARY_ZH = "你有一条新的健康与训练更新";
export const NEUTRAL_HEALTH_SUMMARY_EN = "New health & training update";

export const localizeNeutralHealthSummary = (text: string | undefined, translateFn: (zh: string, en: string) => string = t) =>
  text === undefined ? undefined : text.trim() === NEUTRAL_HEALTH_SUMMARY_ZH ? translateFn(NEUTRAL_HEALTH_SUMMARY_ZH, NEUTRAL_HEALTH_SUMMARY_EN) : text;

export interface FormattedSessionNotification {
  title: string; body: string; topicId: string; eventId: string; dedupeKey: string; force?: boolean; soundOverride?: boolean;
}

export function formatMainSessionNotification(
  event: MainSessionNotificationEvent,
  options: { topics: readonly TopicSummary[]; agentName: string },
): FormattedSessionNotification {
  // A reply must not replace a pending approval or failure for the same topic.
  const group = event.kind === "reply_completed" ? "topic" : event.kind;
  const base = {
    title: "Kulo", topicId: event.topicId, eventId: event.id, dedupeKey: event.dedupeKey?.trim() || `${group}:${event.topicId}`,
    ...(event.breakthroughForeground === true ? { force: true } : {}),
    ...(event.soundOverride === true ? { soundOverride: true } : {}),
  };
  if (event.privateContext === true) return { ...base, body: t(NEUTRAL_HEALTH_SUMMARY_ZH, NEUTRAL_HEALTH_SUMMARY_EN) };
  const summary = localizeNeutralHealthSummary(event.summary?.trim(), t);
  const topicFallback = event.topicId === "root" ? undefined : event.topicTitle?.trim() || options.topics.find((tp) => tp.id === event.topicId)?.title?.trim() || undefined;
  const detail = summary || topicFallback;
  const body = event.kind === "assistant_alert"
    ? (event.urgency === "critical" ? (detail ? t(`紧急告警：${detail}`, `Critical alert: ${detail}`) : t("收到紧急安全告警", "Critical alert received")) : (detail || t("收到重要提醒", "Important alert received")))
    : event.kind === "attention_required" ? (detail ? t(`需要确认：${detail}`, `Needs confirmation: ${detail}`) : t("需要你的确认", "Needs your confirmation"))
    : event.kind === "run_failed" ? (detail ? t(`执行失败：${detail}`, `Run failed: ${detail}`) : t("任务执行失败", "Task failed"))
    : summary || (topicFallback ? t(`已完成：${topicFallback}`, `Completed: ${topicFallback}`) : t("任务已完成", "Task completed"));
  return { ...base, body: previewText(body) };
}
