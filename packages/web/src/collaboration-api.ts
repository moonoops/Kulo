import type * as P from "@kulo/protocol";
import { apiRequest } from "./kulo-api-rest";

const base = "/api/collaboration";
const agents = base + "/agents";
const prefs = base + "/preferences";
const efforts = base + "/efforts";

function notifyProfiles() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("kulo:workspace-agents-changed"));
}

export const collaborationApi = {
  listAgents: (signal?: AbortSignal) => apiRequest<P.WorkspaceAgent[]>(agents, { signal }),
  getEfforts: (topicId: string, signal?: AbortSignal) =>
    apiRequest<P.WorkspaceEffortView>(efforts + "?topicId=" + encodeURIComponent(topicId), { signal }),
  async saveEffort(input: P.WorkspaceEffortInput) {
    const view = await apiRequest<P.WorkspaceEffortView>(efforts, { method: "POST", body: input });
    if (!view.groupId) notifyProfiles();
    return view;
  },
  async saveAgent(input: P.WorkspaceAgentInput) {
    const record = await apiRequest<P.WorkspaceAgent>(agents, { method: "POST", body: input });
    notifyProfiles();
    return record;
  },
  async deleteAgent(id: string, revision: number) {
    await apiRequest(agents + "/" + encodeURIComponent(id), { method: "DELETE", body: { revision } });
    notifyProfiles();
  },
  saveTopic: (input: P.CollaborationTopicInput) =>
    apiRequest<P.TopicSummary>(base + "/topics", { method: "POST", body: input }),
  getPreferences: (signal?: AbortSignal) => apiRequest<P.WorkspacePreferences>(prefs, { signal }),
  savePreferences: (input: P.WorkspacePreferences) =>
    apiRequest<P.WorkspacePreferences>(prefs, { method: "PUT", body: input }),
};
