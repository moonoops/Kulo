import type { TopicSummary } from "@kulo/protocol";

type TS = TopicSummary;
export type TopicDraftCreateOptions = { projectId?: string; title?: string; draft?: boolean };
export type TopicDraftSnapshot = { topics: readonly TS[]; selected?: TS };
export type TopicDraftStoreOptions = { create: (options: TopicDraftCreateOptions) => Promise<TS>; onSaved: (localId: string, topic: TS, wasSelected: boolean) => void };
const EMPTY: readonly TS[] = [];
export function deriveDraftTopicTitle(rawText: string, attachmentNames: readonly string[] = []) {
  const text = rawText.replace(/^@ticket:[A-Za-z0-9_-]+\s*/i, "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || attachmentNames.find((n) => n.trim())?.trim();
  const chars = text ? [...text] : [];
  return !chars.length ? undefined : chars.length > 18 ? `${chars.slice(0, 18).join("")}…` : text;
}
export const conversationViewKey = (topicId: string, baseKey: string, conversationId?: number) =>
  topicId === "root" ? `${baseKey}:${conversationId ?? ""}` : baseKey;
export class TopicDraftStore {
  private d = new Map<string, { topic: TS; flight?: Promise<TS> }>();
  private sv = new Map<string, TS>();
  private al = new Map<string, string>();
  private ls = new Set<() => void>();
  private sel?: string;
  private snap: TopicDraftSnapshot = { topics: EMPTY };
  constructor(private opts: TopicDraftStoreOptions) {}
  subscribe = (fn: () => void) => {
    this.ls.add(fn);
    return () => { this.ls.delete(fn); };
  };
  getSnapshot = () => this.snap;
  isLocal = (id: string) => this.d.has(id);
  draftTopicId = (id: string) => this.al.get(id) ?? id;
  savedTopicId = (id: string) => this.sv.get(id)?.id;
  leave() { this.pick(); }
  select(id: string) {
    if (!this.d.has(id)) return false;
    this.pick(id);
    return true;
  }
  start(projectId?: string, title = "新对话") {
    let cur = [...this.d.values()].findLast((x) => !x.flight && (x.topic.projectId ?? "") === (projectId ?? ""));
    if (cur) {
      if (cur.topic.title !== title) cur.topic = { ...cur.topic, title };
    } else {
      const now = Date.now();
      cur = { topic: { id: `local-topic:${crypto.randomUUID()}`, conversationId: 0, title, createdAt: now, updatedAt: now, ...(projectId ? { projectId } : {}) } };
      this.d.set(cur.topic.id, cur);
    }
    this.pick(cur.topic.id);
    return cur.topic;
  }
  discard(id: string) {
    const x = this.d.get(id);
    if (!x) return;
    if (x.flight) throw new Error("Topic creation is still in progress");
    this.drop(id);
    this.pub();
  }
  pruneMissingProjects(validIds: ReadonlySet<string>) {
    const gone = [...this.d].filter(([, x]) => x.topic.projectId && !validIds.has(x.topic.projectId) && !x.flight);
    if (!gone.length) return false;
    const desel = gone.reduce((a, [id]) => this.drop(id) || a, false);
    this.pub();
    return desel;
  }
  ensure(id: string, o?: { title?: string; draft?: boolean }) {
    const lid = this.draftTopicId(id);
    const hit = this.sv.get(lid);
    if (hit) return Promise.resolve(hit);
    const x = this.d.get(lid);
    if (!x) return Promise.reject(new Error("Topic draft is no longer available"));
    if (x.flight) return x.flight;
    const pid = x.topic.projectId;
    const req: TopicDraftCreateOptions = { ...(pid ? { projectId: pid } : {}), ...(o?.title ? { title: o.title } : {}), ...(o?.draft !== undefined ? { draft: o.draft } : {}) };
    return (x.flight = Promise.resolve().then(() => this.opts.create(req)).then((tp) => {
      const was = this.drop(lid);
      this.sv.set(lid, tp);
      this.al.set(tp.id, lid);
      try { this.opts.onSaved(lid, tp, was); } finally { this.pub(); }
      return tp;
    }, (err: unknown) => {
      x.flight = undefined;
      throw err;
    }));
  }
  private pick(id?: string) {
    this.sel = id;
    this.pub();
  }
  private drop(id: string) {
    const was = this.sel === id;
    this.d.delete(id);
    if (was) this.sel = undefined;
    return was;
  }
  private pub() {
    const selected = this.sel ? this.d.get(this.sel)?.topic : undefined;
    if (this.snap.selected === selected) return;
    this.snap = selected ? { topics: EMPTY, selected } : { topics: EMPTY };
    for (const fn of this.ls) fn();
  }
}
