import type { ClientToHubMessage, TopicSummary, WorkspaceAgent } from "@kulo/protocol";
import { disabledDirect } from "../collaboration/workspace-agents";
import { translate as t } from "../../kulo-i18n";

type Chat = Extract<ClientToHubMessage, { type: "chat.send" }>;
export type WorkspaceDraft = Pick<Chat, "workspaceMentions" | "expectedWorkspaceRevision">;
type Person = Pick<WorkspaceAgent, "id" | "name" | "enabled">;
type Mention = NonNullable<Chat["workspaceMentions"]>[number];
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
const all = new Set(["all", "全员", "所有人", "全体成员"]);

// Hand-typed mentions remain plain text. Pin only unambiguous names. The Hub
// verifies the range and handles quotes, code, unknown names and @all itself.
export function workspaceDraft(
  raw: string, topic?: TopicSummary, agents: readonly Person[] = [], prior?: WorkspaceDraft,
): WorkspaceDraft {
  const text = raw.trim(), group = topic?.collaboration?.kind !== "direct" ? topic?.collaboration : undefined;
  const out: WorkspaceDraft = group ? { expectedWorkspaceRevision: group.revision } : {};
  if (!text || !/[@＠]/u.test(text)) return out;
  const old = prior?.workspaceMentions ?? [];
  const names = [...old, ...agents.filter(a => !group || group.members.includes(a.id))]
    .filter(a => !!a.name && !all.has(normalize(a.name))).sort((a, b) => b.name.length - a.name.length);
  const refs: Mention[] = [];
  if (!/[`“”「」『』"<>]|~~~|转发|引用|原文|示例|(?:他说|她说|别人说)|\[[^\]]*\]\(/u.test(text)) {
    for (const match of text.matchAll(/(?<![\w.+/-])[@＠]/gu)) {
      const start = match.index;
      const person = names.find(m => normalize(text.slice(start + 1, start + 1 + m.name.length)) === normalize(m.name)
        && !/^[\w./-]/u.test(text.slice(start + 1 + m.name.length)));
      if (person) refs.push({ id: person.id, name: person.name, start, end: start + 1 + person.name.length });
    }
  }
  if (refs.length) out.workspaceMentions = refs;
  if (prior?.expectedWorkspaceRevision !== undefined && (!old.length || old.some(m => refs.some(r => r.id === m.id)))) {
    out.expectedWorkspaceRevision = prior.expectedWorkspaceRevision;
  }
  return out;
}

export function verifyDraftTargets(draft: WorkspaceDraft, topic?: TopicSummary, agents?: readonly Person[]) {
  if (disabledDirect(topic, agents) || draft.workspaceMentions?.some(ref => agents?.some(a => a.id === ref.id && a.enabled === false))) {
    throw new Error(t("Agent 已关闭，无法发送。", "The Agent is disabled. Unable to send."));
  }
  if ((draft.expectedWorkspaceRevision !== undefined && topic?.collaboration?.revision !== draft.expectedWorkspaceRevision)
    || (agents?.length && draft.workspaceMentions?.some(ref => !agents.some(a => a.id === ref.id && normalize(a.name) === normalize(ref.name))))) {
    throw new Error(t("成员已变更，请核对草稿后重新点名。", "Membership changed. Review the draft and mention the member again."));
  }
  return draft;
}
