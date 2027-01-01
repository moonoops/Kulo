import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, type EntryRecord, type Harness, type Tx } from "@earendil-works/pi-durable";
import { isNonToolCallAssistantEntry } from "./assistant-proactive-guard.js";
import { transcriptPrivacyTurns } from "./builtin-memory-entries.js";
import { KuloCapabilitiesDoc, type KuloCapabilitiesState } from "./capabilities.js";
import { KuloUserEntry } from "./chat-submissions.js";
import { asRecord } from "./core/validation.js";
import { MainBrainStateDoc } from "./main-brain-state.js";
import { AssistantDoc, type AssistantDurableState } from "./assistant-state.js";
import { KuloProjectsDoc, type KuloProjectsState } from "./projects.js";
import { KuloSettingsDoc } from "./settings.js";
import { KuloSkillsDoc } from "./skills.js";
import { KuloStateDoc, type KuloDurableState } from "./state.js";
import { PersonalityDoc, type PersonalityState } from "./personality-doc.js";
import { BuiltinMemoryDoc, type BuiltinMemoryDocState } from "./summary-source-doc.js";
import { workspaceTopic } from "./workspace-topic.js";
import { withoutParallelWorkspaceEntries } from "./workspace-memory-replay.js";

export { CONTEXT_AUTHORITY_CHANGED } from "@kulo/protocol";
const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

function memoryAuthority(memory?: Readonly<BuiltinMemoryDocState>, personality?: Readonly<PersonalityState>) {
  const terms = personality?.forgottenTerms, scoped = personality?.forgottenPreferences;
  const revoked = memory?.preferences?.revokedSources;
  return {
    clearTargetEpoch: memory?.clearTargetEpoch ?? 0, engineEpoch: memory?.engineEpoch ?? 1,
    memoryEnabled: memory?.enabled !== false, unverifiedReplica: memory?.unverifiedReplica ?? "",
    forgottenTermsRevision: terms?.length ? digest(terms.map(t => [t.normalized, t.addedAt])) : "",
    scopedForgottenPreferencesRevision: scoped?.length || (revoked && Object.keys(revoked).length)
      ? digest([scoped?.map(t => [t.projectId, t.normalized, t.addedAt]), revoked]) : "",
    historyConsentGeneration: memory?.historyConsent?.generation ?? 0,
    historyConsentRevision: memory?.historyConsent?.revision ?? 0,
    historyDisabled: !!memory?.historyConsent?.disabled,
    sourceRevocationRevision: memory?.sourceRevocationRevision ?? 0,
  };
}

export interface ContextAuthorityStamp extends ReturnType<typeof memoryAuthority> {
  projectGrantRevision: string;
  membershipRevision: string;
  workspaceReplayRevision: number;
  connectorRevision: string;
  computerGrantRevision: string;
  skillRevocationRevision: number;
  executionTrustModeRevision: number;
}

export const authorityEpoch = (stamp: ContextAuthorityStamp, nativeGrant?: string) => digest([stamp, nativeGrant]);

