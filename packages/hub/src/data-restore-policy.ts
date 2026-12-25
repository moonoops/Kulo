import type { Tx } from "@earendil-works/pi-durable";
import { createHash } from "node:crypto";
import { AssistantDoc } from "./assistant-state.js";
import { EvolverDoc } from "./evolver-state.js";
import {
  computeCombinedContinuityDigest, computeCombinedContinuityEpoch,
  freezeOnBackupRestoreInTx, GoalConvergenceDoc,
} from "./goal-convergence.js";
import { KuloMainCheckinsDoc } from "./main-checkin-scheduler.js";
import { revisePlan } from "./ongoing-plan.js";
import { controlApproved } from "./recurring-run.js";
import { PersonalityDoc } from "./personality-doc.js";
import { KuloProjectsDoc } from "./projects.js";
import { KuloSettingsDoc } from "./settings.js";
import { isTicketUnfinished, KuloStateDoc, releaseSlot, transitionTicketStatus } from "./state.js";
import { BuiltinMemoryDoc } from "./summary-source-doc.js";
import { WorkContinuityDoc } from "./work-continuity-doc.js";
import { WorkHandoffDoc } from "./work-handoff.js";

/** Compared once across a same-installation restore. Changing an authorization
 * or continuity goal/check-back/handoff state after archive verification must
 * also make that archive require review. */
export async function restorationScope(tx: Tx) {
  const [st, cfg, projects, memory, personality, assistant, evolver, mainCheckins, continuity, convergence, handoff] = await Promise.all([
    tx.doc(KuloStateDoc), tx.doc(KuloSettingsDoc), tx.doc(KuloProjectsDoc),
    tx.doc(BuiltinMemoryDoc), tx.doc(PersonalityDoc), tx.doc(AssistantDoc),
    tx.doc(EvolverDoc), tx.doc(KuloMainCheckinsDoc),
    tx.doc(WorkContinuityDoc), tx.doc(GoalConvergenceDoc), tx.doc(WorkHandoffDoc),
  ]);
  const activePolicies = evolver.active;
  // Progress and preview updates are deliberately independent of authority.
  const topics = Object.values(st.topics ?? {}).map(t => [
    t.id, t.conversationId, t.collaboration, t.deletedAt, t.archived, t.draft, t.assistant, t.assistantRevision, t.projectId,
  ]);
  const approved = Object.values(mainCheckins.checkins).flatMap(r => r.work ? [[
    r.id, r.version, r.work.request, r.work.grants, r.work.account, r.work.revoked, r.plan, r.onceFor,
  ]] : []);
  const hasContinuityState = computeCombinedContinuityEpoch(convergence, continuity, handoff) > 0
    || Object.keys(continuity.goals ?? {}).length > 0
    || Object.keys(continuity.checkBacks ?? {}).length > 0
    || Object.keys(continuity.commitments ?? {}).length > 0
    || Object.keys(convergence.plans ?? {}).length > 0
    || Object.keys(convergence.externalEffects ?? {}).length > 0
    || Object.keys(convergence.relationshipProposals ?? {}).length > 0
    || Object.keys(convergence.frozenPendingWakes ?? {}).length > 0
    || Object.keys(handoff.grants ?? {}).length > 0
    || Object.keys(handoff.pendingWakes ?? {}).length > 0
    || Object.keys(handoff.deferredMailbox ?? {}).length > 0;
  return createHash("sha256").update(JSON.stringify([
    st.workspaceAgents, st.workspacePreferences, st.workspaceMemory, st.workspaceAssignments, st.workspaceModelsMigrated,
    topics, st.conversationToTopic, st.tickets, st.subagents, cfg.revisions, cfg.externalClients,
    projects.projects, projects.needsAuthorization, memory, personality.forgottenTerms, personality.forgottenPreferences,
    ...(approved.length ? [approved] : []),
    ...(assistant.backgroundModel.mode !== "off" || assistant.backgroundModel.consent || assistant.providerEpochs
      ? [assistant.backgroundModel, assistant.providerEpochs] : []),
    ...(Object.keys(activePolicies).length ? [activePolicies] : []),
    ...(hasContinuityState ? [computeCombinedContinuityDigest(convergence, continuity, handoff)] : []),
  ])).digest("hex");
}

