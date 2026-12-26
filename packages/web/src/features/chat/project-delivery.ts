import { matchesTopicDirectory, type ProjectView, type TicketCardView, type TopicSummary } from "@kulo/protocol";
import { translate as t } from "../../kulo-i18n";
import type { ReliableEnvelopeInput } from "./reliable-outbox";

export interface ChatRoutes {
  topics: readonly TopicSummary[];
  projects: readonly ProjectView[];
  tickets: readonly TicketCardView[];
  deliveryScope?: string;
}
export type CheckChatTarget = (topicId: string, ticketId?: string) => void;

function reject(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}
function changed(): never {
  return reject("project_binding_changed", t("目录或授权已变更，请核对后重新编辑发送。", "The folder or its permissions changed. Check the destination and edit your message before sending again."));
}

// The directory id and its grant version identify a location without persisting a path or project notes.
const binding = (id: string, p?: ProjectView) => JSON.stringify([id, p?.deviceId, p?.directoryId, p?.grantRevision]);
export function composerProjectBinding(routes: ChatRoutes, topic?: TopicSummary, ticketId?: string) {
  const id = ticketId ? routes.tickets.find((x) => x.id === ticketId)?.projectId : topic?.projectId;
  return id == null ? null : binding(id, routes.projects.find((x) => x.id === id));
}

export function chatProjectBinding(routes: ChatRoutes, target: { topicId?: string; ticketId?: string; targetDeviceId?: string }, local?: TopicSummary) {
  const ticket = target.ticketId ? routes.tickets.find((x) => x.id === target.ticketId) : undefined;
  if (target.ticketId && !ticket) changed();
  const topicId = ticket?.originTopicId ?? target.topicId ?? "root";
  const topic = local?.id === topicId ? local : routes.topics.find((x) => x.id === topicId);
  if ((!topic && topicId !== "root") || topic?.deletedAt != null || topic?.archived) {
    reject("topic_not_found", t("原话题已删除或归档，请重新选择话题。", "The original topic was deleted or archived. Select another topic."));
  }
  if (ticket && topic?.projectId && topic.projectId !== ticket.projectId) changed();
  const projectId = ticket?.projectId ?? topic?.projectId;
  if (projectId == null) return null;
  const p = routes.projects.find((x) => x.id === projectId);
  if (p?.dataPolicy !== undefined) {
    reject("project_data_policy_unsupported", t("当前无法保证资料只留在这台设备，已暂停发送。", "Sending is paused because the data cannot be kept on this device."));
  }
  if (!p || !p.id || p.deletedAt != null || p.error || p.requiresAuthorization || !p.deviceId || !p.directoryId || !Number.isSafeInteger(p.grantRevision)
    || p.grantRevision < 1 || (p.availability !== "ready" && p.availability !== "offline")) {
    reject("project_directory_unavailable", t("目录不可用，请检查目录授权后重试。", "The folder is unavailable. Check its permissions and try again."));
  }
  // A migrated conversation keeps its original grant even after the same folder is authorized again.
  if (topic?.projectId && !matchesTopicDirectory(topic, projectId, p.grantRevision)) {
    reject("project_binding_changed", t("目录授权已变更，请在话题设置中核对关联目录。", "Folder access changed. Check linked folders in topic settings."));
  }
  if ([target.targetDeviceId, topic?.targetDeviceId, ticket?.envId].some((id) => id && id !== p.deviceId)) {
    reject("project_topic_device_locked", t("指定设备与目录所在设备不一致，请重新确认。", "The folder is on a different device. Check the destination."));
  }
  if (p.availability === "offline") reject("project_device_offline", t("目录所在设备已离线，请等它上线后再试。", "The device hosting this folder is offline. Try again when it reconnects."));
  return binding(p.id, p);
}

export function checkChatTarget(
  original: ChatRoutes, current: ChatRoutes, topicId: string, ticketId?: string, local?: TopicSummary,
  draftBinding?: string | null, savedTopicId?: string,
): void {
  const target = ticketId ? { ticketId } : { topicId };
  const expected = chatProjectBinding(original, target, local);
  if (original.deliveryScope !== current.deliveryScope || (draftBinding !== undefined && expected !== draftBinding)
    || expected !== chatProjectBinding(current, savedTopicId ? { topicId: savedTopicId } : target, local)) changed();
}

export function queuedProjectBinding(routes: ChatRoutes, message: ReliableEnvelopeInput) {
  switch (message.type) {
    case "chat.send":
    case "chat.retry":
    case "ticket.steer":
    case "ticket.retry":
      return chatProjectBinding(routes, message);
    default:
      return undefined; // Never prevent a stop, cancellation or cleanup.
  }
}

export function checkQueuedProjectBinding(routes: ChatRoutes, message: ReliableEnvelopeInput, expected?: string | null) {
  const current = queuedProjectBinding(routes, message);
  // A legacy queued project body has no verifiable destination. Keep it available for manual editing.
  if (current !== undefined && current !== (expected ?? null)) changed();
}
