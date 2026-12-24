import type { ThinkingEffort, TopicAssistant } from "./domain.js";

/** Public identity captured with an answer so renames cannot change attribution. */
export interface WorkspaceAuthor {
  id: string;
  name: string;
  avatar?: string;
}

/** Owner-only fields are never included in a conversation summary or an answer. */
export interface WorkspaceAgent extends WorkspaceAuthor {
  topicId: string;
  revision: number;
  /** Assigned by the Hub, independent of the editable display name. */
  systemRole?: "kulo" | "orchestrator" | "evolver";
  enabled?: boolean;
  /** Specialist execution grants survive a rename, but not a model change or a toggle. */
  bindingRevision?: number;
  assistant?: TopicAssistant;
  /** Only for specialists following Kulo's direct model. */
  thinkingLevelOverride?: ThinkingEffort;
  instructions: string;
  memory: string;
}

export interface WorkspaceAgentInput {
  id?: string;
  revision?: number;
  name: string;
  avatar?: string | null;
  /** For specialists omission keeps the binding, null follows Kulo's direct model. */
  assistant?: TopicAssistant | null;
  /** When following Kulo, omit to keep the effort or pass null to inherit again. */
  thinkingLevelOverride?: ThinkingEffort | null;
  enabled?: boolean;
  allowBackgroundInference?: boolean;
  /** The connected model configuration shown when granting background use. */
  expectedModelRevision?: number;
  /** Required for ordinary members. Specialist documents are managed by the Hub. */
  instructions?: string;
  memory?: string;
}

export interface WorkspacePreferences {
  revision: number;
  text: string;
}

/** Re-authorizing a different path must not redirect an existing topic. */
export interface CollaborationDirectory {
  projectId: string;
  grantRevision: number;
}

export interface TopicCollaboration {
  kind: "direct" | "topic" | "item";
  members: string[];
  revision: number;
  /** Read-only mirror for direct conversations on clients without settings access. */
  enabled?: boolean;
  adminId?: string;
  parentId?: string;
  done?: boolean;
  archivedWithParent?: boolean;
  /** Existing topic-specific choice, retained until its membership changes. */
  legacyAssistant?: TopicAssistant;
  avatar?: string;
  note?: string;
  directories?: CollaborationDirectory[];
}

/** Omit id for a new topic/item. Classic topics have an initial revision of zero. */
export interface CollaborationTopicInput {
  id?: string;
  revision?: number;
  title?: string;
  members?: string[];
  parentId?: string;
  done?: boolean;
  avatar?: string | null;
  note?: string;
  adminId?: string | null;
  directories?: CollaborationDirectory[];
}
