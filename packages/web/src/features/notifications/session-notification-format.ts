import type { MainSessionNotificationEvent, TopicSummary } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

const APP_NOTIFICATION_TITLE = "Kulo";

export const NEUTRAL_HEALTH_SUMMARY_ZH = "你有一条新的健康与训练更新";
export const NEUTRAL_HEALTH_SUMMARY_EN = "New health & training update";

export function localizeNeutralHealthSummary(
  text: string | undefined,
  translateFn: (zh: string, en: string) => string = t,
): string | undefined {
  if (text === undefined) return undefined;
  return text.trim() === NEUTRAL_HEALTH_SUMMARY_ZH
    ? translateFn(NEUTRAL_HEALTH_SUMMARY_ZH, NEUTRAL_HEALTH_SUMMARY_EN)
    : text;
}

export interface FormattedSessionNotification {
  title: string;
  body: string;
  topicId: string;
  eventId: string;
  dedupeKey: string;
  force?: boolean;
  soundOverride?: boolean;
}

export function formatMainSessionNotification(
  event: MainSessionNotificationEvent,
  options: {
    topics: readonly TopicSummary[];
    agentName: string;
  },
): FormattedSessionNotification {
  const notification = {
    title: APP_NOTIFICATION_TITLE,
    topicId: event.topicId,
    eventId: event.id,
    dedupeKey: event.dedupeKey?.trim() || `topic:${event.topicId}`,
    ...(event.breakthroughForeground === true ? { force: true } : {}),
    ...(event.soundOverride === true ? { soundOverride: true } : {}),
  };
  if (event.privateContext === true) {
    return { ...notification, body: t(NEUTRAL_HEALTH_SUMMARY_ZH, NEUTRAL_HEALTH_SUMMARY_EN) };
  }
  const summary = localizeNeutralHealthSummary(event.summary?.trim(), t);
  const topicFallback = event.topicId === "root"
    ? undefined
    : event.topicTitle?.trim()
      || options.topics.find((topic) => topic.id === event.topicId)?.title?.trim()
      || undefined;

  let body: string;
  if (event.kind === "assistant_alert") {
    const detail = summary || topicFallback;
    if (event.urgency === "critical") {
      body = detail
        ? t(`紧急告警：${detail}`, `Critical alert: ${detail}`)
        : t("收到紧急安全告警", "Critical alert received");
    } else {
      body = detail || t("收到重要提醒", "Important alert received");
    }
  } else if (event.kind === "attention_required") {
    const detail = summary || topicFallback;
    body = detail
      ? t(`需要确认：${detail}`, `Needs confirmation: ${detail}`)
      : t("需要你的确认", "Needs your confirmation");
  } else if (event.kind === "run_failed") {
    const detail = summary || topicFallback;
    body = detail
      ? t(`执行失败：${detail}`, `Run failed: ${detail}`)
      : t("任务执行失败", "Task failed");
  } else {
    body = summary
      || (topicFallback ? t(`已完成：${topicFallback}`, `Completed: ${topicFallback}`) : t("任务已完成", "Task completed"));
  }

  return { ...notification, body };
}
