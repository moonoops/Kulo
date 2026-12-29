import { isPlanServiceAgent, type ProjectView, type TopicSummary, type WorkspaceAgent } from "@kulo/protocol";

export type TreeEntry = { topic: TopicSummary; expandable: boolean; expanded: boolean };

export const isChatParticipant = (agent: WorkspaceAgent) => !isPlanServiceAgent(agent) && agent.enabled !== false;

// Resolve duplicate rows when a list arrives. Selection, sidebar and read cursors
// must all see the same version, even if the stale row appears last.
export function uniqueTopicSummaries(topics: TopicSummary[]): TopicSummary[] {
  const byId = new Map<string, TopicSummary>();
  for (const topic of topics) {
    const prior = byId.get(topic.id);
    if (prior) {
      if (topic.id === "root" && prior.conversationId !== topic.conversationId) {
        if (topic.conversationId > prior.conversationId) byId.set(topic.id, topic);
        continue;
      }
      if (prior.deletedAt != null) continue;
      if (topic.deletedAt == null && (prior.updatedAt > topic.updatedAt ||
        (prior.collaboration?.revision ?? 0) > (topic.collaboration?.revision ?? 0))) continue;
    }
    byId.set(topic.id, topic);
  }
  return byId.size === topics.length ? topics : [...byId.values()];
}

export function topicTree(topics: readonly TopicSummary[], collapsed: ReadonlySet<string>, projects: readonly ProjectView[]): TreeEntry[] {
  // A directory binding is not a navigation scope. Older Hubs and pending migrations
  // may still send a standalone conversation. Keep restricted records out of the tree.
  const hidden = new Set(projects.filter(p => p.deletedAt != null || p.dataPolicy !== undefined).map(p => p.id));
  const visible = topics.filter(t => !t.master && t.deletedAt == null && !t.archived && t.collaboration?.kind !== "direct"
    && !(t.projectId && hidden.has(t.projectId)))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  const groups = new Map<string, TopicSummary[]>();
  for (const topic of visible) {
    const parent = topic.collaboration?.parentId;
    if (!parent) continue;
    const siblings = groups.get(parent) ?? [];
    siblings.push(topic);
    groups.set(parent, siblings);
  }
  const rows: TreeEntry[] = [];
  for (const topic of visible) {
    if (topic.collaboration?.kind === "item") continue;
    const children = groups.get(topic.id) ?? [];
    const expanded = children.length > 0 && !collapsed.has(topic.id);
    rows.push({ topic, expandable: children.length > 0, expanded });
    if (expanded) for (const child of children) rows.push({ topic: child, expandable: false, expanded: false });
  }
  return rows;
}

// A websocket event can reach us before the HTTP response, including a newer edit.
export function mergeSavedTopic(topics: TopicSummary[], saved: TopicSummary, creating = false): TopicSummary[] {
  const current = topics.find((topic) => topic.id === saved.id);
  if (!current) return creating ? [saved, ...topics] : topics;
  if (current.deletedAt || current.updatedAt > saved.updatedAt ||
    (current.collaboration?.revision ?? 0) > (saved.collaboration?.revision ?? 0)) return topics;
  return topics.map((topic) => topic.id === saved.id ? saved : topic);
}
