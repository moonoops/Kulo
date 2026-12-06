import type { TopicSummary } from "@kulo/protocol";

export type TopicDraftCreateOptions = { projectId?: string; title?: string; draft?: boolean };
export type TopicDraftSnapshot = { topics: readonly TopicSummary[]; selected?: TopicSummary };
export type TopicDraftStoreOptions = { create: (options: TopicDraftCreateOptions) => Promise<TopicSummary>; onSaved: (localId: string, topic: TopicSummary, wasSelected: boolean) => void };
type TopicDraft = { topic: TopicSummary; flight?: Promise<TopicSummary> };

const EMPTY_TOPICS: readonly TopicSummary[] = [];

export function deriveDraftTopicTitle(rawText: string, attachmentNames: readonly string[] = []): string | undefined {
  const line = rawText.replace(/^@ticket:[A-Za-z0-9_-]+\s*/i, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  const candidate = line || attachmentNames.find((name) => name.trim().length > 0)?.trim();
  if (!candidate) return undefined;
  const chars = Array.from(candidate);
  return chars.length > 18 ? `${chars.slice(0, 18).join("")}…` : candidate;
}

export const conversationViewKey = (topicId: string, baseKey: string, conversationId?: number) =>
  topicId === "root" ? `${baseKey}:${conversationId ?? ""}` : baseKey;

export class TopicDraftStore {
  private readonly drafts = new Map<string, TopicDraft>();
  private readonly slots = new Map<string, string>();
  private readonly saved = new Map<string, TopicSummary>();
  private readonly aliases = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private selectedId?: string;
  private snapshot: TopicDraftSnapshot = { topics: EMPTY_TOPICS };

  constructor(private readonly options: TopicDraftStoreOptions) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.snapshot;
  isLocal = (id: string) => this.drafts.has(id);
  draftTopicId = (realOrLocalId: string) => this.aliases.get(realOrLocalId) ?? realOrLocalId;

  start(projectId?: string, title = "新对话"): TopicSummary {
    const scope = projectId ?? "";
    const existing = this.slots.has(scope) ? this.drafts.get(this.slots.get(scope)!) : undefined;
    if (existing && !existing.flight) {
      const changed = this.selectedId !== existing.topic.id || existing.topic.title !== title;
      if (existing.topic.title !== title) existing.topic = { ...existing.topic, title };
      this.selectedId = existing.topic.id;
      if (changed) this.publish();
      return existing.topic;
    }
    const now = Date.now();
    const topic: TopicSummary = { id: `local-topic:${crypto.randomUUID()}`, conversationId: 0, title, createdAt: now, updatedAt: now, ...(projectId ? { projectId } : {}) };
    this.drafts.set(topic.id, { topic });
    this.slots.set(scope, topic.id);
    this.selectedId = topic.id;
    this.publish();
    return topic;
  }

  select(localId: string): boolean {
    if (!this.drafts.has(localId)) return false;
    if (this.selectedId !== localId) {
      this.selectedId = localId;
      this.publish();
    }
    return true;
  }

  leave() {
    if (!this.selectedId) return;
    this.selectedId = undefined;
    this.publish();
  }

  discard(localId: string) {
    const draft = this.drafts.get(localId);
    if (!draft) return;
    if (draft.flight) throw new Error("Topic creation is still in progress");
    this.removeDraft(localId, draft.topic.projectId ?? "");
    this.publish();
  }

  pruneMissingProjects(validProjectIds: ReadonlySet<string>): boolean {
    let deselected = false;
    let changed = false;
    for (const [localId, draft] of this.drafts) {
      const pid = draft.topic.projectId;
      if (!pid || validProjectIds.has(pid) || draft.flight) continue;
      if (this.removeDraft(localId, pid)) deselected = true;
      changed = true;
    }
    if (changed) this.publish();
    return deselected;
  }

  ensure(id: string, opts?: { title?: string; draft?: boolean }): Promise<TopicSummary> {
    const localId = this.draftTopicId(id);
    const saved = this.saved.get(localId);
    if (saved) return Promise.resolve(saved);
    const draft = this.drafts.get(localId);
    if (!draft) return Promise.reject(new Error("Topic draft is no longer available"));
    if (draft.flight) return draft.flight;
    const scope = draft.topic.projectId ?? "";
    const flight = Promise.resolve()
      .then(() => this.options.create({
        ...(draft.topic.projectId ? { projectId: draft.topic.projectId } : {}),
        ...(opts?.title ? { title: opts.title } : {}),
        ...(opts?.draft !== undefined ? { draft: opts.draft } : {}),
      }))
      .then((topic) => {
        const wasSelected = this.removeDraft(localId, scope);
        this.saved.set(localId, topic);
        this.aliases.set(topic.id, localId);
        try { this.options.onSaved(localId, topic, wasSelected); } finally { this.publish(); }
        return topic;
      }, (error: unknown) => {
        draft.flight = undefined;
        throw error;
      });
    draft.flight = flight;
    return flight;
  }

  private removeDraft(localId: string, scope: string): boolean {
    const wasSelected = this.selectedId === localId;
    this.drafts.delete(localId);
    if (this.slots.get(scope) === localId) this.slots.delete(scope);
    if (wasSelected) this.selectedId = undefined;
    return wasSelected;
  }

  private publish() {
    const selected = this.selectedId ? this.drafts.get(this.selectedId)?.topic : undefined;
    if (this.snapshot.selected === selected && this.snapshot.topics === EMPTY_TOPICS) return;
    this.snapshot = selected ? { topics: EMPTY_TOPICS, selected } : { topics: EMPTY_TOPICS };
    for (const listener of this.listeners) listener();
  }
}
