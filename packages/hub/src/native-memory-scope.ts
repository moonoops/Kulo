import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type EntryRecord, type Harness, type Tx } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { MainBrainStateDoc } from "./main-brain-state.js";
import { PersonalityDoc } from "./personality-doc.js";
import { BuiltinMemoryDoc, type BuiltinMemoryDocState } from "./summary-source-doc.js";

// Scope only, never the actual terms. An idle flush or ordinary recall must not restart a session.
function version(memory: Readonly<BuiltinMemoryDocState> | undefined, terms: readonly { normalized: string; addedAt: number }[] = []) {
  const clear = memory?.clearTargetEpoch ?? 0, engine = memory?.engineEpoch ?? 1, summary = memory?.summaryRevision ?? 0;
  const history = memory?.historyConsent?.revision ?? 0;
  if (!memory?.unverifiedReplica && !clear && engine === 1 && !summary && !history && !terms.length && memory?.enabled !== false) return undefined;
  return createHash("sha256").update(JSON.stringify([
    clear, engine, summary, memory?.enabled !== false, terms.map(({ normalized, addedAt }) => [normalized, addedAt]),
    ...(history ? [history] : []), ...(memory?.unverifiedReplica ? [memory.unverifiedReplica] : []),
  ])).digest("hex");
}

/** Drop every resumable recipient. A reference from a different topic may
 * already have been used in any one of these sessions. */
export async function clearNativeBindings(tx: Pick<Tx, "doc">) {
  const doc = await tx.doc(MainBrainStateDoc);
  doc.sessions = {};
  delete doc.byAssistant;
}

/** Also survives a restart or downstream handover that lacks the local marker. */
export async function quarantineReplicaMemory(tx: Pick<Tx, "doc">, marker: boolean) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (!marker && !memory.unverifiedReplica) return false;
  memory.unverifiedReplica = randomUUID();
  await clearNativeBindings(tx);
  return true;
}

export async function nativeMemoryScope(source: Pick<Harness, "snapshot">, ctx: Context) {
  const [mem, personality] = await Promise.all([source.snapshot(BuiltinMemoryDoc, ctx), source.snapshot(PersonalityDoc, ctx)]);
  return version(mem, personality?.forgottenTerms);
}

export async function nativeMemoryScopeInTx(tx: Pick<Tx, "doc">) {
  const [mem, personality] = await Promise.all([tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc)]);
  return version(mem, personality.forgottenTerms);
}

export async function apiAdmissionScope(tx: Pick<Tx, "doc">) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (!memory.enabled || memory.unverifiedReplica) return;
  return version(memory, (await tx.doc(PersonalityDoc)).forgottenTerms);
}

/** Stamps formal publications with the current memory scope epoch unless replica quarantine is active. */
export async function publicationMemoryScopeInTx(tx: Pick<Tx, "doc">) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (memory.unverifiedReplica) return undefined;
  return version(memory, (await tx.doc(PersonalityDoc)).forgottenTerms);
}

function isVerifiedScopedPublication(entry: EntryRecord, key: string, project: string | null): boolean {
  if (entry.kind !== "kulo.content_publication") return false;
  const d = asRecord(entry.data);
  if (!d || d.privateContext || d.excludeFromMemory) return false;
  return d.memoryScope === key && (d.projectScope ?? null) === project;
}

function hasMismatchedPublicationScope(entry: EntryRecord, key: string, project: string | null): boolean {
  if (entry.kind !== "kulo.content_publication") return false;
  const d = asRecord(entry.data);
  if (!d) return false;
  if (d.memoryScope !== undefined && d.memoryScope !== key) return true;
  if (d.projectScope !== undefined && d.projectScope !== project) return true;
  return false;
}

// pi-durable writes API answers without metadata. Only the host's stamp at
// admission can vouch for them: the scope at completion would bless a late
// response after a clear. Never infer ownership for a truncated or mixed turn.
function verifiedApiPairs(entries: readonly EntryRecord[], key: string, project: string | null) {
  const ids = new Set<number>();
  for (const turn of transcriptPrivacyTurns(entries)) {
    const input = entries[turn.from]!, answer = entries[turn.to - 1]!;
    const rows = entries.slice(turn.from, turn.to);
    const assistants = rows.filter(e => AssistantEntry.is(e));
    if (!assistants.length) continue;
    if (KuloUserEntry.is(input) && input.data.apiMemoryScope === key && input.data.projectScope === project && !turn.private
      && isNonToolCallAssistantEntry(answer) && assistants.every(e => e.data === undefined)
      && !rows.some(e => e.kind === "kulo.voice.delegation" || e.kind === "kulo.workspace.reply"
        || asRecord(e.data)?.privateContext || asRecord(e.data)?.excludeFromMemory || asRecord(e.data)?.relayRequestIds)) {
      ids.add(Number(input.id));
      ids.add(Number(answer.id));
    } else if (assistants.some(e => asRecord(e.data)?.memoryScope !== key)) {
      ids.clear();
    }
  }
  return ids;
}

// After revocation, a fresh client can only replay the contiguous suffix with proof of the new scope.
// Keep the current input for private-turn classification even before there is a first trusted reply.
export function memoryScopedHistory(entries: readonly EntryRecord[], currentIds: readonly number[], key?: string, project: string | null = null) {
  if (!key) {
    return entries.filter((e) => {
      if (e.kind !== "kulo.content_publication") return true;
      const d = asRecord(e.data);
      return Boolean(d && !d.privateContext && !d.excludeFromMemory && (d.projectScope ?? null) === project);
    });
  }
  const pairs = verifiedApiPairs(entries, key, project);
  const lastInvalid = entries.findLastIndex((e) => AssistantEntry.is(e) && asRecord(e.data)?.memoryScope !== key);
  const start = entries.findIndex((e, i) => i > lastInvalid && AssistantEntry.is(e) && asRecord(e.data)?.memoryScope === key);
  return entries.filter((e, i) => {
    if (hasMismatchedPublicationScope(e, key, project)) return false;
    return (start >= 0 && i >= start)
      || pairs.has(Number(e.id))
      || isVerifiedScopedPublication(e, key, project)
      || currentIds.includes(Number(e.id));
  });
}
