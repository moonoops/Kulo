import { randomUUID } from "node:crypto";
import type { SubmissionId, Tx } from "@earendil-works/pi-durable";
import { KuloUserEntry } from "./chat-submissions.js";
import { applicableWorkspaceEntries } from "./workspace-memory-projection.js";
import { safePreference, sensitivePreference } from "./memory-preferences-safety.js";
import { findMatchingForgottenTerm } from "./personality.js";
import { forgottenForScope, PersonalityDoc } from "./personality-doc.js";
import type { KuloDurableState as State } from "./state.js";
import { BuiltinMemoryDoc, markSourceRevoked } from "./summary-source-doc.js";
import { forgetNeedle, memberMemoryItems, memberMemoryTarget, workArea, workSubject } from "./workspace-memory-language.js";
import { EVERY_MEMBER, touchWorkspaceOwner, workspaceEditorText, type WorkspaceMemoryEntry, type WorkspaceMemoryState } from "./workspace-memory-state.js";
import { assertWorkspaceAgentEnabled } from "./workspace-system-agents.js";
export type { WorkspaceMemoryState } from "./workspace-memory-state.js";
export { workspaceWorkingMemory } from "./workspace-memory-projection.js";

interface Admission {
  cid: number;
  text: string;
  authorId?: string;
  selection?: import("@kulo/protocol").WorkspaceMention;
  excluded: boolean;
  redact: (s: string) => string;
}

function selectRemoval(entries: WorkspaceMemoryEntry[], needle: string) {
  if (!needle) return;
  const matches = entries.filter(e => e.text.toLowerCase().includes(needle.toLowerCase()));
  if (matches.length) return matches.length === 1 ? matches[0] : undefined;
  const area = workArea(needle);
  const candidates = area ? entries.filter(e => e.subject === workSubject(needle, area)) : [];
  return candidates.length === 1 ? candidates[0] : undefined;
}

async function changeForAdmission(tx: Tx, st: State, input: Admission) {
  const { cid, text, excluded, redact } = input;
  if (excluded || !text || text.length > 500) return;
  const key = String(cid);
  const t = st.topics?.[st.conversationToTopic?.[key] ?? ""];
  if (!t || t.conversationId !== cid || t.deletedAt != null || t.archived || t.draft || t.origin === "proactive") return;
  const root = t.id === "root";
  const group = !root && t.collaboration?.kind !== "direct";
  const author = input.authorId ?? (root ? "kulo" : undefined);
  if (!author || (root ? author !== "kulo" : !t.collaboration?.members.includes(author))) return;
  const agent = st.workspaceAgents?.[author];
  if (!root && (!agent || agent.id !== author || (!group && t.id !== agent.topicId))) return;
  const target = memberMemoryTarget(text, author, Object.values(st.workspaceAgents ?? {}), root, group, input.selection);
  if (!target || (!root && target.owner !== author) || !safePreference(text, redact) || sensitivePreference.test(text)) return;
  const needle = forgetNeedle(target.body);
  const proposals = needle !== undefined ? [] : memberMemoryItems(target.body);
  if (!proposals.length && !needle) return;
  const { owner } = target;
  const shared = owner === EVERY_MEMBER;
  if (shared && !root) return;
  if (!shared) {
    // Kulo can relay habits to another member. Disabling it blocks new
    // instructions without taking away the owner's ability to forget a note.
    if (needle === undefined) assertWorkspaceAgentEnabled(st, owner);
    const member = st.workspaceAgents?.[owner];
    const direct = member && st.topics?.[member.topicId];
    if (!member || member.id !== owner || !direct || direct.deletedAt != null || direct.archived
      || direct.collaboration?.kind !== "direct" || direct.collaboration.members[0] !== owner) return;
  }
  // No private details may be copied to another member or inferred in a group.
  if ((root || group) && proposals.some(item => item.kind !== "work")) return;
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (!memory.enabled || memory.unverifiedReplica || memory.pendingRevokeAll) return;
  const forgotten = forgottenForScope(await tx.doc(PersonalityDoc), t.projectId);
  if (proposals.some(({ text }) => !safePreference(text, redact) || findMatchingForgottenTerm(text, forgotten))) return;

  const items = st.workspaceMemory?.entries.filter(e => e.owner === owner) ?? [];
  const removed = needle ? selectRemoval(items.filter(e => !group || e.kind === "work"), needle) : undefined;
  // Resolve old submissions before admission. Pi only permits table reads
  // before the first table write. A source mask never deletes the transcript.
  const revoked: { key: string; cid: string; at: number }[] = [];
  if (removed) for (const source of [removed.source, ...removed.previous]) {
    const sub = await tx.submission(source.submissionId as SubmissionId);
    if (!sub || sub.status !== "done" || !sub.entry || +sub.conversationId !== source.cid) continue;
    const entry = await tx.entry(sub.entry);
    if (entry && +entry.conversationId === source.cid && KuloUserEntry.is(entry)) {
      const at = entry.model?.find(m => m.role === "user")?.timestamp ?? source.at;
      revoked.push({ key: source.cid + ":" + entry.id, cid: String(source.cid), at });
    }
  }
  return { author, owner, shared, items, removed, proposals, memory, revoked };
}

