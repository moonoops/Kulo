import type { Tx } from "@earendil-works/pi-durable";
import type { TopicSummary } from "@kulo/protocol";
import { AssistantDoc } from "./assistant-state.js";
import { KuloHttpError } from "./core/errors.js";
import { CONTINUITY_DIGEST_VERSION, GoalConvergenceDoc } from "./goal-convergence-effects.js";
import {
  computeCombinedContinuityDigest, computeCombinedContinuityDigestV1, computeCombinedContinuityEpoch, readContinuityHighwater,
} from "./goal-convergence-helpers.js";
import { computeWorkTargetAuthEpoch, type WorkAuthorityGrant } from "./schedule-authority.js";
import type { KuloDurableSettings } from "./settings.js";
import type { KuloDurableState } from "./state.js";
import { bumpContinuityMutationEpochInDoc, WorkContinuityDoc, type GoalRecord } from "./work-continuity-doc.js";
import {
  hasDirectOwnerTransferReceipt, isGoalWorkAuthorityLiveInDocs, isWorkGrantLiveInDocs, lookupGrantAlias, WorkHandoffDoc,
} from "./work-handoff-mailbox.js";
import { workspaceInboxBinding } from "./workspace-inbox-binding.js";
import { workspaceAtEffort, workspaceRoute } from "./workspace-routing.js";
import { isGroupParticipant } from "./workspace-system-agents.js";

type State = KuloDurableState;
type Config = Readonly<KuloDurableSettings>;
type Scope = Parameters<typeof computeWorkTargetAuthEpoch>[2];
const goalScope = (g: GoalRecord): Scope => ({ targetKey: "goal:" + g.id, topicId: g.topicId, projectId: g.projectId,
  ownerId: g.owner, supervisors: g.supervisors, generation: g.generation });

function migrateQueue(st: State, cfg: Config, t: TopicSummary, previous: string) {
  if (!isGroupParticipant(st, previous)) return; // Already omitted by the old router.
  for (const row of st.workspaceInbox?.[String(t.conversationId)] ?? []) {
    if (row.topicId !== t.id || row.conversationId !== t.conversationId) continue;
    try {
      const route = workspaceRoute(st, t, cfg.presentation.agentName, cfg.model, cfg.externalClients, cfg.presentation.avatar, false);
      if (!route || route.direct) continue;
      if (row.efforts) route.members = route.members.map(m => workspaceAtEffort(m, row.efforts?.find(e => e.id === m.id)));
      const next = workspaceInboxBinding(st, route, cfg);
      if (row.binding === workspaceInboxBinding(st, route, cfg, previous)) row.binding = next;
      else if (row.binding === next) row.binding = "invalid_legacy_binding";
    } catch (error) {
      // A member or model that no longer resolves must stay ineligible on retry.
      if (!(error instanceof KuloHttpError)) throw error;
      row.binding = "invalid_legacy_binding";
    }
  }
}

function knownOwner(st: State, g: WorkAuthorityGrant) {
  if (g.ownerTransferred || g.ownerSource === "self" || g.ownerSource === "topic" || g.kind === "goal") return true;
  // A supervisor-only transfer could previously infer a group owner. Require
  // evidence of the original author before preserving that authority.
  const ticket = g.kind === "ticket" && st.tickets[g.targetKey.replace(/^ticket:/, "")];
  return !!ticket && ticket.originTopicId === g.topicId && ticket.memberExecution?.authorId === g.ownerId;
}

/** Verify every old scope before changing any of its dependencies. The single
 * bootstrap transaction removes the legacy field and is its own migration marker. */
