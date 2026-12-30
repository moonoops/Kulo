import { workspaceMentionSource, type ClientToHubMessage, type TopicSummary, type WorkspaceAgent, type WorkspaceMention } from "@kulo/protocol";
import { disabledDirect } from "../collaboration/workspace-agents";
import { translate as t } from "../../kulo-i18n";

type Chat = Extract<ClientToHubMessage, { type: "chat.send" }>;
export type WorkspaceDraft = Pick<Chat, "workspaceMentions" | "expectedWorkspaceRevision">;
type Person = Pick<WorkspaceAgent, "id" | "name" | "enabled">;
export const normalizeMention = (s: string) => s.normalize("NFKC").toLowerCase();
export type DraftMention = WorkspaceMention & { revision?: number };
export type DraftChange = (text: string, mentions?: DraftMention[]) => void;

// Locate a picker query only. A match here never creates a recipient.
export function mentionPositions(text: string): number[] {
  if (!/[@＠]/u.test(text)) return [];
  // An unfinished quote or markup in a draft also suppresses suggestions
  // inside it, while earlier addressees retain their menu and identity.
  const source = workspaceMentionSource(text)
    .replace(/`[^`\n]*|“[^”]*|「[^」]*|『[^』]*|"[^"\n]*|(?<![\p{L}\p{N}])'[^'\n]*|<(?:code|pre|blockquote)\b[^]*|(?:转发|引用|原文|示例)\s+[^\n]*/giu, s => " ".repeat(s.length));
  return [...source.matchAll(/(?<![\w.+/%@＠-])[@＠]/gu)].map(m => m.index);
}

// Only the member picker creates a new identity. Edits move unaffected ranges
// and turn an edited name into ordinary text, even when pasted over itself.
export function editMentions(
  mentions: readonly DraftMention[] | undefined, start: number, end: number, delta: number,
): DraftMention[] {
  return mentions?.flatMap(m => {
    if (m.end <= start) return [m];
    if (m.start < end) return [];
    return [{ ...m, start: m.start + delta, end: m.end + delta }];
  }) ?? [];
}

// restoreComposerDraft prepends the failed message to any existing draft.
// Both halves can contain independently picked instances of the same name.
export function restoreMentions(
  failed: string, envelope: WorkspaceDraft, current: string, picks?: DraftMention[],
) {
  const prefix = failed + "\n";
  const combined = prefix + current;
  const trim = current ? combined.length - combined.trimStart().length : 0;
  const restored = (envelope.workspaceMentions ?? []).map(m =>
    ({ ...m, start: m.start - trim, end: m.end - trim, revision: envelope.expectedWorkspaceRevision }));
  return [...restored, ...editMentions(picks, 0, 0, prefix.length - trim)];
}

const changed = () => new Error(t("成员已变更，请核对草稿后重新点名。", "Membership changed. Review the draft and mention the member again."));

// Keep the exact occurrence selected by the user, including when the same
// string appears elsewhere. JS string offsets match the protocol's UTF-16.
export function workspaceDraft(raw: string, topic?: TopicSummary, picks?: readonly DraftMention[]): WorkspaceDraft {
  const group = topic?.collaboration;
  if (!group || group.kind === "direct" || topic.id === "root") return {};
  const out: WorkspaceDraft = { expectedWorkspaceRevision: group.revision };
  if (!picks?.length) return out;
  if (picks.length > 64) throw new Error(t("一条消息最多可点名 64 次。", "Limit mentions to 64 per message."));
  const left = raw.length - raw.trimStart().length;
  let previous = left;
  out.workspaceMentions = picks.map(({ id, name, start, end, revision }) => {
    if ((revision !== undefined && revision !== group.revision) || !group.members.includes(id) ||
      start < previous || end <= start + 1 || end > raw.length ||
      normalizeMention(raw.slice(start, end)) !== "@" + normalizeMention(name)) throw changed();
    previous = end;
    return { id, name, start: start - left, end: end - left };
  });
  return out;
}

export function verifyDraftTargets(draft: WorkspaceDraft, topic?: TopicSummary, agents?: readonly Person[]) {
  if (disabledDirect(topic, agents) || draft.workspaceMentions?.some(ref => agents?.some(a => a.id === ref.id && a.enabled === false))) {
    throw new Error(t("Agent 已关闭，无法发送。", "The Agent is disabled. Unable to send."));
  }
  if ((draft.expectedWorkspaceRevision !== undefined && topic?.collaboration?.revision !== draft.expectedWorkspaceRevision)
    || (agents?.length && draft.workspaceMentions?.some(ref => !agents.some(a => a.id === ref.id && normalizeMention(a.name) === normalizeMention(ref.name))))) {
    throw changed();
  }
  return draft;
}
