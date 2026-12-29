import { expect, it, vi } from "vitest";
import { KULO_VERSION, type HubToClientMessage } from "@kulo/protocol";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createHubFixture, sendAndWait, toolTurn, waitForTopicSettled, type HubFixture } from "./helpers/hub-harness.js";
import { readConversationFact } from "../packages/hub/src/conversation-facts.js";
import { readDesktopRootDelivery } from "../packages/hub/src/desktop-root-delivery.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc, markSourceRevoked } from "../packages/hub/src/summary-source-doc.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";

const failure = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "403: provider private error" });
async function interrupted(hub: HubFixture["hub"]) {
  await sendAndWait(hub, "First: compare dates", { requestId: "initial" });
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.meta?.failureTaskId), 4000);
  const meta = view.messages.find(m => m.meta?.failureTaskId)!.meta!;
  return {
    meta,
    cmd: { type: "chat.retry" as const, requestId: "resume-one", topicId: "root", expectedConversationId: +hub.rootConversation.id,
      retryOf: { sourceMessageId: Number(meta.sourceMessageId), failureTaskId: Number(meta.failureTaskId) } },
  };
}

it("selects the interrupted question after another answer, honors later context, and deduplicates across devices", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure(), "Later answer", "Resumed answer"] });
  const { cmd, meta } = await interrupted(hub);
  expect(meta.retryable).toBe(true);
  await sendAndWait(hub, "Second: only weekdays matter", { requestId: "later" });
  await hub.rootConversation.waitForIdle(ctx);
  const ordinary = vi.fn(), retry = vi.fn(), stop = new AbortController();
  await readDesktopRootDelivery(hub, stop.signal, ordinary, retry);
  await Promise.all([
    hub.deliverClientMessage(cmd, "device-a", ctx),
    hub.deliverClientMessage({ ...cmd, requestId: "resume-two" }, "device-b", ctx),
  ]);
  await hub.rootConversation.waitForIdle(ctx);
  await hub.deliverClientMessage(cmd, "device-a", ctx);
  expect(scripted!.calls).toHaveLength(3);
  const prompt = JSON.stringify(scripted!.calls.at(-1)!.ctx.messages);
  expect(prompt).toContain("KULO_RETRY_CONTEXT");
  expect(prompt).toContain("First: compare dates");
  expect(prompt).toContain("Second: only weekdays matter");
  expect(prompt).not.toContain("provider private error");
  const view = await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.text === "Resumed answer"), 4000);
  await vi.waitFor(() => expect(retry).toHaveBeenCalledWith({ status: "published", publicationCount: 1 }));
  stop.abort();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(ordinary).not.toHaveBeenCalled();
  expect(view.messages.find(m => m.text === "Resumed answer")).toMatchObject({
    workspaceSourceMessageId: cmd.retryOf.sourceMessageId,
    replyTo: { messageId: cmd.retryOf.sourceMessageId, role: "user", text: "First: compare dates" },
  });
  expect(view.messages.filter(m => m.role === "user").map(m => m.text)).toEqual(["First: compare dates", "Second: only weekdays matter"]);
  expect(view.messages.some(m => m.meta?.retryable)).toBe(false);
  const fact = await hub.harness.commit(tx => readConversationFact(tx, cmd.expectedConversationId, cmd.retryOf.sourceMessageId), ctx);
  expect(fact).toMatchObject({ status: "published", attempts: [
    { status: "failed", publications: [] }, { status: "published", publications: [{ entryId: view.messages.find(m => m.text === "Resumed answer")!.id }] },
  ] });
});

it("will not recover an unknown task, stale conversation, changed authority, a stop or a restored instance", async () => {
  for (const scenario of ["task", "conversation", "authority", "revoked", "abort", "restored"] as const) {
    const { hub, scripted } = await createHubFixture({ orchestrator: [failure(), "Should not execute"] });
    const { cmd } = await interrupted(hub);
    if (scenario === "task") cmd.retryOf.failureTaskId++;
    if (scenario === "conversation") cmd.expectedConversationId++;
    if (scenario === "authority") await hub.harness.commit(async tx => {
      const t = (await tx.doc(KuloStateDoc)).topics!.root!;
      t.assistantRevision = (t.assistantRevision ?? 0) + 1;
    }, ctx);
    if (scenario === "revoked") await hub.harness.commit(async tx => markSourceRevoked(await tx.doc(BuiltinMemoryDoc)), ctx);
    if (scenario === "abort") await hub.deliverClientMessage({ type: "chat.abort", requestId: "stop-old" });
    if (scenario === "restored") await hub._rt.chat.inputWindow.recover(true);
    await expect(hub.deliverClientMessage(cmd)).rejects.toMatchObject({ status: 409 });
    expect(scripted!.calls).toHaveLength(1);
  }
});

