import { createContext, useContext } from "react";
import type { WorkspaceAgent } from "@kulo/protocol";

export interface CollaborationContextValue {
  agents: WorkspaceAgent[];
  available: boolean;
  loading?: boolean;
  error?: string;
  reload: () => Promise<void>;
  editAgent: (id?: string) => void;
  editTopic: (id?: string, parentId?: string) => void;
  openTopic: (id: string) => void;
}

export const CollaborationContext = createContext<CollaborationContextValue>({
  agents: [], available: false, reload: async () => {}, editAgent: () => {}, editTopic: () => {}, openTopic: () => {},
});
export const useCollaboration = () => useContext(CollaborationContext);
