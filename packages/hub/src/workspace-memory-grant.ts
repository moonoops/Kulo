import { createHash } from "node:crypto";
import type { KuloDurableState } from "./state.js";
import type { BuiltinMemoryDocState } from "./summary-source-doc.js";
import { applicableWorkspaceEntries, readableWorkspaceEntry, sharedWorkspacePreferences } from "./workspace-memory-projection.js";
import type { WorkspaceMemoryEntry } from "./workspace-memory-state.js";

type State = Readonly<KuloDurableState>;
type Grant = { records: string[]; shared: string[] };
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const fingerprint = (e: WorkspaceMemoryEntry) => digest([e.id, e.owner, e.source, e.text]);

/** Bind only what was actually put into this task. The query, private notes,
 * and unrelated preferences must not appear in the receipt or affect a retry. */
export function workspaceMemoryForExecution(st: State, memberId: string, query: string, enabled: boolean) {
  const items = enabled ? applicableWorkspaceEntries(st, memberId, query, "work") : [];
  const lines = sharedWorkspacePreferences(st, query, false)?.split("\n").filter(Boolean) ?? [];
  const text = [...lines, ...items.map(e => "- " + e.text)].join("\n");
  const grant: Grant | undefined = !text ? undefined : { records: items.map(fingerprint), shared: lines.map(digest) };
  return { text, grant };
}

/** Revalidate before execution, native resume, tool access and delivery.
 * A stale ticket remains inspectable; its old prompt may no longer be sent. */
export function workspaceMemoryGrantCurrent(
  st: State, member: { memberId: string; memoryGrant?: Grant }, memory: Readonly<BuiltinMemoryDocState>,
) {
  const grant = member.memoryGrant;
  if (!grant) return true;
  if (!Array.isArray(grant.records) || !Array.isArray(grant.shared) || !(grant.records.length || grant.shared.length)) return false;
  if (grant.records.length) {
    if (!memory.enabled || memory.unverifiedReplica || memory.pendingRevokeAll) return false;
    const live = new Set((st.workspaceMemory?.entries ?? [])
      .filter(e => e.kind === "work" && readableWorkspaceEntry(st, member.memberId, e)).map(fingerprint));
    if (grant.records.some(hash => !live.has(hash))) return false;
  }
  if (grant.shared.length) {
    if (st.workspaceMemory?.sharedNeedsReview) return false;
    const shared = new Set((st.workspacePreferences?.text ?? "").split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(digest));
    if (grant.shared.some(hash => !shared.has(hash))) return false;
  }
  return true;
}