it("keeps the original claim over a normal restart and never replays an acknowledged recovery", async () => {
  const first = await createHubFixture({ orchestrator: [failure()] });
  const { cmd } = await interrupted(first.hub);
  const { stateDir, identityDir, localEnvRoot } = first;
  const config = { stateDir, identityDir, localEnvRoot };
  await first.close();
  const second = await createHubFixture({ config, orchestrator: ["First and only recovery."] });
  await second.hub.deliverClientMessage(cmd);
  await second.hub.rootConversation.waitForIdle(ctx);
  expect(second.scripted!.calls).toHaveLength(1);
  await second.close();
  const third = await createHubFixture({ config, orchestrator: ["Must not run"] });
  expect(await third.hub.deliverClientMessage(cmd)).toMatchObject({ deduplicated: true });
  await third.hub.deliverClientMessage({ ...cmd, requestId: "other-device" }, "device-b");
  await third.hub.rootConversation.waitForIdle(ctx);
  expect(third.scripted!.calls).toHaveLength(0);
});

it("refuses an unresolved operation and never trusts a client-supplied task id as permission", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [
    toolTurn("write", { path: "result.txt", content: "test" }), failure(), "Should not execute",
  ] });
  const { cmd, meta } = await interrupted(hub);
  expect(meta.retryable).not.toBe(true);
  await expect(hub.deliverClientMessage(cmd)).rejects.toMatchObject({ code: "retry_effects_uncertain" });
  expect(scripted!.calls).toHaveLength(2);
});

it.each(["restored", "write", "stopped"] as const)("cannot bypass the original recovery proof with a legacy retry after %s", async scenario => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [
    ...(scenario === "write" ? [toolTurn("write", { path: "result.txt", content: "once" })] : []),
    failure(), "Must not start",
  ] });
  const { cmd } = await interrupted(hub);
  if (scenario === "restored") await hub._rt.chat.inputWindow.recover(true);
  if (scenario === "stopped") await hub.deliverClientMessage({ type: "chat.abort", requestId: "stop" });
  const calls = scripted!.calls.length;
  await expect(hub.deliverClientMessage({ type: "chat.retry", requestId: "legacy-retry",
    expectedConversationId: cmd.expectedConversationId })).rejects.toMatchObject({ status: 409 });
  await expect(hub.retryTurn("root", "manual-retry")).rejects.toMatchObject({ status: 409 });
  await hub.rootConversation.waitForIdle(ctx);
  expect(scripted!.calls).toHaveLength(calls);
});

it("requires an identifiable request for a legacy failure and accepts one safe retry", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure(), "Safe answer"] });
  const { cmd } = await interrupted(hub);
  const latest = { type: "chat.retry" as const, expectedConversationId: cmd.expectedConversationId };
  await expect(hub.deliverClientMessage(latest)).rejects.toMatchObject({ code: "retry_target_changed" });
  const retry = { ...latest, requestId: "legacy-retry" };
  await hub.deliverClientMessage(retry);
  await hub.rootConversation.waitForIdle(ctx);
  await hub.deliverClientMessage(retry);
  expect(scripted!.calls).toHaveLength(2);
  const answer = (await hub.getTopicView("root")).messages.find(m => m.text === "Safe answer");
  expect(answer?.replyTo?.messageId).toBe(cmd.retryOf.sourceMessageId);
});

it("refuses to import another question via a later quote when resuming", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure(), "Other answer", "Understood", "Must not run"] });
  const { cmd } = await interrupted(hub);
  await sendAndWait(hub, "Other subject");
  const other = (await waitForTopicSettled(hub)).messages.find(m => m.text === "Other subject")!;
  await sendAndWait(hub, "Include this as well", { replyTo: { messageId: other.id, role: "user", text: other.text } });
  await hub.rootConversation.waitForIdle(ctx);
  await expect(hub.deliverClientMessage(cmd)).rejects.toMatchObject({ code: "retry_effects_uncertain" });
  expect(scripted!.calls).toHaveLength(3);
});

