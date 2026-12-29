import type { EntryRecord, Tx } from "@earendil-works/pi-durable";
import { historyEntriesAllowed, type HistoryAccess, type HistorySourceAccess } from "./authorized-history-access.js";
import { compact } from "./core/validation.js";
import { deliveryRelay, reviewDecision, reviewLink, type ReviewTrace } from "./delivery-observation.js";
import { decisionInputs } from "./delivery-reconstruction.js";
import { transportFacts } from "./delivery-transport.js";
import { memberEvidence } from "./member-observation.js";
import { TurnContextDoc } from "./turn-projection.js";
import { ContentPublicationEntry } from "./ui-cards.js";

type Relay = NonNullable<ReturnType<typeof deliveryRelay>>;
type Call = ReviewTrace["calls"][number];
type DeliveryPublication = { inputId: number; delivery: number };
const MAX_FILES = 4;
const integer = (v?: number) => v && Number.isSafeInteger(v) && v > 0 ? v : undefined;
const decisions = ["revise", "publish", "reply", "conflict"] as const;
const inspections = ["complete", "partial", "none", "unknown"] as const;

export function deliveryPublicationSource(entries: readonly EntryRecord[], entryId: number) {
  const entry = entries.find(e => +e.id === entryId);
  return entry && ContentPublicationEntry.is(entry) ? entry.data.delivery?.sourceEntryId : undefined;
}

function describe(relay: Relay, index: number, calls: readonly Call[], entries: readonly EntryRecord[], permitted: ReadonlySet<number>,
  member: Awaited<ReturnType<typeof memberEvidence>>, inputs?: ReturnType<typeof decisionInputs>) {
  const file = relay.files[index]!;
  const publications = entries.filter(e => {
    if (e.id <= relay.entry.id || !permitted.has(+e.id) || !ContentPublicationEntry.is(e)) return false;
    const d = e.data.delivery;
    return d?.inputEntryId === relay.entry.id && d.sourceEntryId === file.source && d.ticketId === file.ticketId &&
      d.runEpoch === file.epoch && e.data.parts.some(p => "assetId" in p && p.assetId === file.id);
  });
  const first = publications[0];
  const published = first && ContentPublicationEntry.is(first) ? first : undefined;
  const { call, choice, file: proof, valid, observed } = reviewDecision(relay, index, calls, entries, permitted,
    published ? { entry: +published.id, callId: published.data.source?.callId } : undefined);
  const decision = proof?.decision && decisions.find(d => d === proof.decision);
  const publicationId = !relay.external && publications.length === 1 && published
    && published.data.parts.every(p => !("assetId" in p) || !p.assetId || p.assetId === file.id)
    ? +published.id : undefined;
  return {
    publicationId,
    fact: compact({
      epoch: file.epoch, internal: file.internal, path: relay.external ? "acp" : "builtin", member,
      offered: observed.length ? observed.some(c => c.offered === true) : undefined,
      attempted: observed.length ? observed.some(c => c.files[index]?.attempted === true) : undefined,
      inspection: (valid && inspections.find(i => i === proof?.inspection)) || "unknown",
      adapterInput: valid && call && choice && inputs?.(choice, call) ? "matched" : "unverified",
      decision: decision ?? "unknown", publication: published ? "recorded" : "unverified",
      // Only the generation that issued this choice. Shared calls must never be
      // summed across a batch. Provider billing and user feedback remain unknown.
      maxTokens: integer(call?.maxTokens), tokens: integer(call?.tokens),
      transport: valid && call ? transportFacts([call]) : undefined,
      estimatedUSD: call?.estimatedUSD && Number.isFinite(call.estimatedUSD) && call.estimatedUSD > 0 ? call.estimatedUSD : undefined,
      build: call?.build?.source && call.build.lock ? "identified" : "unverified",
    }),
  };
}

export async function deliveryFacts(tx: Tx, access: HistoryAccess, source: HistorySourceAccess, entries: readonly EntryRecord[],
  permitted: ReadonlySet<number>, selected: ReadonlySet<number>, visiblePermitted: ReadonlySet<number> = permitted) {
  const byInput = new Map<number, ReturnType<typeof describe>["fact"][]>();
  const publications = new Map<number, DeliveryPublication>();
  let truncated = false;
  if (source.topic.id !== "root" || source.scope !== null || source.topic.projectId) {
    return { byInput, publications, truncated };
  }
  // Retain the fact object, not an offset that can shift when the window fills.
  // A duplicate publication is ambiguous even if its first row is dropped.
  const links = new Map<number, { inputId: number; fact: ReturnType<typeof describe>["fact"] } | null>();
  let inputs: ReturnType<typeof decisionInputs> | undefined;
  for (const e of entries) {
    const relay = deliveryRelay(e);
    if (!relay || !permitted.has(+e.id)) continue;
    if (relay.files.some(f => {
      const t = access.state.tickets[f.ticketId];
      return !selected.has(f.source) || !permitted.has(f.source) || t?.originConversationId !== source.cid ||
        (t.memberExecution?.memberId ?? t.agentAssignment?.agentId) !== f.member ||
        t.originTopicId !== "root" || t.projectId || (t.memberExecution?.sourceEntryId ?? t.agentAssignment?.sourceEntryId) !== f.source;
    })) continue;
    const link = await reviewLink(tx, relay);
    if (!link) continue;
    const trace = !relay.external && link.review?.relay === +e.id ? link.review : undefined;
    truncated ||= !!trace?.truncated;
    if (!inputs && trace?.calls.length && !trace.truncated) {
      inputs = decisionInputs(entries.filter(entry => visiblePermitted.has(+entry.id)), await tx.doc(TurnContextDoc, e.conversationId));
    }
    const members = new Map<string, Awaited<ReturnType<typeof memberEvidence>>>();
    for (const [i, file] of relay.files.entries()) {
      const group = byInput.get(file.source) ?? [];
      const worker = access.state.tickets[file.ticketId]!.workerConversationId;
      if (worker && !members.has(file.ticketId)) {
        members.set(file.ticketId, await memberEvidence(tx, worker, file.ticketId, file.epoch, +e.id));
      }
      const { fact, publicationId } = describe(relay, i, trace?.calls ?? [], entries, permitted, members.get(file.ticketId),
        trace?.truncated ? undefined : inputs);
      if (!source.topic.collaboration && publicationId !== undefined && visiblePermitted.has(file.source) &&
          visiblePermitted.has(+e.id) && visiblePermitted.has(publicationId)) {
        links.set(publicationId, links.has(publicationId) ? null : { inputId: file.source, fact });
      }
      group.push(fact);
      if (group.length > MAX_FILES) { group.shift(); truncated = true; }
      byInput.set(file.source, group);
    }
  }
  for (const [id, link] of links) {
    if (!link) continue;
    const index = byInput.get(link.inputId)!.indexOf(link.fact);
    if (index >= 0) publications.set(id, { inputId: link.inputId, delivery: index + 1 });
  }
  return { byInput, publications, truncated };
}

// An ACP wake and its private reply never enter visible history. Only the
// manifest and linked publication receipts can supply operational metadata.
export function externalDeliveryEntries(access: HistoryAccess, source: HistorySourceAccess, turn: readonly EntryRecord[]) {
  const first = turn[0];
  if (!first || source.topic.id !== "root" || !deliveryRelay(first)?.external) return [];
  const evidence = turn.filter(e => e === first || (ContentPublicationEntry.is(e) && e.data.delivery?.inputEntryId === first.id));
  return historyEntriesAllowed(access, source, evidence) ? evidence : [];
}
