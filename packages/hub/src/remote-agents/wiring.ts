import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { defineExtension, type Harness } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { AcpMainBrainRelayDispatch } from "../chat-control.js";
import type { KuloConnections } from "../connections.js";
import { compact } from "../core/validation.js";
import { executionRouteCurrent, hasCurrentReceipt, isInternalAssignment, isLegacyExecution } from "../execution-wait-guard.js";
import { incompleteAssignment, receiveMemberReport, type MemberWake } from "../execution-wait.js";
import { dispatchPersonalBridgeSyntheticRequest } from "../http/agent-bridge-routes.js";
import { formatWorkerRelayMessage } from "../prompts/events-and-jobs.js";
import type { KuloProviderManager } from "../providers.js";
import { isWorkerRelayOriginCurrent, workerRelayKey } from "../scheduler-relay.js";
import { readOwnExecutionBrief } from "../scheduler-report.js";
import { workerFollowUpBlock } from "../ticket-handoff.js";
import * as S from "../state.js";
import { cloneDurable, isTicketClosed } from "../ticket-card-view.js";
import * as TD from "../ticket-dispatch.js";
import type { KuloUploadStore } from "../uploads.js";
import { evaluateWorkVerification, workerRelayMember } from "../work-verification.js";
import { RemoteAgentService, type ParkedRemoteSettlementInput } from "./service.js";
import type { RemoteAgentSecretResolver } from "./types.js";

export function createRemoteAgentsExtension() {
  return defineExtension({
    name: "kulo-remote-agents",
  });
}

export interface WireHubRemoteAgentsOptions {
  memberWake: MemberWake;
  harness: Harness;
  stateDir?: string;
  connectionManager: KuloConnections;
  uploads: KuloUploadStore;
  providerManager: KuloProviderManager | null;
  hubId: () => string;
  broadcastTickets: (ctx: Context) => Promise<void>;
  resumeIfNotRecovering: () => void;
  ensureTopicWatchedByConversation: (conversationId: number, ctx: Context) => Promise<void>;
  onAcpMainBrainRelay: (relay: AcpMainBrainRelayDispatch, ctx: Context) => Promise<unknown> | void;
  onTicketSettled?: (ticketId: string) => Promise<void> | void;
  onPersonalBotsChanged?: (accountId?: string) => void;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
}

