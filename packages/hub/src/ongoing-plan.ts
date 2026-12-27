import { createHash } from "node:crypto";
import type { Tx } from "@earendil-works/pi-durable";
import type { AssistantWatchRule, MainCheckin, MainCheckinPausedReason, OngoingPlanControl, TopicSummary } from "@kulo/protocol";
import { hasMutedAssistantApp, type AssistantDurableState } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { validPreferenceIds } from "./memory-preferences.js";

export const planVersion = (fields: unknown) => createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
export const planError = (message: string) => new KuloHttpError(409, "plan_conflict", message);
export const sourceEnabled = (doc: Readonly<AssistantDurableState>, source: string) => {
  if (source === "lark") return Boolean(doc.lark?.enabled);
  if (source === "spark") return Boolean(doc.spark?.enabled);
  if (source === "home-assistant") return Boolean(doc.homeAssistant?.enabled);
  if (source === "apple-health") return Boolean(doc.appleHealth?.enabled && doc.appleHealth.aiAccessEnabled && doc.appleHealthExt?.sourceState !== "owner_paused");
  return doc.enabled;
};
export const planSources = (c: Pick<MainCheckin, "delivery" | "sources" | "domain">) =>
  [...new Set<string>([...(c.sources ?? []), ...(c.delivery === "lark_changes" ? ["lark"] : c.domain === "health" ? ["apple-health"] : [])])];

export function watchSources(rule: Pick<AssistantWatchRule, "apps">) {
  return [...new Set((rule.apps ?? []).map((id) => {
    if (/^(lark(:.+)?|feishu|飞书|com\.(electron\.lark|bytedance\.(lark|feishu)))$/i.test(id)) return "lark";
    if (/^(spark|spark ?mail|com\.readdle\.sparkdesktop(\.appstore)?)$/i.test(id)) return "spark";
    if (/^(home-assistant|ha|homeassistant|智能家居|米家)$/i.test(id)) return "home-assistant";
    if (/^(apple-health|apple health|applehealth|healthkit|健康|苹果健康)$/i.test(id)) return "apple-health";
    return "macos-notifications";
  }))];
}
export function revisePlan(record: { plan?: OngoingPlanControl }) {
  record.plan ??= { revision: 0 };
  record.plan.revision++;
  delete record.plan.pausedUntil;
  return record.plan;
}
export const reasonText: Record<MainCheckinPausedReason, string> = {
  owner_paused: "已暂停", source_revoked: "来源已停用或权限已变更", preference_changed: "依赖的偏好已变更",
  topic_archived: "原话题已归档", topic_deleted: "原话题已删除", root_rotated: "原对话已更换", owner_unavailable: "原负责人不可用或已更换",
};

export type PlanAuthority = (tx: Pick<Tx, "doc">, topic: TopicSummary) => Promise<boolean>;

export async function planProblem(
  tx: Pick<Tx, "doc">, topic: TopicSummary | undefined, plan: OngoingPlanControl | undefined,
  sources: readonly string[], assistant: Readonly<AssistantDurableState>, available?: PlanAuthority, ids = plan?.preferenceIds,
): Promise<MainCheckinPausedReason | undefined> {
  if (!topic || topic.deletedAt != null) return "topic_deleted";
  if (sources.some((source) => !sourceEnabled(assistant, source))) return "source_revoked";
  if (ids?.length && !await validPreferenceIds(tx, ids, topic.projectId ?? undefined)) return "preference_changed";
  if ((plan?.assistantRevision != null && plan.assistantRevision !== (topic.assistantRevision ?? 0)) ||
      (topic.assistant && available && !await available(tx, topic))) return "owner_unavailable";
  return undefined;
}

export type PlanRevoke = { topicId?: string; changedOwner?: string; preferenceIds?: readonly string[]; allPreferences?: boolean; source?: string; profiles?: readonly string[]; mutedApp?: string };
export function revocationReason(
  target: PlanRevoke, topicId: string | undefined, sources: readonly string[], ids?: readonly string[], apps?: readonly string[], profile?: string,
): MainCheckinPausedReason | undefined {
  if (target.changedOwner && topicId === target.changedOwner) return "owner_unavailable";
  if (target.topicId && topicId === target.topicId) return "topic_deleted";
  const normProfile = profile?.trim().toLowerCase();
  const normApps = apps?.map((a) => a.trim().toLowerCase());
  const selected = target.source !== "lark" || !target.profiles || target.profiles.some((id) => {
    const pid = id.trim().toLowerCase();
    return Boolean(pid && (normProfile === pid || normApps?.includes(`lark:${pid}`)));
  });
  const mutedPrefix = target.mutedApp ? `${target.mutedApp.trim().toLowerCase()}:` : "";
  const mutedHit = Boolean(target.mutedApp && (hasMutedAssistantApp(apps, target.mutedApp) || normApps?.some((a) => a.startsWith(mutedPrefix))));
  if ((target.source && selected && sources.includes(target.source)) || mutedHit) return "source_revoked";
  if (ids?.some((id) => target.allPreferences || target.preferenceIds?.includes(id))) return "preference_changed";
  return undefined;
}
