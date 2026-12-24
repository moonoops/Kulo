import type { TopicSummary } from "@kulo/protocol";
import { ordinaryTopics } from "../projects/project-model";

export type TreeEntry = { topic: TopicSummary; expandable: boolean; expanded: boolean };

export function topicTree(topics: readonly TopicSummary[], query: string, collapsed: ReadonlySet<string>): TreeEntry[] {
  const visible = ordinaryTopics(topics).filter((topic) => !topic.archived && topic.collaboration?.kind !== "direct")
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
  const matches = (topic: TopicSummary) => !query || topic.title.toLowerCase().includes(query);
  for (const topic of visible) {
    if (topic.collaboration?.kind === "item") continue;
    const children = (groups.get(topic.id) ?? []).filter(matches);
    if (!matches(topic) && !children.length) continue;
    const expanded = children.length > 0 && (!!query || !collapsed.has(topic.id));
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
