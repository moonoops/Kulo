import type { ChatDisplayItem, ProposalLink, TopicSummary } from "@kulo/protocol";

export type Selection =
  | { kind: "share"; item: ChatDisplayItem; selection?: string }
  | { kind: "return"; item: ChatDisplayItem; selection?: string; links: ProposalLink[] }
  | { kind: "link"; link: ProposalLink };

export function pairTopic(topic: TopicSummary) {
  const c = topic.collaboration;
  return c?.kind === "topic" && c.members.length === 2 && c.members.includes("kulo") && c.members.includes("evolver")
    && !topic.master && !topic.draft && !topic.deletedAt && !topic.archived && !topic.archivedFromRoot && c.enabled !== false;
}

export function discussionSelection(direct: boolean, links: ProposalLink[], item: ChatDisplayItem): Selection | undefined {
  if (item.id <= 0 || item.delivery || !item.text.trim()) return;
  if (direct) return item.role === "assistant" ? { kind: "share", item } : undefined;
  if (item.role === "user") {
    const link = links.find(row => row.messageId === item.id);
    return link && { kind: "link", link };
  }
  if (item.role !== "assistant") return;
  const choices = links.filter(row => row.sourceTopicId && row.sourceMessageId && row.messageId < item.id
    && (row.status === "active" || row.status === "superseded")
    && (item.workspaceSourceMessageId === undefined || item.workspaceSourceMessageId >= row.messageId));
  return choices.length ? { kind: "return", item, links: choices } : undefined;
}
