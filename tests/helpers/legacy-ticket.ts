import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { EntryId } from "@earendil-works/pi-durable";
import type * as P from "@kulo/protocol";
import { expect } from "vitest";
import { capturedAgentIntent } from "../../packages/hub/src/agent-routing.js";
import { asRecord, compact } from "../../packages/hub/src/core/validation.js";
import { KuloProjectsDoc } from "../../packages/hub/src/projects.js";
import { KuloSettingsDoc } from "../../packages/hub/src/settings.js";
import { KuloStateDoc } from "../../packages/hub/src/state.js";
import { captureDelegation } from "../../packages/hub/src/ticket-delegation.js";
import { setTicketExecModeInTx, spawnWorkerTaskInTx, type DispatchTicketInput } from "../../packages/hub/src/ticket-dispatch.js";
import { freezeTicketAcceptance } from "../../packages/hub/src/work-verification.js";
import { resolveWorkspaceExecutor } from "../../packages/hub/src/workspace-executor.js";
import { workspaceTopic } from "../../packages/hub/src/workspace-topic.js";
import type { HubFixture } from "./hub-harness.js";

// Restore a pre-upgrade assignment with its original source and authorization.
// All work after admission uses the Hub's real task, relay and review pipeline.
export async function restoreLegacyTicket(fx: HubFixture, p: DispatchTicketInput) {
  const hub = fx.hub, cid = p.originConversationId ?? +hub.rootConversation.id;
  const id = await hub.harness.commit(async tx => {
    const st = await tx.doc(KuloStateDoc), cfg = await tx.doc(KuloSettingsDoc);
    const entryId = p.originTurn!.inputEntryIds[0]!;
    const input = (await tx.entry(entryId as EntryId))!;
    const data = asRecord(input.data)!;
    expect(input.kind).toBe("kulo.user");
    expect(Number(input.conversationId)).toBe(cid);
    expect(p.originTurn!.conversationId).toBe(cid);
    const topic = workspaceTopic(st, cid)!;
    expect(topic.conversationId).toBe(cid);
    const intent = capturedAgentIntent(data.agentDispatchIntent);
    const {memberExecution, externalBinding, routing} = resolveWorkspaceExecutor(st, cid, cfg, p,
      { entryId, input, intent, continuing: false }, false, String(data.text));
    const id = "T-" + String(st.nextTicketNumber++).padStart(4, "0");
    const worker = await tx.createConversation({ownership: {kind: "ownerless"}});
    const project = p.projectId && (await tx.doc(KuloProjectsDoc)).projects[p.projectId] || undefined;
    const mb = memberExecution.assistant.mainBrain, now = Date.now();
    const t: P.TicketRecord = compact({
      id, commandId: p.commandId, title: p.title, goal: p.goal, scope: p.scope, role: memberExecution.memberId,
      originConversationId: cid, originTopicId: topic.id, originProjectId: topic.projectId ?? null,
      agentAssignment: {agentId: memberExecution.memberId, source: routing.source, sourceEntryId: entryId},
      executionVersion: "member-v1" as const, memberExecution, workerConversationId: +worker.id,
      externalExecution: externalBinding && mb ? {clientId: mb.clientId, binding: externalBinding, modelId: mb.modelId,
        configuredModelId: mb.modelId, instructions: memberExecution.instructions, allowSubagents: false} : undefined,
      envId: "local", executionDomain: "computer" as const, readOnly: routing.readOnly, deliveryClaim: "escalated" as const,
      projectId: project?.id, directoryId: project?.directoryId, grantRevision: project?.grantRevision, projectRevision: project?.revision,
      workspaceEpoch: project ? project.workspaceEpoch ?? 0 : undefined,
      workspaceStaging: project ? {mode: "staged" as const} : undefined,
      workspaceDir: project?.workspaceDir ?? fx.localEnvRoot + "/table/" + id, scratchDir: fx.localEnvRoot + "/scratch/" + id,
      createdAt: now, updatedAt: now, queuedAt: now, status: "queued" as const, runEpoch: 1,
    });
    freezeTicketAcceptance(t);
    await captureDelegation(tx, t, p.commandId);
    t.activeTaskId = await spawnWorkerTaskInTx(tx, hub._rt.ext.workerTicketTask, t, {runEpoch: 1, promptOverride: null});
    st.tickets[id] = t;
    st.commandIndex[p.commandId] = id;
    st.conversationToTicket[worker.id] = id;
    setTicketExecModeInTx(st, id, 1, "sandboxed");
    return id;
  }, BG);
  hub.harness.resume();
  return {id, task_id: id};
}