// Restoring must not replay notifications, external actions or overdue timers
// before the owner can review their new environment.
export async function pauseRestoredAutomation(tx: Tx, unverified: boolean) {
  const now = Date.now();
  const reason = "数据已恢复，请确认后继续。";
  await freezeOnBackupRestoreInTx(tx, { markGlobalFrozen: unverified, now });
  const projects = await tx.doc(KuloProjectsDoc);
  for (const [id, project] of Object.entries(projects.projects)) {
    projects.needsAuthorization[id] = true;
    project.requiresAuthorization = true;
  }
  projects.bindings = {};
  projects.commands = {};
  projects.cleanup = {};
  projects.cancellations = {};
  const checks = await tx.doc(KuloMainCheckinsDoc);
  for (const check of Object.values(checks.checkins)) {
    if (check.work) {
      if (check.plan?.cancelledAt || check.work.completed || !check.enabled && !check.work.running && !unverified && !check.plan?.pausedUntil) continue;
      await controlApproved(tx, undefined, check, { action: "pause" }, now, "owner_paused");
      if (unverified) check.work.revoked = true;
      if (!check.work.uncertain) check.plan!.pauseReason = check.work.revoked ? "恢复的计划需重新授权。" : reason;
      checks.revision++;
      continue;
    }
    if (!check.enabled && !check.plan?.pausedUntil) continue;
    check.enabled = false;
    check.pausedReason = "owner_paused";
    check.updatedAt = now;
    revisePlan(check).pauseReason = reason;
    delete check.activeTaskId;
    delete check.nextRunAt;
    delete check.quietDeferredForOccurrenceKey;
    checks.revision++;
  }
  const assistant = await tx.doc(AssistantDoc);
  for (const rule of assistant.watchRules ?? []) {
    if (rule.status !== "active" && !rule.plan?.pausedUntil) continue;
    rule.status = "paused";
    revisePlan(rule).pauseReason = reason;
    assistant.revision++;
  }
  const state = await tx.doc(KuloStateDoc);
  if (unverified) {
    if (state.workspaceAssignments) state.workspaceAssignments.suspendedThrough = state.workspaceAssignments.revision;
    if (state.workspacePreferences?.text) {
      state.workspaceMemory ??= { entries: [], receipts: {} };
      state.workspaceMemory.sharedNeedsReview = true;
      state.workspacePreferences.revision++;
    }
    if (state.workspaceMemory) state.workspaceMemory.receipts = {};
    delete state.workspaceReplies;
    for (const sub of Object.values(state.subagents ?? {})) {
      if (sub.state == null ? !sub.lastSummary : sub.state === "running" || sub.state === "waiting" || sub.state === "queued") sub.state = "stopped";
    }
  }
  for (const ticket of Object.values(state.tickets)) {
    const schedule = ticket.schedule?.deletedAt == null ? ticket.schedule : undefined;
    if (schedule && (schedule.nextRunAt != null || schedule.repeatEverySeconds || schedule.plan?.pausedUntil)) {
      const plan = revisePlan(schedule);
      plan.pauseReason = reason;
      delete plan.stopRequestedAt;
      schedule.nextRunAt = null;
    }
    if (unverified) {
      // Preserve the original author, model, approval records, completed
      // reports and staged changes. Never publish them from a stale copy.
      if (ticket.finalRelay?.state === "pending") ticket.finalRelay.state = "withheld";
      delete ticket.finalRelayPending;
      if (ticket.status === "failed" || ticket.recovery) {
        ticket.autoRecoverySuppressed = true;
        delete ticket.recovery;
      }
    }
    const timer = schedule && ticket.status === "waiting" && ticket.waiting?.reason === "time";
    if (!timer && (!unverified || !isTicketUnfinished(ticket))) continue;
    ticket.runEpoch++;
    delete ticket.activeTaskId;
    delete ticket.wakePending;
    if (timer) {
      ticket.waiting = { reason: "time", since: now, detail: reason };
    } else {
      transitionTicketStatus(ticket, "stopped", now);
      ticket.stoppedReason = "备份后的授权和执行结果无法核实，请核对后重新发起。";
      ticket.autoRecoverySuppressed = true;
      delete ticket.waiting;
      delete ticket.quotaPause;
      delete ticket.cleanupPending;
      if (ticket.externalExecution) {
        delete ticket.externalExecution.pendingPermissions;
        delete ticket.externalExecution.pendingClarifications;
        delete ticket.externalExecution.userPromptedPermissions;
      }
      releaseSlot(state, ticket.id, { force: true });
    }
    ticket.updatedAt = now;
  }
}
