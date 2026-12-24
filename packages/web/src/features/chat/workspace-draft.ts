import { workspaceMentionSource, type ClientToHubMessage, type TopicSummary, type WorkspaceAgent } from "@kulo/protocol";
import { disabledDirect } from "../collaboration/workspace-agents";
import { translate as t } from "../../kulo-i18n";

type Chat = Extract<ClientToHubMessage, { type: "chat.send" }>;
export type WorkspaceDraft = Pick<Chat, "workspaceMentions" | "expectedWorkspaceRevision">;
type Person = Pick<WorkspaceAgent, "id" | "name" | "enabled">;
type Mention = NonNullable<Chat["workspaceMentions"]>[number];
export const normalizeMention = (s: string) => s.normalize("NFKC").toLowerCase();
const all = new Set(["all", "全员", "所有人", "全体成员"]);

// Scan the original UTF-16 string, so editor positions also work before the
// submission path trims the draft. Leave reported speech and examples to Hub.
export function mentionPositions(text: string): number[] {
  if (!/[@＠]/u.test(text)) return [];
  // An unfinished quote or markup in a draft also suppresses suggestions
  // inside it, while earlier addressees retain their menu and identity.
  const source = workspaceMentionSource(text)
    .replace(/`[^`\n]*|“[^”]*|「[^」]*|『[^』]*|"[^"\n]*|(?<![\p{L}\p{N}])'[^'\n]*|<(?:code|pre|blockquote)\b[^]*|(?:转发|引用|原文|示例)\s+[^\n]*/giu, s => " ".repeat(s.length));
  return [...source.matchAll(/(?<![\w.+/%@＠-])[@＠]/gu)].map(m => m.index);
}

export function mentionRanges(text: string, members: readonly Pick<Person, "id" | "name">[]): Mention[] {
  const refs: Mention[] = [];
  const positions = mentionPositions(text);
  if (!positions.length) return refs;
  const names = members.map(person => ({ person, key: normalizeMention(person.name) }))
    .filter(m => !!m.key && !all.has(m.key)).sort((a, b) => b.key.length - a.key.length);
  for (const start of positions) {
    if (start < (refs.at(-1)?.end ?? 0)) continue;
    for (const { person, key } of names) {
      // A pasted name may contain multiple code points for an accented letter
      // or one compatibility character for several letters. Count raw offsets.
      let end = start + 1;
      const length = key.normalize("NFD").length;
      let count = 0;
      for (const c of text.slice(end)) {
        count += normalizeMention(c).normalize("NFD").length;
        end += c.length;
        if (count >= length) break;
      }
      if (normalizeMention(text.slice(start + 1, end)) !== key || /^[\w./\p{M}-]/u.test(text.slice(end))) continue;
      refs.push({ id: person.id, name: person.name, start, end });
      break;
    }
  }
  return refs;
}

// Hand-typed mentions remain plain text. Pin only unambiguous names. The Hub
// verifies the range and handles quotes, code, unknown names and @all itself.
export function workspaceDraft(
  raw: string, topic?: TopicSummary, agents: readonly Person[] = [], prior?: WorkspaceDraft,
): WorkspaceDraft {
  const text = raw.trim(), group = topic?.collaboration?.kind !== "direct" ? topic?.collaboration : undefined;
  const out: WorkspaceDraft = group ? { expectedWorkspaceRevision: group.revision } : {};
  if (!text || !/[@＠]/u.test(text)) return out;
  const old = prior?.workspaceMentions ?? [];
  const refs = mentionRanges(text, [...old, ...agents.filter(a => !group || group.members.includes(a.id))]);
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
    || (agents?.length && draft.workspaceMentions?.some(ref => !agents.some(a => a.id === ref.id && normalizeMention(a.name) === normalizeMention(ref.name))))) {
    throw new Error(t("成员已变更，请核对草稿后重新点名。", "Membership changed. Review the draft and mention the member again."));
  }
  return draft;
}
