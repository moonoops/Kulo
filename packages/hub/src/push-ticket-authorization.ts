import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Harness, type JsonObject, type Tx } from "@earendil-works/pi-durable";
import { isSensitiveNotificationPayload, type ExternalAgentPermission, type TicketCardView, type TicketRecord } from "@kulo/protocol";
import { ActionConfirmationsDoc, effectiveConfirmationEffect, externalPermissionFingerprint } from "./action-confirmations.js";
import { canonicalFingerprint } from "./capability-helpers.js";
import { KuloHttpError } from "./core/errors.js";
import type { HubRuntime } from "./core/hub-runtime.js";
import type { DeviceInterconnectionManager } from "./devices.js";
import { contextAuthorityStampInTx } from "./native-memory-scope.js";
import { liveTaskPrivacy, type PushPrivacyPort } from "./push-privacy.js";
import { clampTicketCardReport } from "./report-overflow.js";
import { canAnswerWorkerPermission, isWorkerRelayCommitted, isWorkerRelayOriginCurrent, workerRelayKey } from "./scheduler-relay.js";
import { KuloStateDoc } from "./state.js";
import { ticketResultDelivery } from "./ticket-card-view.js";
import { evaluateInScopeWorkerPermission, pathApiFor } from "./ticket-dispatch.js";
import { UiCardsDoc } from "./ui-cards.js";
import { checkWorkerModelInTx } from "./worker-model-runtime.js";
import { isWorkerProjectGrantCurrent } from "./worker-project-scope.js";

export type PushAuthorization = () => Promise<boolean>;
export type BindTicketPush = (card: TicketCardView) => PushAuthorization;

export const ticketPushSummary = (c: Pick<TicketCardView, "resultDelivery" | "latestReport" | "waiting" | "userSummary">) =>
  c.resultDelivery === "submitted"
    ? c.latestReport?.question || c.latestReport?.summary
    : c.latestReport?.question || c.waiting?.detail || c.latestReport?.summary || c.userSummary;

// The public card carries a state change, never the receipt. Pin the first accepted run to this
// queued notification and re-read the authoritative ticket, recipient and grants on each attempt.
export function bindTicketPushAuthorization(harness: Pick<Harness, "commit">, redact: (s: string) => string): BindTicketPush {
  return (card) => {
    const { id, status, updatedAt, role, envId, projectId, originTopicId, resultDelivery, title } = card;
    const body = ticketPushSummary(card);
    let bound: string | undefined;
    return async () => {
      try {
        const current = await harness.commit(async (tx) => {
          const t = (await tx.doc(KuloStateDoc)).tickets[id];
          if (!t || t.id !== id || t.status !== status || t.updatedAt !== updatedAt || t.role !== role ||
              t.envId !== envId || t.projectId !== projectId || t.originTopicId !== originTopicId ||
              t.deliveryClaim === "claimed_inline" || t.deliveryClaim === "inline_waiting" ||
              t.schedule?.plan?.pauseReason || t.schedule?.plan?.cancelledAt || t.schedule?.plan?.stopRequestedAt ||
              ticketResultDelivery(t) !== resultDelivery || t.schedule?.deletedAt !== undefined ||
              (status === "waiting" && t.waiting?.reason !== "user") || t.recovery?.state === "recovering") return;
          const summary = ticketPushSummary({
            resultDelivery, latestReport: clampTicketCardReport(t.latestReport), waiting: t.waiting, userSummary: t.userSummary,
          });
          if (title !== redact(t.title) || body !== (summary && redact(summary))) return;
          if (resultDelivery !== undefined) {
            const r = t.finalRelay;
            if (!r || r.state !== "submitted" || r.fallbackConversationId !== undefined || !await isWorkerRelayCommitted(tx, id, r.key)) return;
            return r.taskId + ":" + r.key;
          }
          // An ordinary foreground request for user input can exist without a worker result.
          if (t.finalRelay || t.finalRelayPending) return;
          const allowed = t.originConversationId !== undefined
            ? await isWorkerRelayOriginCurrent(tx, t) : await isWorkerProjectGrantCurrent(tx, t);
          if (allowed) return workerRelayKey(t);
        }, BACKGROUND_CONTEXT);
        if (!current) return false;
        bound ??= current;
        return bound === current;
      } catch {
        console.warn("Ticket push authorization could not be verified.");
        return false;
      }
    };
  };
}