it("accepts an empty formal answer after a read, and correlates the retry with the original input", async () => {
  const { hub, scripted, server, api } = await createHubFixture({ http: true, orchestrator: [
    toolTurn("kulo_status", { action: "members" }), fauxAssistantMessage([], { stopReason: "stop" }), "Only now visible.",
  ] });
  const { cmd, meta } = await interrupted(hub);
  expect(meta).toMatchObject({ retryable: true, failureStage: "publication", hubVersion: KULO_VERSION });
  const ws = await connectHubWs(server!.clientWsUrl);
  try {
    const snap = await ws.waitForJson<Extract<HubToClientMessage, { type: "hub.snapshot" }>>(m => m.type === "hub.snapshot");
    expect(snap.capabilities).toContain("targeted-retry-v1");
    ws.send(cmd);
    await ws.waitForJson(m => m.type === "hub.ack" && m.requestId === cmd.requestId, { timeoutMs: 4000 });
    await hub.rootConversation.waitForIdle(ctx);
    const post = (fields: object) => api!.post("/api/topics/root/retry", fields);
    expect((await post({ requestId: "same-target", retryOf: cmd.retryOf, expectedConversationId: cmd.expectedConversationId })).status).toBe(200);
    expect((await post({ requestId: "missing-conv", retryOf: cmd.retryOf })).status).toBe(400);
    expect((await post({ requestId: "malformed", retryOf: {}, expectedConversationId: cmd.expectedConversationId })).status).toBe(400);
    const fact = await hub.harness.commit(tx => readConversationFact(tx, cmd.expectedConversationId, cmd.retryOf.sourceMessageId), ctx);
    expect(fact).toMatchObject({ status: "published", attempts: [
      { toolCount: 1, publications: [] }, { status: "published", toolCount: 0, publications: [{ kind: "text" }] },
    ] });
    expect(scripted!.calls).toHaveLength(3);
  } finally { await ws.close(); }
});

it("rechecks a committed effect before admitting an otherwise recoverable interrupted question", async () => {
  const { hub, scripted } = await createHubFixture({ enableLocalEnv: true, orchestrator: [
    failure(), toolTurn("write", { path: "result.txt", content: "already saved" }), "Saved", "Should not execute",
  ] });
  const { cmd, meta } = await interrupted(hub);
  expect(meta.retryable).toBe(true);
  await sendAndWait(hub, "Save the file result.txt", { requestId: "already-saved" });
  await hub.rootConversation.waitForIdle(ctx);
  await expect(hub.deliverClientMessage(cmd)).rejects.toMatchObject({ code: "retry_effects_uncertain" });
  expect(scripted!.calls).toHaveLength(3);
  expect(scripted!.calls.at(-1)?.ctx.messages).toEqual(expect.arrayContaining([expect.objectContaining({
    role: "toolResult", toolName: "write", isError: false,
  })]));
});

it("requires the new failure task after the selected retry also fails", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure(), "New details", failure(), "Recovered."] });
  const { cmd } = await interrupted(hub);
  await sendAndWait(hub, "Keep the original time zone.", { requestId: "details" });
  await hub.rootConversation.waitForIdle(ctx);
  await hub.deliverClientMessage(cmd);
  const view = await waitForTopicSettled(hub, "root", v => v.messages.filter(m => m.meta?.failureTaskId).length === 2, 4000);
  const notes = view.messages.filter(m => m.meta?.failureTaskId);
  const latest = notes[1]!.meta!;
  expect(notes[0]!.meta?.retryable).toBeUndefined();
  expect(latest).toMatchObject({ sourceMessageId: cmd.retryOf.sourceMessageId, retryable: true });
  expect(latest.failureTaskId).not.toBe(cmd.retryOf.failureTaskId);
  await hub.deliverClientMessage({ ...cmd, requestId: "old-again" });
  expect(scripted!.calls).toHaveLength(3);
  await hub.deliverClientMessage({ ...cmd, requestId: "next", retryOf: { ...cmd.retryOf, failureTaskId: Number(latest.failureTaskId) } });
  await hub.rootConversation.waitForIdle(ctx);
  expect(scripted!.calls).toHaveLength(4);
  const fact = await hub.harness.commit(tx => readConversationFact(tx, cmd.expectedConversationId, cmd.retryOf.sourceMessageId), ctx);
  expect(fact?.attempts.map(a => a.status)).toEqual(["failed", "failed", "published"]);
});

it("does not restart the newer answer when an older client omits a historical target", async () => {
  const { hub, scripted } = await createHubFixture({ orchestrator: [failure(), "Later answer", "Must not run"] });
  const { cmd } = await interrupted(hub);
  await sendAndWait(hub, "A different question", { requestId: "later" });
  await hub.rootConversation.waitForIdle(ctx);
  await hub.deliverClientMessage({ type: "chat.retry", requestId: "old-client", expectedConversationId: cmd.expectedConversationId });
  await hub.rootConversation.waitForIdle(ctx);
  expect(scripted!.calls).toHaveLength(2);
});
