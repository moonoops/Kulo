import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type EntryRecord, type Harness, type Tx } from "@earendil-works/pi-durable";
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

// After revocation, a fresh client can only replay the contiguous suffix with proof of the new scope.
// Keep the current input for private-turn classification even before there is a first trusted reply.
export function memoryScopedHistory(entries: readonly EntryRecord[], currentIds: readonly number[], key?: string) {
  if (!key) return entries;
  const lastInvalid = entries.findLastIndex((e) => AssistantEntry.is(e) && asRecord(e.data)?.memoryScope !== key);
  const start = entries.findIndex((e, i) => i > lastInvalid && AssistantEntry.is(e) && asRecord(e.data)?.memoryScope === key);
  return entries.filter((e, i) => (start >= 0 && i >= start) || currentIds.includes(Number(e.id)));
}
