import type { KuloDurableState } from "./state.js";
import { isWorkspaceAgentEnabled } from "./workspace-system-agents.js";

type State = Readonly<KuloDurableState> | undefined;

export function workspaceTopic(st: State, cid: number) {
  const tid = st?.conversationToTopic?.[String(cid)];
  const t = tid ? st?.topics?.[tid] : undefined;
  const lane = st?.workspaceLanes?.[String(cid)];
  if (!lane) return t;
  if (lane.groupCid === cid || !t || t.id !== tid || t.id === "root" || t.archived || t.collaboration?.enabled === false
    || (lane.memberId !== "kulo" && st?.workspaceAgents?.[lane.memberId]?.id !== lane.memberId)
    || st?.conversationToTopic?.[String(lane.groupCid)] !== tid || t.deletedAt != null || t.id !== lane.topicId || t.conversationId !== lane.groupCid
    || t.collaboration?.kind === "direct" || !t.collaboration?.members.includes(lane.memberId)
    || st?.workspaceReplies?.[String(cid)]?.author.id !== lane.memberId || !isWorkspaceAgentEnabled(st, lane.memberId)
    || (t.assistantRevision ?? 0) !== lane.revision) return;
  return { ...t, conversationId: cid, assistant: lane.assistant };
}

export function workspaceActor(st: State, cid: number) {
  const t = workspaceTopic(st, cid);
  if (st?.workspaceLanes?.[cid] && !t) return;
  const c = t?.collaboration;
  return t?.id === "root" || !c ? "kulo" : c.kind === "direct" ? c.members[0] : st?.workspaceReplies?.[String(cid)]?.author.id;
}
