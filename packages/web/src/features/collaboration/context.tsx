import { createContext, useContext } from "react";
import type { ChatDisplayItem, TopicSummary, WorkspaceAgent, WorkspaceEffortView } from "@kulo/protocol";

export interface ChatEfforts {
  view?: WorkspaceEffortView;
  busy: boolean;
  select: (agentId: string, level: string | null) => void;
}

export interface CollaborationContextValue {
  agents: WorkspaceAgent[];
  efforts?: ChatEfforts;
  discussionAction?: (item: ChatDisplayItem) => { label: string; open: (selection?: string) => void } | undefined;
  available: boolean;
  loading?: boolean;
  error?: string;
  reload: () => Promise<void>;
  editAgent: (id?: string, tab?: "basic" | "soul" | "instructions" | "memory") => void;
  editTopic: (id?: string, parentId?: string) => void;
  editLegacyModel?: (topic: TopicSummary) => void;
  openTopic: (id: string, source?: "created") => void | Promise<void>;
}

export const CollaborationContext = createContext<CollaborationContextValue>({
  agents: [], available: false, reload: async () => {}, editAgent: () => {}, editTopic: () => {}, openTopic: () => {},
});
export const useCollaboration = () => useContext(CollaborationContext);
