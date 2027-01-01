import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { vals } from "./capability-helpers.js";
import { projectScope } from "./chat-project-scope.js";
import { KULO_AVATAR_SCOPE } from "./presentation-avatar.js";
import { assertProjectDataPolicy, KuloProjectsDoc, ProjectError } from "./projects.js";
import { isActiveSettingsConversation, SettingsAssistantDoc } from "./settings-doc.js";
import { KuloStateDoc, resolveTicketExecutionScope } from "./state.js";
import { canReadTicketUpload, type TicketReviewScope, type UploadMaterialization } from "./ticket-review.js";
import type { KuloUploadStore, StoredUploadRecord } from "./uploads.js";

export function conversationUploadScope(
  { state, projects, settings }: TicketReviewScope,
  grants?: { pinned?: Record<string, string>; capture?: Record<string, string> },
) {
  return (sc: string) => {
    const m = /^conversation:(\d+)$/.exec(sc);
    if (!m) return false;
    const id = Number(m[1]);
    const topic = vals(state.topics).find((t) => t.deletedAt == null && t.conversationId === id);
    if (!topic) return !grants?.pinned?.[sc] && isActiveSettingsConversation(id, settings);
    try {
      const key = projectScope(topic, projects);
      if (grants?.pinned && (grants.pinned[sc] ?? null) !== key) return false;
      if (grants?.capture && key) grants.capture[sc] = key;
      return true;
    } catch (err) {
      if (err instanceof ProjectError) return false;
      throw err;
    }
  };
}

export async function snapshotUploadScope(h: Pick<Harness, "snapshot">, ctx: Context) {
  const [state, projects, settings] = await Promise.all([h.snapshot(KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx), h.snapshot(SettingsAssistantDoc, ctx)]);
  if (!state) throw new ProjectError(403, "attachment_forbidden", "无法验证附件归属。");
  return { state, projects, settings };
}

export function assertMediaSourcePolicy(
  { state, projects }: TicketReviewScope, src: { projectId?: string | null; topicId?: string; ticketId?: string; conversationId?: number },
) {
  const check = (id?: string | null) => { if (id) assertProjectDataPolicy(projects?.projects[id]?.dataPolicy); };
  check(src.projectId);
  if (src.topicId) check(state.topics?.[src.topicId]?.projectId);
  const cid = src.conversationId;
  if (cid !== undefined) {
    const tid = state.conversationToTopic?.[String(cid)];
    const topic = tid ? state.topics?.[tid] : vals(state.topics).find((t) => t.conversationId === cid);
    check(topic?.projectId);
  }
  const ticket = src.ticketId ? state.tickets[src.ticketId] : cid !== undefined ? resolveTicketExecutionScope(state, cid)?.ticket : undefined;
  check(ticket?.projectId);
  check(ticket?.originProjectId);
  if (ticket?.originTopicId) check(state.topics?.[ticket.originTopicId]?.projectId);
}

// A restrictive source always wins over ownership, another conversation, or a ticket preview grant.
// undefined means the ordinary owner/conversation check still has to run.
export function canUseUploadSource(
  scope: TicketReviewScope, record: StoredUploadRecord, personal = false, materializingTicketId?: UploadMaterialization,
): boolean | undefined {
  try {
    if (record.sourceProjectId) assertMediaSourcePolicy(scope, { projectId: record.sourceProjectId });
    for (const ref of [...(record.referenceScopes ?? []), record.ownerId ?? ""]) {
      const cid = /^(?:conversation|agent|main):(\d+)$/.exec(ref)?.[1];
      if (cid) assertMediaSourcePolicy(scope, { conversationId: Number(cid) });
      else if (ref.startsWith("ticket:")) assertMediaSourcePolicy(scope, { ticketId: ref.slice(7) });
      else if (ref.startsWith("topic:")) assertMediaSourcePolicy(scope, { topicId: ref.slice(6) });
      else if (ref.startsWith("project:")) assertMediaSourcePolicy(scope, { projectId: ref.slice(8) });
    }
  } catch (err) {
    if (err instanceof ProjectError) return false;
    throw err;
  }
  return canReadTicketUpload(scope, record, personal, materializingTicketId);
}

export async function uploadReadChecker(h: Harness, uploads: KuloUploadStore, principal: string, ctx: Context, personal = false) {
  const scope = await snapshotUploadScope(h, ctx);
  const canReadConv = conversationUploadScope(scope);
  return (r: StoredUploadRecord) => {
    if (r.internalOnly || !principal) return false;
    return canUseUploadSource(scope, r, personal)
      ?? (uploads.isUploadOwner(r, principal)
        || !!r.referenceScopes?.some((sc) => sc.startsWith("personal-bot:") || sc === KULO_AVATAR_SCOPE || canReadConv(sc)));
  };
}

export interface MediaTargetScope { projectId?: string; topicId?: string; dataPolicy?: unknown }

export async function assertMediaTarget(h: Harness, target: MediaTargetScope, ctx: Context) {
  assertProjectDataPolicy(target.dataPolicy);
  const { projectId, topicId } = target;
  if (projectId === undefined && topicId === undefined) return;
  const [state, projects] = await Promise.all([h.snapshot(KuloStateDoc, ctx), h.snapshot(KuloProjectsDoc, ctx)]);
  const topic = topicId && state?.topics && Object.hasOwn(state.topics, topicId) ? state.topics[topicId] : undefined;
  if (topicId !== undefined && (!topic || topic.deletedAt != null)) throw new ProjectError(404, "topic_deleted", "会话已删除。");
  if (topic?.archived) throw new ProjectError(409, "topic_archived", "会话已归档，请还原后再继续发送。");
  if (projectId !== undefined && topic?.projectId != null && topic.projectId !== projectId) {
    throw new ProjectError(409, "project_binding_changed", "会话或关联目录已变更，请确认后重试。");
  }
  const actual = projectId ?? topic?.projectId ?? undefined;
  projectScope({ projectId: actual, targetDeviceId: topic?.targetDeviceId, collaboration: topic?.collaboration }, projects);
  return actual;
}

export const mediaUploadAccess = (h: Harness, uploads: KuloUploadStore, ctx: Context) => ({
  assertUploadTarget: (target: MediaTargetScope) => assertMediaTarget(h, target, ctx),
  resolveReadChecker: (principal: string, personal: boolean) => uploadReadChecker(h, uploads, principal, ctx, personal),
});