export async function migrateGroupRoles(tx: Pick<Tx, "doc">, st: State, cfg: Config, stateDir: string) {
  const groups = Object.values(st.topics ?? {}).filter(t => t.collaboration?.kind !== "direct" && t.collaboration?.adminId);
  if (!groups.length) return;
  const affected = new Set(groups.map(t => t.id));
  const [handoff, cont, asst, waves] = await Promise.all([
    tx.doc(WorkHandoffDoc), tx.doc(WorkContinuityDoc), tx.doc(AssistantDoc), tx.doc(GoalConvergenceDoc),
  ]);
  const grants = Object.values(handoff.grants ?? {}).filter(g => affected.has(g.topicId));
  const goals = Object.values(cont.goals ?? {}).filter(g => affected.has(g.topicId));
  const verified = new Map<{ authEpoch: string }, Scope>();
  const check = (input: Scope) => computeWorkTargetAuthEpoch(st, asst, input);

  // An authorized migration changes the continuity digest. Never advance the
  // mutation counter over a rollback or divergent snapshot awaiting recovery.
  const beacon = readContinuityHighwater(stateDir);
  const epoch = computeCombinedContinuityEpoch(waves, cont, handoff);
  const current = !beacon.corrupted && (epoch > beacon.maxEpoch || (epoch === beacon.maxEpoch &&
    (!beacon.lastStateDigest || beacon.lastStateDigest === computeCombinedContinuityDigest(waves, cont, handoff) ||
      ((beacon.digestVersion ?? 1) < CONTINUITY_DIGEST_VERSION && beacon.lastStateDigest === computeCombinedContinuityDigestV1(waves, cont, handoff)))));
  if (current) {
    for (const g of grants) {
      if ((knownOwner(st, g) || hasDirectOwnerTransferReceipt(handoff, g)) && isWorkGrantLiveInDocs(handoff, st, asst, g)) verified.set(g, g);
    }
    for (const goal of goals) {
      if (!isGoalWorkAuthorityLiveInDocs(handoff, st, asst, goal, cont)) continue;
      const g = lookupGrantAlias(handoff, "goal:" + goal.id, "goal")?.grant;
      const input = g ?? goalScope(goal);
      // Legacy goals without an explicit transfer may retain generation one's scope.
      verified.set(goal, check(input) === goal.authEpoch ? input : { ...input, generation: 1 });
    }
  }
  for (const t of groups) {
    if (t.collaboration!.adminId) migrateQueue(st, cfg, t, t.collaboration!.adminId);
    delete t.collaboration!.adminId;
  }

  const changes = new Map<string, string>();
  for (const [record, scope] of verified) changes.set(record.authEpoch, check(scope));
  const newValues = new Set(changes.values());
  let changed = false;
  const rewrite = (value: string) => {
    const next = changes.get(value) ?? (newValues.has(value) ? "wa1:invalid_legacy_scope" : value);
    if (next !== value) changed = true;
    return next;
  };
  for (const g of [...grants, ...goals]) {
    if (verified.has(g)) g.authEpoch = rewrite(g.authEpoch);
    else {
      // A stale pre-role fingerprint must not become valid merely by removing the role.
      const input = "ownerId" in g ? g : goalScope(g);
      if (g.authEpoch === check(input) || ("owner" in g && g.authEpoch === check({ ...input, generation: 1 }))) {
        g.authEpoch = "wa1:invalid_legacy_scope";
        changed = true;
      }
    }
  }
  // Only refresh copies of an exact, live grant. Leave generations, owners,
  // original selections, operation ids and all settled effects untouched.
  const update = (r?: { authEpoch?: string }) => { if (r?.authEpoch) r.authEpoch = rewrite(r.authEpoch); };
  for (const r of Object.values(handoff.transferReceipts ?? {})) update(r.grant);
  for (const rows of Object.values(handoff.deferredMailbox ?? {})) for (const row of rows) update(row);
  for (const wake of Object.values(handoff.pendingWakes ?? {})) if (wake.status !== "dispatched") {
    update(wake); update(wake.wakeInstruction); update(wake.backstageEvent);
  }
  for (const cb of Object.values(cont.checkBacks ?? {})) if (cb.goalAuthEpoch) cb.goalAuthEpoch = rewrite(cb.goalAuthEpoch);
  for (const plan of Object.values(waves.plans ?? {})) {
    for (const r of Object.values(plan.activeReservations ?? {})) r.reservedAuthEpoch = rewrite(r.reservedAuthEpoch);
    for (const wave of plan.waves) for (const s of wave.waveSteps) if (s.inFlight) s.inFlight.reservedAuthEpoch = rewrite(s.inFlight.reservedAuthEpoch);
  }
  for (const e of Object.values(waves.externalEffects ?? {})) if (e.status === "in_flight" || e.status === "reconcile_required") {
    if (e.goalAuthEpoch) e.goalAuthEpoch = rewrite(e.goalAuthEpoch);
    e.reservedAuthEpoch = rewrite(e.reservedAuthEpoch);
  }
  if (changed && current) bumpContinuityMutationEpochInDoc(cont);
}
