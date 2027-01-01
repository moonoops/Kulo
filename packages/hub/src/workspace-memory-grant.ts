import { createHash } from "node:crypto";
import type { ExecutionContextGrant as Grant } from "@kulo/protocol";
import type { KuloDurableState } from "./state.js";
import { historySearchEnabled, type BuiltinMemoryDocState } from "./summary-source-doc.js";
import { applicableWorkspaceEntries, readableWorkspaceEntry, sharedWorkspacePreferences } from "./workspace-memory-projection.js";
import type { WorkspaceMemoryEntry } from "./workspace-memory-state.js";

type State = Readonly<KuloDurableState>;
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
  if (!Array.isArray(grant.records) || !Array.isArray(grant.shared) ||
      !(grant.records.length || grant.shared.length || grant.history?.length)) return false;
  if (grant.history !== undefined) {
    if (!Array.isArray(grant.history) || !grant.history.length || !historySearchEnabled(memory) || memory.pendingRevokeAll) return false;
    for (const h of grant.history) {
      if (!h || !Number.isSafeInteger(h.cid) || h.cid <= 0 || !Number.isSafeInteger(h.entryId) || h.entryId <= 0 ||
          !h.policy || h.revision !== memory.historyConsent?.revision || memory.preferences?.revokedSources?.[h.cid + ":" + h.entryId]) return false;
      const access = memory.historyConsent.grants[h.cid];
      const floor = Math.max(memory.historyFloors?.[h.cid] ?? 0, access?.floor ?? 0,
        access && (!access.selected || access.scope !== h.scope) ? access.through : 0);
      if (h.entryId <= floor || access?.gaps?.some(([from, through]) => h.entryId > from && h.entryId <= through)) return false;
    }
  }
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
