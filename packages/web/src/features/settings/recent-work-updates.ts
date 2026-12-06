import type { ProjectView, TicketCardView, TopicSummary } from "@kulo/protocol";

export interface RecentWorkSource {
  tickets: readonly TicketCardView[]; topics: readonly TopicSummary[]; projects: readonly Pick<ProjectView, "id">[];
}
const WAIT = new Set(["waiting", "blocked", "pausing"]);
const DONE = new Set(["ready", "failed", "stopped"]);
const byId = ([a]: readonly [string, ...unknown[]], [b]: readonly [string, ...unknown[]]) => a.localeCompare(b);

export function recentWorkUpdateKey({ tickets, topics, projects }: RecentWorkSource, topicId = "root"): string {
  const tids = new Set([topicId]);
  const pids = new Set<string>();
  const ts = tickets.filter((x) => x.status !== "closed").map((x) => {
    if (x.originTopicId) tids.add(x.originTopicId);
    if (x.projectId) pids.add(x.projectId);
    const r = x.latestReport;
    const w = WAIT.has(x.status) ? x.waiting?.detail ?? r?.question ?? (r?.state === "blocked" ? r.summary : undefined) : undefined;
    const d = DONE.has(x.status);
    return [
      x.id, x.title, x.status, x.projectId, x.originTopicId, x.createdAt, w, d ? r?.summary : undefined,
      d ? r?.at ?? x.completedAt ?? x.createdAt : undefined, x.status === "stopped" ? x.stoppedReason : undefined,
    ] as const;
  }).sort(byId);
  const tps = topics.filter((x) => tids.has(x.id)).map((x) => {
    if (x.projectId) pids.add(x.projectId);
    return [x.id, x.projectId, Boolean(x.archived), x.deletedAt !== undefined] as const;
  }).sort(byId);
  return JSON.stringify([ts, tps, projects.filter((p) => pids.has(p.id)).map((p) => p.id).sort()]);
}
