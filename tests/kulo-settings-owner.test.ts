import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KuloHttpError } from "../packages/hub/src/core/errors.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { createHubFixture, sendAndWait } from "./helpers/hub-harness.js";
import { connectHubWs } from "./helpers/net-ws-harness.js";
import { useTempDir } from "./helpers/temp-env.js";

const owner = vi.hoisted(() => vi.fn(async (_review: { diff: string; scope: { operation: string } }, _signal: AbortSignal) => false));
vi.mock("../packages/hub/src/customization-owner.js", () => ({ desktopReviewOwner: () => owner }));

async function setup() {
  const dataDir = useTempDir(), trustedRoot = join(dataDir, "shell");
  const { hub, startHttpServer } = await createHubFixture({
    orchestrator: () => "可以接着聊",
    config: { customization: { dataDir, trustedRoot, appRoot: join(dataDir, "candidate"), nodePath: join(dataDir, "node") } },
  });
  const sa = hub.settingsAssistant, cid = Number(hub.rootConversation.id);
  const submit = async () => {
    const card = (await hub.uiCards.snapshot(cid)).find(c => c.status === "ready")!;
    return { cardId: card.cardId, actionId: card.actions[0]!.id, revision: card.revision, values: {}, commandId: "submit-" + card.cardId };
  };
  return { hub, sa, cid, submit, startHttpServer };
}

