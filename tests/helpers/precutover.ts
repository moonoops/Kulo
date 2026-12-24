import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { KuloHub } from "@kulo/hub";
import * as P from "@kulo/protocol";
import { expect } from "vitest";
import { KuloStateDoc } from "../../packages/hub/src/state.js";
import { KuloSettingsDoc } from "../../packages/hub/src/settings.js";

/** Remote task-only drivers have no verified chat model. They can finish
 * a pre-upgrade ticket but cannot be selected by name for any new work. */
export async function resumePrecutoverRemote(hub: KuloHub, input: Pick<P.TicketRecord, "role"|"commandId"|"title"|"goal"|"scope"> & { attachmentIds?: string[] }) {
  await expect(hub.dispatchTicket(input)).rejects.toMatchObject({ code: "member_unavailable" });
  const { attachmentIds, ...task } = input;
  const id = await hub.harness.commit(async tx => {
    const state = await tx.doc(KuloStateDoc);
    expect(state.commandIndex[input.commandId]).toBeUndefined();
    const role = (await tx.doc(KuloSettingsDoc)).roles[input.role]!;
    if (!role.external || !P.isHubRemoteAgentBinding(role.external)) throw new Error("expected a persisted remote driver");
    const worker = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const id = "T-" + String(state.nextTicketNumber++).padStart(4, "0");
    const now = Date.now() - 1000;
    state.tickets[id] = {
      ...task, id, envId: role.external.envId, status: "waiting", waiting: { reason: "env", since: now },
      workspaceDir: "", runEpoch: 1, createdAt: now, updatedAt: now, readOnly: true, workerConversationId: Number(worker.id),
      externalExecution: { clientId: role.externalClientId, binding: JSON.parse(JSON.stringify(role.external)), instructions: role.prompt, allowSubagents: false, effectiveReadOnly: true },
      originTopicId: "root", originConversationId: Number(hub.rootConversation.id), originProjectId: null,
      ...(attachmentIds && { inputAttachmentIds: attachmentIds }),
    };
    state.commandIndex[input.commandId] = id;
    state.conversationToTicket[String(worker.id)] = id;
    return id;
  }, ctx);
  if (attachmentIds) hub.uploads.bindAttachments(attachmentIds, "ticket:" + id);
  return hub.retryTicket(id, ctx, "retry-" + input.commandId);
}
