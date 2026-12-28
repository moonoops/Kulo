import type { ThinkingEffort, TopicAssistant, TopicSummary } from "./domain.js";

/** Public identity captured with an answer so renames cannot change attribution. */
export interface WorkspaceAuthor {
  id: string;
  name: string;
  avatar?: string;
  /** Explicit group effort in effect when this answer started. Never inferred from today's settings. */
  thinkingLevelOverride?: ThinkingEffort;
  /** Custom display name at the time of the reply. Never use this to select a model option. */
  thinkingLevelLabel?: string;
}

export interface WorkspaceEffortMember {
  id: string;
  name: string;
  defaultLevel: ThinkingEffort;
  /** Absent when following the Agent. Selecting the same level explicitly still pins it. */
  effort?: ThinkingEffort;
  options: Array<{ id: ThinkingEffort; label?: string }>;
}

export interface WorkspaceEffortView {
  topicId: string;
  /** The parent group for an item. No group for a private conversation. */
  groupId?: string;
  revision: string;
  members: WorkspaceEffortMember[];
}

export interface WorkspaceEffortInput {
  topicId: string;
  agentId: string;
  revision: string;
  thinkingLevel: ThinkingEffort | null;
}

/** Owner-only fields are never included in a conversation summary or an answer. */
export interface WorkspaceAgent extends WorkspaceAuthor {
  topicId: string;
  revision: number;
  /** Assigned by the Hub, independent of the editable display name. */
  systemRole?: "kulo" | "orchestrator" | "evolver";
  enabled?: boolean;
  /** Execution grants survive a rename. Toggling a member or rebinding a specialist revokes them. */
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
  /** External clients share the roles revision. Pin it when granting Pi background access. */
  expectedRolesRevision?: number;
  /** Required for ordinary profile edits. Status changes may omit both documents. */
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

/** For old chats the original directory identity is never a fallback grant. */
export function matchesTopicDirectory(topic: Pick<TopicSummary, "projectId" | "collaboration">, id: string, revision?: number) {
  const scope = topic.collaboration;
  const pinned = scope?.legacyGrantRevision;
  if (pinned !== undefined && (id !== topic.projectId || revision !== pinned)) return false;
  const ref = scope?.directories?.find(d => d.projectId === id);
  return ref ? ref.grantRevision === revision : pinned === undefined && topic.projectId === id;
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
  /** Original grant of a historical item. Unlinking must not grant access via its legacy projectId. */
  legacyGrantRevision?: number;
  /** Stored only on a group. Items resolve the current parent on each new turn. */
  thinkingLevels?: Record<string, ThinkingEffort>;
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

const blank = (s: string) => s.replace(/[^\n]/g, " ");
const reports = /(?:他|她|它|对方|别人|同事|老板|有人|据|原文|转述|转发|引用|示例|例如|比如|假如|假设)(?:曾经|刚才|之前)?(?:说|写|提议|建议|要求|表示|希望|的意思是|[:：])|\b(?:he|she|they) (?:said|wrote|suggested)\b|\b(?:forwarded|example|quote):/iu;

/** Blank non-address text without moving UTF-16 offsets. The editor uses the
 * raw draft and the Hub checks the normalized message against its own roster. */
export function workspaceMentionSource(text: string) {
  return text
    .replace(/```[^]*?(?:```|$)|~~~[^]*?(?:~~~|$)|`[^`\n]*`/g, blank)
    .replace(/<(?:code|pre|blockquote)\b[^>]*>[^]*?<\/(?:code|pre|blockquote)>/gi, blank)
    .replace(/^[ \t]*>[^\n]*|^.*(?:转发消息|以下是原文|Begin forwarded message).*[^]*/gim, blank)
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu, blank)
    .replace(/\b(?:https?|plugin|app):\/\/[^\s<>()]+|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, blank)
    .replace(/\[[^\]]+\]\([^)]*\)/g, blank)
    .replace(/[^。！？\n]+/g, s => reports.test(s) ? blank(s) : s);
}