/** Only the user-send transaction calls this function. Its submission id points
 * to the original entry after admission, for both native and API conversations.
 * No tool, delayed summary, model reply or prompt text can supply this input. */
export async function prepareWorkspaceMemoryInTx(tx: Tx, st: State, input: Admission) {
  const prepared = await changeForAdmission(tx, st, input);
  return (submissionId: number) => {
    if (!Number.isSafeInteger(submissionId)) return;
    const key = String(input.cid);
    const latest = st.workspaceMemory?.receipts[key];
    if (latest?.submissionId === submissionId) return;
    if (latest) delete st.workspaceMemory!.receipts[key];
    if (prepared) recordWorkspaceChange(st, input.cid, submissionId, prepared);
    // Track recipient conversations, never text or query terms. Turning off
    // memory must invalidate earlier prompts even in another chat.
    const state = st.workspaceMemory;
    if (!state?.entries.length || state.recipients?.includes(input.cid)) return;
    const reader = input.authorId ?? "kulo";
    if (prepared || applicableWorkspaceEntries(st, reader, input.text, "work").length ||
      applicableWorkspaceEntries(st, reader, input.text, "private").length) {
      state.recipients ??= [];
      state.recipients.push(input.cid);
    }
  };
}

function recordWorkspaceChange(st: State, cid: number, submissionId: number,
  prepared: NonNullable<Awaited<ReturnType<typeof changeForAdmission>>>) {
  const { author, owner, shared, items, removed, proposals, memory, revoked } = prepared;
  const current = st.workspaceMemory;
  const changes: WorkspaceMemoryState["receipts"][string]["changes"] = [];
  const updates = new Map<string, WorkspaceMemoryEntry>();
  if (removed) changes.push({ id: removed.id, kind: removed.kind, action: "forgotten" });
  const at = Date.now();
  for (const proposal of proposals) {
    const { kind, subject } = proposal;
    const old = items.find(e => e.kind === kind && e.subject === subject);
    if (changes.some(c => c.id === old?.id) || [...updates.values()].some(e => e.kind === kind && e.subject === subject)) continue;
    if (old?.text === proposal.text) {
      // A repeated instruction is still a second source to mask on forget.
      // Its value and active version are unchanged, including for live tasks.
      if (old.source.submissionId !== submissionId && !old.previous.some(s => s.submissionId === submissionId)) {
        old.previous.push({ cid, submissionId, at, authorId: author, speaker: "user", version: old.source.version });
      }
      changes.push({ id: old.id, kind, action: "unchanged" });
      continue;
    }
    const id = old?.id ?? randomUUID();
    const source = { cid, submissionId, at, authorId: author, speaker: "user" as const, version: (old?.source.version ?? 0) + 1 };
    updates.set(id, { ...proposal, id, owner, source, previous: old ? [...old.previous, old.source] : [] });
    changes.push({ id, kind, action: old ? "updated" : "saved" });
  }
  if (!changes.length) return;
  if (removed || updates.size) {
    const entries = [...(current?.entries ?? []).filter(e => !updates.has(e.id) && e.id !== removed?.id), ...updates.values()];
    const manual = (shared ? st.workspacePreferences?.text : st.workspaceAgents?.[owner]?.memory) ?? "";
    // An automatic change may never make the owner unable to save the editor.
    if (workspaceEditorText(entries, owner, manual).length > (shared ? 16000 : 32000)) return;
    st.workspaceMemory ??= { entries: [], receipts: {} };
    st.workspaceMemory.entries = entries;
    // Recipients may have seen this even if the original submission never completed.
    if (removed) markSourceRevoked(memory);
    touchWorkspaceOwner(st, owner);
  }
  if (revoked.length) {
    memory.preferences ??= { revision: 0, entries: [], proposals: [], dismissed: {} };
    const prefs = memory.preferences;
    prefs.revokedSources ??= {};
    prefs.revokedSourceTimes ??= {};
    const mem = st.workspaceMemory!;
    mem.replayRevision ??= {};
    for (const r of revoked) {
      prefs.revokedSources[r.key] = "scoped";
      prefs.revokedSourceTimes[r.key] = r.at;
      mem.replayRevision[r.cid] = (mem.replayRevision[r.cid] ?? 0) + 1;
    }
    prefs.revision++;
  }
  st.workspaceMemory!.receipts[String(cid)] = { submissionId, owner, authorId: author, changes };
}