function stamp(
  cid: number, memory: Readonly<BuiltinMemoryDocState> | undefined, personality: Readonly<PersonalityState> | undefined,
  state: Readonly<KuloDurableState> | undefined, projects: Readonly<KuloProjectsState> | undefined,
  assistant: Readonly<AssistantDurableState> | undefined, capabilities: Readonly<KuloCapabilitiesState> | undefined,
  skillRevocationRevision = 0, executionTrustModeRevision = 1,
): ContextAuthorityStamp {
  const lane = state?.workspaceLanes?.[cid];
  const topic = workspaceTopic(state, cid);
  const ticket = state?.tickets?.[state.conversationToTicket?.[cid] ?? ""];
  const scope = topic?.collaboration, parent = scope?.parentId ? state?.topics?.[scope.parentId]?.collaboration : undefined;
  // A personal chat may have seen any project. A new directory starts at grant 1
  // and can be appended. Rebind, withdrawal and restored grants invalidate it.
  const changed = !ticket && (!scope || topic?.id === "root")
    ? Object.values(projects?.projects ?? {}).filter(p => p.grantRevision !== 1 || p.deletedAt != null || p.requiresAuthorization
      || p.dataPolicy || projects?.needsAuthorization[p.id] || projects?.bindings[p.id] || projects?.cleanup[p.deviceId + ":" + p.id])
      .map(p => p.id).sort() : [];
  const bound = [topic?.projectId ?? ticket?.projectId, ...(scope?.directories ?? []).map(g => g.projectId)];
  const grants = [...bound, ...changed].map((id, i) => {
    const project = id && projects?.projects[id];
    return project ? [project.id, project.deviceId, project.directoryId, project.workspaceDir, project.grantRevision,
      project.deletedAt, project.dataPolicy, !!project.requiresAuthorization, !!projects?.needsAuthorization[project.id],
      !!projects?.bindings[project.id], !!projects?.cleanup[project.deviceId + ":" + project.id],
      ...(i < bound.length && project.workspaceEpoch ? [project.workspaceEpoch] : [])] : id;
  });
  // Disabling a queued peer cancels its own turn, not the active speaker's grant.
  const speaker = scope?.kind === "direct" ? scope.members[0] : state?.workspaceReplies?.[cid]?.author.id;
  // The first effort edit upgrades a legacy private root to direct Kulo.
  const members = topic?.id === "root" && (!scope || (scope.kind === "direct" && scope.members.length === 1
    && speaker === "kulo")) ? ["kulo"] : [scope, parent].map(c => c && [
    c.kind, c.parentId, c.enabled !== false, undefined, // Preserve the legacy tuple position for unaffected scopes.
    c.members, speaker && state?.workspaceAgents?.[speaker]?.enabled === false,
  ]);
  const health = assistant?.appleHealth;
  // Revoking the shared transcript also invalidates a native session that saw
  // it from a separate conversation. Preserve the stamp of ordinary sessions.
  const laneGrant = lane ? [lane.groupCid, lane.memberId, lane.revision, lane.assistant,
    state?.workspaceAgents?.[lane.memberId]?.bindingRevision, state?.workspaceMemory?.replayRevision?.[lane.groupCid]] : [];
  return {
    ...memoryAuthority(memory, personality),
    projectGrantRevision: digest([grants, scope?.directories, ticket?.grantRevision]),
    membershipRevision: digest([topic?.id, topic?.deletedAt, members, ...laneGrant]),
    workspaceReplayRevision: state?.workspaceMemory?.replayRevision?.[cid] ?? 0,
    connectorRevision: digest([
      assistant?.providerEpochs ?? {}, !!assistant?.enabled, assistant?.mutedApps ?? [], assistant?.lark,
      !!assistant?.homeAssistant?.enabled, !!assistant?.spark?.enabled, !!health?.enabled, !!health?.aiAccessEnabled,
      health?.aiAccessEnabled ? health.allowedCategories : null, assistant?.appleHealthExt?.sourceState === "owner_paused",
    ]),
    computerGrantRevision: digest([capabilities?.computerRevocationRevision ?? 0,
      capabilities?.computerUse?.browserEnabled !== false, capabilities?.computerUse?.desktopEnabled !== false]),
    skillRevocationRevision, executionTrustModeRevision,
  };
}

export async function contextAuthorityStamp(source: Pick<Harness, "snapshot">, ctx: Context, conversationId: number) {
  const [memory, personality, state, projects, assistant, capabilities, skills, settings] = await Promise.all([
    source.snapshot(BuiltinMemoryDoc, ctx), source.snapshot(PersonalityDoc, ctx), source.snapshot(KuloStateDoc, ctx),
    source.snapshot(KuloProjectsDoc, ctx), source.snapshot(AssistantDoc, ctx), source.snapshot(KuloCapabilitiesDoc, ctx),
    source.snapshot(KuloSkillsDoc, ctx), source.snapshot(KuloSettingsDoc, ctx),
  ]);
  return stamp(conversationId, memory, personality, state, projects, assistant, capabilities, skills?.revocationRevision, settings?.executionTrustModeRevision);
}

export async function contextAuthorityStampInTx(tx: Pick<Tx, "doc">, conversationId: number) {
  const [memory, personality, state, projects, assistant, capabilities, skills, settings] = await Promise.all([
    tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc), tx.doc(KuloStateDoc), tx.doc(KuloProjectsDoc),
    tx.doc(AssistantDoc), tx.doc(KuloCapabilitiesDoc), tx.doc(KuloSkillsDoc), tx.doc(KuloSettingsDoc),
  ]);
  return stamp(conversationId, memory, personality, state, projects, assistant, capabilities, skills.revocationRevision, settings.executionTrustModeRevision);
}

// Unstamped history is valid only before any revocation. Keep this global scope
// separate from the per-recipient grant and the query's selected content.
const initialScope = digest(memoryAuthority());
function version(memory?: Readonly<BuiltinMemoryDocState>, personality?: Readonly<PersonalityState>) {
  const value = digest(memoryAuthority(memory, personality));
  return value === initialScope ? undefined : value;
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
  return version(mem, personality);
}

export async function nativeMemoryScopeInTx(tx: Pick<Tx, "doc">) {
  const [mem, personality] = await Promise.all([tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc)]);
  return version(mem, personality);
}

export async function apiAdmissionScope(tx: Pick<Tx, "doc">) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (!memory.enabled || memory.unverifiedReplica) return;
  return version(memory, await tx.doc(PersonalityDoc));
}

/** Stamps formal publications with the current memory scope epoch unless replica quarantine is active. */
export async function publicationMemoryScopeInTx(tx: Pick<Tx, "doc">) {
  const memory = await tx.doc(BuiltinMemoryDoc);
  if (memory.unverifiedReplica) return undefined;
  return version(memory, await tx.doc(PersonalityDoc));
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
  entries = withoutParallelWorkspaceEntries(entries);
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
