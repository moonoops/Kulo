import type { TopicSummary, VoiceCallSession } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";

export interface VoiceCallTarget {
  topicId: string;
  title: string;
  projectId?: string;
  groupRevision?: number;
  callee?: { id: string; name: string };
  checkTarget?: (target: VoiceCallTarget) => void;
}

export function topicCallTarget(
  topic: TopicSummary | undefined, topicId: string, title: string, projectId = topic?.projectId,
): VoiceCallTarget {
  const scope = topic?.collaboration;
  const group = topicId !== "root" && (scope?.kind === "topic" || scope?.kind === "item");
  return { topicId, title, ...(projectId ? { projectId } : {}), ...(group ? { groupRevision: scope.revision } : {}) };
}

export const callTitle = ({ title, callee }: VoiceCallTarget) => callee ? `${callee.name} · ${title}` : title;

export const reselectMessage = () => t("通话对象已变更，请重新选择。", "Call target changed. Choose a member again.");

// The same binding is required for initial setup, reconnect and a change of transport.
export function callTargetFields({ groupRevision, callee }: VoiceCallTarget) {
  if (groupRevision === undefined && !callee) return {};
  if (!callee?.id || !Number.isSafeInteger(groupRevision)) throw new Error(reselectMessage());
  return { targetAgentId: callee.id, expectedWorkspaceRevision: groupRevision };
}

export function verifyCallTarget(target: VoiceCallTarget, session: VoiceCallSession, previousGroupId?: string) {
  return !target.callee || (session.topicId === target.topicId && session.targetAgentId === target.callee.id
    && (!previousGroupId || session.callGroupId === previousGroupId));
}
