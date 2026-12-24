import type { KuloDurableState as State } from "./state.js";
import type { WorkspaceAgent, WorkspacePreferences } from "@kulo/protocol";

export const EVERY_MEMBER = "*";

export interface WorkspaceMemorySource {
  cid: number;
  submissionId: number;
  at: number;
  authorId: string;
  speaker: "user";
  version: number;
}

export interface WorkspaceMemoryEntry {
  id: string;
  owner: string;
  kind: "work" | "private";
  subject: string;
  text: string;
  source: WorkspaceMemorySource;
  previous: WorkspaceMemorySource[];
}

interface WorkspaceMemoryReceipt {
  submissionId: number;
  authorId: string;
  owner: string;
  changes: { id: string; kind: WorkspaceMemoryEntry["kind"]; action: "saved" | "updated" | "forgotten" | "unchanged" }[];
}

export interface WorkspaceMemoryState {
  entries: WorkspaceMemoryEntry[];
  sharedNeedsReview?: true;
  recipients?: number[];
  replayRevision?: Record<string, number>;
  receipts: Record<string, WorkspaceMemoryReceipt>;
}

export function workspaceMemoryReceipt(st: Readonly<State> | undefined, cid: number) {
  const receipt = st?.workspaceMemory?.receipts[String(cid)];
  if (!receipt) return;
  const reply = st?.workspaceReplies?.[String(cid)];
  if (reply && (reply.sourceSubmissionId !== receipt.submissionId || reply.author.id !== receipt.authorId)) return;
  return receipt;
}

export function touchWorkspaceOwner(st: State, owner: string) {
  if (owner === EVERY_MEMBER) {
    st.workspacePreferences ??= { revision: 0, text: "" };
    st.workspacePreferences.revision++;
  } else if (st.workspaceAgents?.[owner]) st.workspaceAgents[owner]!.revision++;
  // A receipt acknowledges exactly one version. A later correction, deletion,
  // or editor save also invalidates acknowledgments waiting in other chats.
  const receipts = st.workspaceMemory?.receipts;
  if (receipts) for (const [cid, r] of Object.entries(receipts)) if (r.owner === owner) delete receipts[cid];
}

export function purgeWorkspaceMemory(st: State, remove: (e: WorkspaceMemoryEntry) => boolean) {
  const mem = st.workspaceMemory;
  if (!mem) return;
  const owners = new Set<string>();
  mem.entries = mem.entries.filter(e => {
    if (!remove(e)) return true;
    owners.add(e.owner);
    return false;
  });
  for (const owner of owners) touchWorkspaceOwner(st, owner);
}

export function revokeWorkspaceSources(st: State, cids: readonly number[]) {
  const mem = st.workspaceMemory;
  if (!mem || !cids.length) return;
  const removed = new Set(cids);
  purgeWorkspaceMemory(st, e => removed.has(e.source.cid));
  for (const e of mem.entries) {
    if (e.previous.some(s => removed.has(s.cid))) e.previous = e.previous.filter(s => !removed.has(s.cid));
  }
  for (const cid of cids) delete mem.receipts[String(cid)];
  if (mem.recipients) mem.recipients = mem.recipients.filter(cid => !removed.has(cid));
}

// The settings editor can review and remove a learned line. Keep the original
// private text separate in storage, including for legacy clients and old notes.
const editorLine = (e: WorkspaceMemoryEntry) => (e.kind === "work" ? "工作习惯：" : "私聊笔记：") + e.text;

export function workspaceEditorText(entries: WorkspaceMemoryEntry[] | undefined, owner: string, manual: string) {
  const lines = entries?.filter(e => e.owner === owner).map(editorLine) ?? [];
  return lines.length ? [manual, ...lines].filter(Boolean).join("\n") : manual;
}

export function workspaceAgentView(st: Readonly<State>, a: WorkspaceAgent): WorkspaceAgent {
  return { ...a, memory: workspaceEditorText(st.workspaceMemory?.entries, a.id, a.memory) };
}

export function workspacePreferencesView(st: Readonly<State> | undefined): WorkspacePreferences {
  const prefs = st?.workspacePreferences ?? { revision: 0, text: "" };
  return { revision: prefs.revision, text: workspaceEditorText(st?.workspaceMemory?.entries, EVERY_MEMBER, prefs.text) };
}

/** An edited member line becomes manual/private. User text, including a
 * matching heading, never creates authority to reuse an old private note. */
export function reconcileWorkspaceEditor(st: State, owner: string, value: string, manual: string) {
  const items = st.workspaceMemory?.entries.filter(e => e.owner === owner);
  if (!items?.length) return value;
  if (value === workspaceEditorText(items, owner, manual)) return manual;
  const lines = value.split("\n");
  const removed = new Set<string>();
  for (const e of items) {
    const index = lines.lastIndexOf(editorLine(e));
    if (index < 0) removed.add(e.id);
    else lines.splice(index, 1);
  }
  if (removed.size) purgeWorkspaceMemory(st, e => removed.has(e.id));
  return lines.join("\n");
}
