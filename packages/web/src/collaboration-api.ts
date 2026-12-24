import type * as P from "@kulo/protocol";
import { apiRequest } from "./kulo-api-rest";

const base = "/api/collaboration";
const agents = base + "/agents";
const prefs = base + "/preferences";

function notifyProfiles() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("kulo:workspace-agents-changed"));
}

export const collaborationApi = {
  listAgents: (signal?: AbortSignal) => apiRequest<P.WorkspaceAgent[]>(agents, { signal }),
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
