import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { sendAndWait, waitForTopicSettled, type HubFixture, type ScriptedModelsHandle } from "./hub-harness.js";

export async function queuedSettingsChange(hub: HubFixture["hub"]) {
  const cid = +hub.rootConversation.id, assistant = hub.settingsAssistant;
  const before = hub.getSettingsView().blocks.executor;
  await assistant.read("workers", cid);
  const request = await assistant.update("executor", '{"maxConcurrentWorkers":5}', "调整并发", "chat-change", cid);
  expect(request.status).toBe("pending");
  const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready" && c.actions.some(a => a.label === "确认修改"))!;
  const queued = { cardId: card.cardId, actionId: card.actions.find(a => a.label === "确认修改")!.id,
    commandId: randomUUID(), revision: card.revision, values: {} };
  const confirmation = await hub.actionConfirmations.getByCardId(queued.cardId);
  expect(confirmation?.status).toBe("pending");
  return {
    cardId: card.cardId,
    decline: () => hub.submitUiAction({ ...queued, commandId: randomUUID(), actionId: card.actions.find(a => a.label === "拒绝")!.id }),
    async verifyExpired(current: typeof hub) {
      const expired = { status: "denied", effect: "failed_pre_dispatch" };
      expect(await current.actionConfirmations.getByCardId(queued.cardId)).toMatchObject(expired);
      expect(await current.actionConfirmations.getById(confirmation!.id)).toMatchObject(expired);
      expect((await current.uiCards.get(queued.cardId))?.status).toBe("cancelled");
      await expect(current.submitUiAction(queued)).rejects.toMatchObject({ status: 409 });
      expect(current.getSettingsView().blocks.executor.value.maxConcurrentWorkers).toBe(before.value.maxConcurrentWorkers);
    },
  };
}

// Capture the control that could still be in another client's offline queue
// when a host restores an older snapshot or a standby takes over.
export async function queuedRecovery(hub: HubFixture["hub"], scripted: ScriptedModelsHandle) {
  scripted.setHandlers({ orchestrator: [fauxAssistantMessage([], { stopReason: "error", errorMessage: "interrupted" })] });
  const { status } = await sendAndWait(hub, "Before the interruption", { requestId: "before-interruption" });
  expect(status).toBe("unanswered");
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.retryable));
  const meta = view.messages.find(m => m.meta?.retryable)!.meta!;
  const retryOf = { sourceMessageId: Number(meta.sourceMessageId), failureTaskId: Number(meta.failureTaskId) };
  const command = { type: "chat.retry" as const, topicId: "root", expectedConversationId: +hub.rootConversation.id };
  return async (restored: HubFixture["hub"]) => {
    expect((await restored.getTopicView("root")).messages.some(m => m.id === retryOf.sourceMessageId)).toBe(true);
    await expect(restored.deliverClientMessage({ ...command, requestId: "offline-target", retryOf }))
      .rejects.toMatchObject({ status: 409 });
    await expect(restored.deliverClientMessage({ ...command, requestId: "offline-legacy" }))
      .rejects.toMatchObject({ status: 409 });
  };
}