type ApprovalHost = Pick<HubRuntime, "harness" | "actionConfirmations" | "uiCards" | "respondExternalAgentPermission" | "envManager" | "isHandoverBarrierActive">;
type ApprovalDevices = Pick<DeviceInterconnectionManager, "hubId" | "androidApprovalGeneration">;
type Decision = "allow_once" | "reject_once";
interface ApprovalBinding {
  hubId: string; principalId: string; deviceId: string; generation: string;
  confirmationId: string; ticketId: string; runEpoch: number; actionRevision: number;
  payloadHash: string; authorityFingerprint: string; allowedChoiceIds: string[];
}
export interface ApprovalChallenge extends ApprovalBinding {
  id: string; expiresAt: number;
  receipt?: { decision: Decision; choiceId: string; admittedAt: number };
}
const ApprovalDoc = defineDoc<{ refs: Record<string, ApprovalChallenge> } & JsonObject>({
  kind: "kulo.live.approvals", version: 1, scope: "session", initial: () => ({ refs: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 32,
});
const invalid = () => new KuloHttpError(409, "approval_expired", "确认请求已失效，请在应用内核对。");

// Neither titles nor localized choice labels establish permission semantics.
// Require a complete, Env-verified read of one ordinary project document.
function quickChoices(t: Readonly<TicketRecord>, p: ExternalAgentPermission, privacy: PushPrivacyPort) {
  const path = p.verifiedReadPath, root = t.externalExecution?.stagedCwd ?? t.workspaceDir;
  if (!root || !path || !p.operationHash || !/^[0-9a-f]{64}$/.test(p.operationHash)
    || p.toolKind !== "read" || p.command !== undefined || p.commandTruncated || p.locations?.some(x => x !== path)
    || p.choices.length !== 2 || privacy.mentionsHealth(path, p.title, ...p.choices.map(c => c.label))
    || isSensitiveNotificationPayload({ appId: "kulo", title: p.title, body: p.choices.map(c => c.label).join("\n") })) return;
  const api = pathApiFor(root);
  if (!api.isAbsolute(root) || !/^(README\.md|CHANGELOG\.md|LICENSE(?:\.md)?)$/i.test(api.basename(path))
    || (path !== api.basename(path) && path !== api.join(root, api.basename(path)))) return;
  const allow = p.choices.find(c => c.kind === "allow_once"), reject = p.choices.find(c => c.kind === "reject_once");
  if (!allow || !reject || allow.id === reject.id || p.choices.some(c => !c.id.trim() || c.id === "manual")
    || evaluateInScopeWorkerPermission(t, { ...p, locations: [path] }) !== allow.id) return;
  return [allow.id, reject.id];
}

async function approvalBinding(
  tx: Tx, hub: ApprovalHost, devices: ApprovalDevices, principal: string, ticketId: string, runEpoch: number, privacy: PushPrivacyPort,
) {
  const ticket = (await tx.doc(KuloStateDoc)).tickets[ticketId], e = ticket?.externalExecution;
  if (!ticket || ticket.id !== ticketId || ticket.status !== "running" || ticket.runEpoch !== runEpoch
    || !ticket.originConversationId || !e?.runId || e.pendingPermissions?.length !== 1 || e.pendingClarifications?.length) return;
  const permission = e.pendingPermissions[0]!;
  if (!e.userPromptedPermissions?.includes(permission.id)) return;
  const allowedChoiceIds = quickChoices(ticket, permission, privacy);
  if (!allowedChoiceIds) return;
  const fp = externalPermissionFingerprint(ticketId, runEpoch, permission, e.runId);
  const doc = await tx.doc(ActionConfirmationsDoc);
  const id = doc.byScopeFingerprint[`${ticket.originConversationId}:external_permission:${fp}`];
  const r = id && doc.byId?.[id];
  if (!r || r.id !== id || r.status !== "pending" || r.executed || effectiveConfirmationEffect(r) !== "none" || r.fingerprint !== fp
    || r.kind !== "external_permission" || r.conversationId !== ticket.originConversationId || !r.cardId || !r.cardInstanceId
    || !r.cardRevision || r.payload.kind !== "external_permission" || r.payload.ticketId !== ticketId || r.payload.runEpoch !== runEpoch
    || r.payload.permissionId !== permission.id || !doc.byCardId[r.cardId] || canonicalFingerprint(doc.byCardId[r.cardId]) !== canonicalFingerprint(r)) return;
  const choices = r.payload.choices, card = (await tx.doc(UiCardsDoc)).cards[r.cardId];
  if (!card || card.status !== "ready" || card.originConversationId !== r.conversationId || card.revision !== r.cardRevision
    || choices.length !== permission.choices.length || choices.some((c, i) => c.id !== permission.choices[i]?.id || c.kind !== permission.choices[i]?.kind)
    || !allowedChoiceIds.every(choice => card.actions.filter(a => r.actionMap[a.id] === choice).length === 1)) return;
  if (!await canAnswerWorkerPermission(tx, ticket, permission.id)) return;
  await checkWorkerModelInTx(tx, hub.envManager, ticket, true);
  const stamp = await contextAuthorityStampInTx(tx, ticket.originConversationId);
  if (await liveTaskPrivacy(tx, ticket, privacy) !== "public_status") return;
  const generation = devices.androidApprovalGeneration(principal);
  if (!generation || hub.isHandoverBarrierActive || privacy.isTicketPrivate(ticketId)) return;
  const binding: ApprovalBinding = {
    hubId: devices.hubId, principalId: principal, deviceId: principal, generation,
    confirmationId: r.id, ticketId, runEpoch, actionRevision: r.cardRevision, allowedChoiceIds,
    payloadHash: canonicalFingerprint([fp, r.payload, r.actionMap, card.actions, card.spec]),
    authorityFingerprint: canonicalFingerprint([
      stamp, r.cardId, r.cardInstanceId, ticket.originTopicId, ticket.originConversationId, ticket.agentAssignment, ticket.memberExecution,
      ticket.relayOwnerKey, ticket.delegation, ticket.envId, ticket.projectId, ticket.directoryId, ticket.grantRevision, ticket.workspaceDir,
      ticket.workspaceEpoch, e.binding, e.runId, e.sessionId, e.modelRequirement, e.sessionScope, e.memoryScope, e.workspaceMode, e.stagedCwd,
    ]),
  };
  return { binding, fp, cardId: r.cardId, actionMap: r.actionMap, permissionId: permission.id };
}

const matches = (c: ApprovalChallenge, b: ApprovalBinding) =>
  c.hubId === b.hubId && c.deviceId === b.deviceId && c.principalId === b.principalId && c.generation === b.generation
  && c.ticketId === b.ticketId && c.runEpoch === b.runEpoch && c.confirmationId === b.confirmationId
  && c.actionRevision === b.actionRevision && c.payloadHash === b.payloadHash && c.authorityFingerprint === b.authorityFingerprint
  && c.allowedChoiceIds.length === 2 && c.allowedChoiceIds.every((v, i) => v === b.allowedChoiceIds[i]);

export async function issueApprovalRef(
  hub: ApprovalHost, devices: ApprovalDevices, principal: string, ticketId: string, runEpoch: number, privacy: PushPrivacyPort,
) {
  return hub.harness.commit(async tx => {
    const { refs } = await tx.doc(ApprovalDoc);
    const live = await approvalBinding(tx, hub, devices, principal, ticketId, runEpoch, privacy);
    if (!live) return;
    const now = Date.now();
    for (const c of Object.values(refs)) {
      if (c.expiresAt <= now) delete refs[c.id];
      else if (!c.receipt && matches(c, live.binding)) return { id: c.id, expiresAt: c.expiresAt };
    }
    if (Object.keys(refs).length >= 512) return;
    const id = randomUUID(), expiresAt = now + 60_000;
    refs[id] = { ...live.binding, id, expiresAt };
    return { id, expiresAt };
  }, BACKGROUND_CONTEXT);
}

export async function consumeApprovalRef(
  hub: ApprovalHost, devices: ApprovalDevices, principal: string, approvalRef: string, decision: Decision, privacy: PushPrivacyPort,
) {
  if (decision !== "allow_once" && decision !== "reject_once") throw invalid();
  const result = await hub.harness.commit(async tx => {
    const c = (await tx.doc(ApprovalDoc)).refs[approvalRef];
    if (!c || c.id !== approvalRef || c.hubId !== devices.hubId || c.deviceId !== principal || c.principalId !== principal
      || c.generation !== devices.androidApprovalGeneration(principal) || c.expiresAt <= Date.now() || hub.isHandoverBarrierActive) throw invalid();
    if (c.receipt) {
      if (c.receipt.decision !== decision) throw invalid();
      const record = (await tx.doc(ActionConfirmationsDoc)).byId?.[c.confirmationId];
      const status = record?.effect === "confirmed" || record?.effect === "dispatched" ? record.effect : "unknown";
      return { duplicate: true as const, status };
    }
    const live = await approvalBinding(tx, hub, devices, principal, c.ticketId, c.runEpoch, privacy);
    if (!live || !matches(c, live.binding)) throw invalid();
    const choiceId = live.binding.allowedChoiceIds[decision === "allow_once" ? 0 : 1]!;
    const action = Object.keys(live.actionMap).find(k => live.actionMap[k] === choiceId);
    if (!action) throw invalid();
    const settled = await hub.actionConfirmations.resolveFromUiSubmitInTx(tx, live.cardId, action, undefined, { dispatchNow: true });
    if (!settled || settled.id !== c.confirmationId || settled.selectedChoiceId !== choiceId || settled.effect !== "dispatched") throw invalid();
    const allowed = decision === "allow_once";
    const card = await hub.uiCards.settleInTx(tx, live.cardId, {
      status: allowed ? "submitted" : "cancelled", resultSummary: allowed ? "已允许一次" : "已拒绝一次",
    });
    const admittedAt = Date.now();
    if (!card || c.expiresAt <= admittedAt || c.generation !== devices.androidApprovalGeneration(principal)
      || c.hubId !== devices.hubId || hub.isHandoverBarrierActive || privacy.isTicketPrivate(c.ticketId)) throw invalid();
    c.receipt = { decision, choiceId, admittedAt };
    return { duplicate: false as const, card, ticketId: c.ticketId, runEpoch: c.runEpoch, choiceId,
      permissionId: live.permissionId, confirmationId: c.confirmationId, fp: live.fp };
  }, BACKGROUND_CONTEXT);
  if (result.duplicate) return { ok: true, status: result.status, deduplicated: true };
  await hub.uiCards.notifyCardChanged(result.card);
  let status: "confirmed" | "unknown" = "confirmed";
  try {
    await hub.respondExternalAgentPermission(result.ticketId, result.permissionId, result.choiceId, result.runEpoch, BACKGROUND_CONTEXT, result.fp);
  } catch {
    status = "unknown"; // No retry. A response may have reached the external client.
  }
  await hub.actionConfirmations.markOutcome(result.confirmationId, status);
  return { ok: true, status };
}