export function createHubRemoteAgentsService(opts: WireHubRemoteAgentsOptions): RemoteAgentService {
  const redact = (t: string) => opts.connectionManager.redact(t);
  const secrets: RemoteAgentSecretResolver = {
    getVaultSecret: (ref) => opts.connectionManager.localVault?.get(ref) ?? Promise.resolve(undefined),
    resolveProviderApiKey: async (providerIds, expectedOrigin) => {
      if (!opts.providerManager) return undefined;
      for (const pid of providerIds) {
        const key = await opts.providerManager.resolveProbeApiKey(pid, expectedOrigin ?? "");
        if (key) return key;
      }
      return undefined;
    },
    isKnownSecret: (text) => opts.connectionManager.containsKnownSecret(text),
    redact,
  };

  const settleParkedTicket = async (input: ParkedRemoteSettlementInput): Promise<void> => {
    const snap = await opts.harness.snapshot(S.KuloStateDoc, BG);
    const current = snap?.tickets?.[input.taskId];
    if (!current || isTicketClosed(current) || current.externalExecution?.runId !== input.runId || current.runEpoch < input.runEpoch) return;
    // If ticket is still actively running in workerTicketTask, external_wait will settle it via stream delta.
    if (current.status === "running" || current.status === "queued") return;
    if (current.status !== "waiting") return;

    const origin = current.originConversationId && !isInternalAssignment(current)
      ? await opts.harness.conversation(TD.originConvIdOf(current), BG)
      : undefined;
    let acpRelay: AcpMainBrainRelayDispatch | undefined;
    let settled = false;

    await opts.harness.commit(async (tx) => {
      const st = await tx.doc(S.KuloStateDoc);
      const t = st.tickets[input.taskId];
      if (!t || isTicketClosed(t) || t.externalExecution?.runId !== input.runId || t.runEpoch < input.runEpoch || t.status !== "waiting") return;
      if (t.waiting?.reason === "members" || input.state === "ready" && incompleteAssignment(st, t)) return;
      const internal = isInternalAssignment(t);
      if (internal && hasCurrentReceipt(t)) {
        // A bridge may report attention first and then finish that same run.
        // Nothing else may replace an already consumed result.
        if (input.state === "blocked" || t.latestReport?.state !== "blocked" || t.executionRoute?.kind !== "assignment") return;
        delete t.executionRoute.receipt;
      }
      const now = input.at || Date.now();
      const report: P.WorkerReportRecord = compact({
        state: input.state,
        summary: redact(input.summary).slice(0, 4000),
        deliverable: input.deliverable ? redact(input.deliverable) : undefined,
        question: input.state === "blocked" ? redact(input.attention?.detail || input.summary) : undefined,
        options: input.attention?.options,
        attachments: input.attachments,
        at: now,
      });
      t.latestReport = cloneDurable(report);
      t.updatedAt = now;
      if (input.state === "blocked") {
        const detail = input.attention?.actionUrl
          ? `${input.attention.detail}\n\n操作链接：${input.attention.actionUrl}`
          : (input.attention?.detail ?? input.summary);
        t.waiting = compact({
          reason: "user" as const,
          since: now,
          detail: redact(detail),
          options: input.attention?.options?.map((o) => ({ id: o, label: o, value: o })),
        });
      } else {
        S.transitionTicketStatus(t, input.state === "ready" ? "ready" : "failed", now);
        t.waiting = undefined;
        S.releaseSlot(st, t.id);
      }
      settled = true;
      if (internal) {
        t.verification = evaluateWorkVerification({
          ticket: t, report, now, authorizationCurrent: await isWorkerRelayOriginCurrent(tx, t),
          isEvidenceReadable: id => Boolean(opts.uploads.getUpload(id)),
        });
        await receiveMemberReport(tx, st, t, opts.memberWake, now);
        return;
      }
      if (input.state === "blocked") return;
      if (origin && Number(origin.id) === t.originConversationId && await isWorkerRelayOriginCurrent(tx, t)) {
        const key = workerRelayKey(t);
        t.finalRelay = { runEpoch: t.runEpoch, taskId: t.activeTaskId ?? 0, key, state: "submitted" };
        delete t.finalRelayPending;
        const requestId = `kulo:remote-relay:${t.id}:${t.runEpoch}:${key}`;
        const brief = await readOwnExecutionBrief(tx, t, opts.uploads, redact);
        const submitted = await TD.submitOriginEventInTx(tx, origin, {
          content: ({ isAcp }) => formatWorkerRelayMessage({
            ticketId: t.id,
            title: t.title,
            role: t.memberExecution?.name ?? t.role,
            report,
            brief, previewOnly: t.memberExecution?.previewOnly, uncertainReason: t.externalExecution?.uncertainReason,
            cannotResume: workerFollowUpBlock(t) === "settled",
            ownExecution: t.executionRoute?.kind === "own",
            acpMainBrain: isAcp,
          }),
          requestId,
          entryKind: S.WorkerRelayEntry.kind,
          entryData: {
            ...workerRelayMember(t, report, key),
            requestId,
            title: t.title,
            role: t.role,
            state: report.state,
            summary: report.summary,
            deliverable: report.deliverable ?? null,
          },
          eventTools: report.attachments?.length ? ["kulo_inspect_asset", "kulo_publish_asset"] : undefined,
        });
        acpRelay = submitted.acpRelay;
      }
    }, BG);

    if (!settled) return;
    if (input.state !== "blocked") await opts.onTicketSettled?.(input.taskId);
    if (acpRelay) {
      await opts.ensureTopicWatchedByConversation(acpRelay.conversationId, BG).catch(() => {});
      await Promise.resolve(opts.onAcpMainBrainRelay(acpRelay, BG)).catch(() => {});
    }
    opts.resumeIfNotRecovering();
    await opts.broadcastTickets(BG);
  };

  return new RemoteAgentService({
    harness: opts.harness,
    stateDir: opts.stateDir,
    vault: opts.connectionManager.localVault,
    uploads: opts.uploads,
    secrets,
    hubId: opts.hubId,
    rememberSecrets: (vals) => opts.connectionManager.rememberSecrets(vals),
    dispatchBridgeRequest: (req, bridge, oauth, publicBaseUrl) =>
      dispatchPersonalBridgeSyntheticRequest(req, { bridge, oauth, publicBaseUrl: () => publicBaseUrl, redact }),
    onPersonalBotsChanged: opts.onPersonalBotsChanged,
    onParkedSettlement: settleParkedTicket,
    stageRunArtifacts: ({ taskId, runId, runEpoch, kind }, save) => opts.harness.commit(async tx => {
      const st = await tx.doc(S.KuloStateDoc), t = st.tickets[taskId];
      // A parked ticket may advance its epoch while retaining the very same
      // external run. A requeue replaces that run and cannot inherit its files.
      if (!t || !executionRouteCurrent(st, t) || t.externalExecution?.runId !== runId || t.externalExecution.binding.kind !== kind ||
          !(t.status === "running" ? t.runEpoch === runEpoch : t.status === "waiting" && t.runEpoch >= runEpoch)) return [];
      const assets = save();
      if (!assets.length) return [];
      const owner = `remote-agent:${kind}`;
      opts.uploads.bindAttachments(assets, `ticket:${taskId}`, owner);
      opts.uploads.bindAttachments(assets, `conversation:${t.workerConversationId}`, owner);
      if (isLegacyExecution(t) && t.originConversationId !== undefined) opts.uploads.bindAttachments(assets, `conversation:${t.originConversationId}`, owner);
      st.workerArtifacts ??= {};
      const merged = new Map((st.workerArtifacts[taskId] ?? []).map(a => [a.id, a]));
      for (const asset of assets) merged.set(asset.id, cloneDurable(asset));
      st.workerArtifacts[taskId] = [...merged.values()];
      return assets;
    }, BG),
    getTicketSummaryMeta: async (taskId) => {
      const tk = (await opts.harness.snapshot(S.KuloStateDoc, BG))?.tickets?.[taskId];
      if (!tk) return undefined;
      return compact({
        title: tk.title,
        goal: tk.goal,
        scope: tk.scope,
        acceptance: tk.acceptance,
        contextSummary: tk.contextSummary,
      });
    },
    baseFetch: opts.baseFetch,
    allowPrivateNetwork: opts.allowPrivateNetwork,
  });
}