describe("agent settings on a managed desktop", () => {
  beforeEach(() => { owner.mockReset(); });
  it("treats the main chat click as a request and keeps the native refusal on replay", async () => {
    const { hub, sa, cid, submit } = await setup();
    const before = hub.getSettingsView().blocks.model;
    await sa.read("models", cid);
    await sa.update("model", '{"defaultModel":""}', "替模型声称已经同意", "model-change", cid);
    const command = await submit();
    expect(owner).not.toHaveBeenCalled();
    const receipt = await hub.submitUiAction(command);
    expect(hub.getSettingsView().blocks.model).toEqual(before);
    expect(receipt.status).toBe("cancelled");
    expect((await hub.actionConfirmations.getByCardId(command.cardId))?.status).toBe("denied");
    expect(owner.mock.calls[0]![0].diff).toContain("默认模型");
    expect(owner.mock.calls[0]![0].diff).not.toContain("替模型声称已经同意");
    owner.mockResolvedValue(true);
    await hub.submitUiAction(command);
    expect(owner).toHaveBeenCalledOnce();
    expect(hub.getSettingsView().blocks.model).toEqual(before);
  });

  it("does not hold the Hub while waiting or overwrite a manual save made during review", async () => {
    const { hub, sa, cid, submit } = await setup();
    const before = hub.getSettingsView().blocks.executor;
    await sa.read("workers", cid);
    await sa.update("executor", '{"paused":true}', "", "pause", cid);
    const command = await submit();
    owner.mockImplementationOnce(async () => {
      expect((await sendAndWait(hub, "还在吗")).status).toBe("done");
      await hub.updateSettingsBlock("executor", before.revision, { ...before.value, watchdogMinutes: 20 });
      return true;
    });
    await expect(hub.submitUiAction(command)).rejects.toThrow(/设置已发生变化/);
    await expect(hub.submitUiAction(command)).rejects.toThrow(/设置已发生变化/);
    expect(owner).toHaveBeenCalledOnce();
    expect(hub.getSettingsView().blocks.executor).toMatchObject({ revision: before.revision + 1, value: { watchdogMinutes: 20, paused: false } });
  });

  it("can explain a failed review only in the original conversation without returning the proposed values", async () => {
    const { hub, sa, cid, submit } = await setup();
    await sa.read("identity", cid);
    await sa.update("presentation", '{"agentName":"fixture-only"}', "", "rename", cid);
    const card = await submit();
    owner.mockRejectedValueOnce(new KuloHttpError(403, "settings_owner_unavailable", "本机核对不可用，未更改设置。"));
    await expect(hub.submitUiAction(card)).rejects.toMatchObject({ code: "settings_owner_unavailable" });
    expect(await sa.readAction("rename", cid)).toEqual({ status: "pending", error: "本机核对不可用，未更改设置。" });
    await expect(sa.readAction("rename", cid + 9000)).rejects.toThrow();
    owner.mockResolvedValueOnce(true);
    await hub.submitUiAction({ ...card, commandId: "later-click" });
    expect(await sa.readAction("rename", cid)).toEqual({ status: "applied" });
    expect(hub.getSettingsView().blocks.presentation.value.agentName).toBe("fixture-only");
  });

  it("coalesces concurrent approvals and applies the reviewed change once", async () => {
    const { hub, sa, cid, submit } = await setup();
    const before = hub.getSettingsView().blocks.executor;
    await sa.read("workers", cid);
    await sa.update("executor", '{"paused":true}', "", "pause", cid);
    const command = await submit();
    owner.mockImplementation(async () => { await new Promise(resolve => setTimeout(resolve, 50)); return true; });
    const results = await Promise.allSettled([hub.submitUiAction(command), hub.submitUiAction({ ...command, commandId: "second" })]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(owner).toHaveBeenCalledOnce();
    expect(hub.getSettingsView().blocks.executor).toMatchObject({ revision: before.revision + 1, value: { paused: true } });
  });

  it("checks the original settings client for both a change and its undo", async () => {
    const { hub, sa } = await setup();
    const ctx = { module: "workers", hasUnsavedChanges: false, appearance: "light", clientId: "editor" } as const;
    await sa.send("先看一下配置", ctx, "setup");
    await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
    const before = hub.getSettingsView().blocks.executor;
    const propose = async (id: string) => {
      await sa.read("workers");
      return sa.update("executor", '{"paused":true}', "", id);
    };
    const first = await propose("first");
    await expect(sa.decide(first.id, "confirm", "wrong")).rejects.toThrow();
    expect(owner).not.toHaveBeenCalled();
    await sa.decide(first.id, "confirm", ctx.clientId);
    expect(hub.getSettingsView().blocks.executor).toEqual(before);
    expect((await hub.harness.snapshot(SettingsAssistantDoc, BG))!.actions.find(a => a.view.id === first.id)?.view.status).toBe("rejected");
    const second = await propose("second");
    owner.mockResolvedValueOnce(true);
    await sa.decide(second.id, "confirm", ctx.clientId);
    await sa.decide(second.id, "undo", ctx.clientId);
    expect(hub.getSettingsView().blocks.executor.value.paused).toBe(true);
    owner.mockResolvedValueOnce(true);
    await sa.decide(second.id, "undo", ctx.clientId);
    expect(hub.getSettingsView().blocks.executor.value).toEqual(before.value);
    expect(owner.mock.calls.map(([r]) => r.scope.operation)).toEqual(["settings_apply", "settings_apply", "settings_undo", "settings_undo"]);
  });
});

it("does not acknowledge a cancelled device change as permission for the client to continue", async () => {
  owner.mockReset();
  const { sa, startHttpServer } = await setup();
  const { server } = await startHttpServer();
  const ws = await connectHubWs(server.clientWsUrl);
  await ws.waitType("hub.snapshot");
  const ctx = { module: "machines", hasUnsavedChanges: false, appearance: "light", clientId: "device" } as const;
  ws.send({ type: "settings.assistant.subscribe", context: ctx, requestId: "subscribe" });
  await ws.waitType("hub.ack", m => m.requestId === "subscribe");
  ws.send({ type: "settings.assistant.send", context: ctx, content: "查看设备", expectedTopicId: null, requestId: "device" });
  await ws.waitType("hub.ack", m => m.requestId === "device");
  await vi.waitFor(async () => expect((await sa.getSnapshot()).live.busy).toBe(false));
  const action = await sa.proposeDeviceOperation({
    commandId: "disconnect", title: "断开当前主机", changes: ["恢复独立运行"],
    description: "确认后会断开连接", operation: { kind: "device-leave" }, clientOperation: "leave-device",
  });
  for (const requestId of ["first", "replayed"]) {
    ws.send({ type: "settings.assistant.action", actionId: action.id, decision: "confirm",
      clientId: ctx.clientId, expectedTopicId: (await sa.getSnapshot()).topicId, requestId });
    const reply = await ws.waitForJson(m => (m.type === "hub.ack" || m.type === "hub.error") && m.requestId === requestId);
    expect(reply).toMatchObject({ type: "hub.error", retryable: false, code: "settings_owner_cancelled" });
  }
  expect(owner).toHaveBeenCalledOnce();
  expect((await sa.getSnapshot()).actions.find(a => a.id === action.id)?.status).toBe("rejected");
});
