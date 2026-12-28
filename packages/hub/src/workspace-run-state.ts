import type * as P from "@kulo/protocol";
import type { KuloDurableState as State } from "./state.js";
import type { WorkspaceWatch } from "./workspace-watch.js";

export type WorkspaceLane = {
  topicId: string; groupCid: number; memberId: string; revision: number; assistant: P.TopicAssistant;
};
export type WorkspaceRun = {
  groupCid: number; memberId: string; sourceEntryId: number; submissionId: number;
  stopped?: boolean; failed?: boolean;
};
export type WorkspaceWake = WorkspaceWatch & { groupCid: number; cursor: number; revision: number };

export function registerWorkspaceRun(st: State, cid: number, sourceEntryId: number, submissionId: number) {
  const k = String(cid), topic = st.topics?.[st.conversationToTopic?.[k] ?? ""];
  const memberId = st.workspaceReplies?.[k]?.author.id;
  if (!memberId || !topic?.collaboration || topic.collaboration.kind === "direct") return;
  st.workspaceRuns ??= {};
  st.workspaceRuns[k] = { groupCid: topic.conversationId, memberId, sourceEntryId, submissionId };
}

export function activeMember(st: Readonly<State>, groupCid: number, memberId: string) {
  return Object.values(st.workspaceRuns ?? {}).some(r => r.groupCid === groupCid && r.memberId === memberId && !r.failed);
}

export function needsLane(st: Readonly<State>, groupCid: number, memberId: string) {
  return Object.values(st.workspaceRuns ?? {}).some(r => r.groupCid === groupCid && (!r.failed || r.memberId !== memberId))
    || Object.values(st.workspaceLanes ?? {}).some(l => l.groupCid === groupCid && l.memberId === memberId)
    || !!st.workspaceReplies?.[String(groupCid)]?.remaining.length;
}
