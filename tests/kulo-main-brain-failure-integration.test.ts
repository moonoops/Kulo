import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { describeKuloError } from "@kulo/protocol";
import { ExternalAgentService, isExternalAgentResponse } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { describeReplyFailure } from "../packages/web/src/kulo-error.js";
import { createFakeAcpPipe, callMcpJsonRpc, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { installMockExternalWorker, mockChatClient, type MockExternalRunHelpers } from "./helpers/mock-external-worker.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const provider = "acp:antigravity" as const;
async function fixture() {
  const { hub } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} } });
  const client = mockChatClient("antigravity");
  client.models[0]!.id = "gemini-4-neon";
  await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, ctx);
  await hub.refreshLiveSettings();
  const assistant = { defaultModel: "", thinkingLevel: "high" as const, mainBrain: {
    provider, clientId: client.id, modelId: "gemini-4-neon", thinkingLevel: "high" as const, posture: "isolated_brain" as const,
  } };
  await hub.collaboration.saveAgent({ ...(await hub.collaboration.listAgents()).find(a => a.id === "kulo")!, assistant });
  return hub;
}

describe("A05: external main chat failure recovery", () => {
  it.each([true, false])("records an actual Env deadline and safely recovers (before prompt = %s)", async beforePrompt => {
    const hub = await fixture();
    const rootDir = useTempDir("kulo-receipt-");
    const projectRegistry = new ProjectDirectoryRegistry({
      deviceId: "local", filePath: path.join(rootDir, "grants.json"), scratchRoot: path.join(rootDir, "scratch"),
    });
    let pending: FakeAcpTurnContext | undefined;
    const pipe = createFakeAcpPipe({ onTurn: turn => { pending = turn; },
      ...(beforePrompt ? { handlers: { initialize: () => undefined } } : {}),
    });
    const tools: string[] = [];
    const service = new ExternalAgentService({
      envId: "local", rootDir, projectRegistry, pipeFactory: pipe.pipeFactory,
      mainBrainToolHandler: async inv => { tools.push(inv.name); return { ok: true }; },
    });
    registerCleanup(() => service.close());
    let launched = 0;
    const mock = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_env, req) => {
      if (req.operation === "run") {
        launched++;
        return service.request({ ...req, timeoutMs: 1500, binding: { ...req.binding, executable: process.execPath } });
      }
      const response = await service.request(req);
      if (response.type === "run" && response.run.state === "uncertain") {
        expect(isExternalAgentResponse(response)).toBe(true);
        expect(response.run).toMatchObject({
          uncertainReason: "timeout", mainBrainFailure: { receipt: beforePrompt ? "not_submitted" : "dispatch_rejected", cause: "timeout" },
        });
      }
      return response;
    });
    registerCleanup(() => mock.mockRestore());
    await hub.sendUserMessage("Synthetic request", { requestId: "local-correction" });
    if (!beforePrompt) {
      const turn = await waitFor(() => pending, 3000);
      const invoke = async (id: number, name: string, args: Record<string, unknown>) => {
        turn.emitTool(name);
        const { body } = await callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!,
          { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
        return body.result;
      };
      await invoke(1, "kulo_skill", { action: "read", id: "interactive-html" });
      const reply = await invoke(2, "kulo_dispatch", { goal: "x".repeat(90_572), inline_wait_ms: 90_000 });
      expect(reply).toMatchObject({ isError: true, structuredContent: { side_effect: false } });
    }
    const view = await waitForTopicSettled(hub, "root", v => !!v.live.runFailure?.noticeId, 6000);
    const failure = view.live.runFailure!;
    expect(failure.reason).toBe(beforePrompt ? "main_brain_launch_timeout" : "main_brain_dispatch_rejected");
    expect(failure.detail).toContain("超时");
    expect(failure.detail).not.toContain("连接中断");
    expect(view.messages.at(-1)?.meta).toMatchObject({ failureReason: failure.reason, timeoutCategory: "total_timeout" });
    expect(view.messages.at(-1)?.text).toContain(beforePrompt ? "尚未发给模型" : "没有开始");
    expect(describeReplyFailure(failure).retryable).toBe(true);
    expect(launched).toBe(1);
    expect(tools).toEqual(beforePrompt ? [] : ["kulo_skill"]);
    mock.mockRestore();
    const retried = installMockExternalWorker(hub, { kind: "antigravity" });
    const retry = { type: "chat.retry" as const, requestId: "recover" };
    await hub.deliverClientMessage(retry);
    await waitForTopicSettled(hub, "root", v => v.messages.some(m => m.role === "assistant"), 4000);
    await hub.deliverClientMessage(retry);
    expect(retried.runs.size).toBe(1);
  });

  it.each([
    ["accepted", "main_brain_dispatched", "后台已接收任务 T-0042"],
    ["published", "main_brain_partial", "已有内容送达"],
    ["lost-receipt", "main_brain_timeout", "结果还未确认"],
    ["disconnect", "main_brain_disconnect", "连接中断"],
  ])("does not retry %s through either the live card or a stale client", async (scenario, reason, message) => {
    const hub = await fixture();
    const calls: MockExternalRunHelpers[] = [];
    installMockExternalWorker(hub, { kind: "antigravity", onRun: h => { calls.push(h); } });
    await hub.sendUserMessage("Synthetic request", { requestId: "external" });
    const { req, run, emitEvent, finish } = await waitFor(() => calls[0], 4000);
    const runner = hub._rt.mainBrain.runner;
    const auth = await runner.authorizeToolCall({
      conversationId: req.mainBrain!.conversationId, turnToken: req.mainBrain!.turnToken,
      runId: req.requestId, runEpoch: req.runEpoch, taskId: req.taskId, envId: req.binding.envId,
    });
    expect(auth).toBeDefined();
    if (scenario === "published") auth!.markAssetPublished?.();
    if (scenario === "accepted") auth!.markBackgroundDispatch?.("T-0042");
    if (scenario === "lost-receipt") emitEvent("tool", "private-argument");
    run.uncertainReason = scenario === "disconnect" ? "disconnect" : "timeout";
    run.mainBrainFailure = { receipt: "unconfirmed", cause: run.uncertainReason };
    finish("uncertain", "private provider details");
    const view = await waitForTopicSettled(hub, "root", v => !!v.live.runFailure?.noticeId);
    const failure = view.live.runFailure!;
    expect(failure.reason).toBe(reason);
    expect(failure.detail).toContain(message);
    expect(view.messages.at(-1)?.text).toContain(message);
    expect(JSON.stringify([failure, view.messages.at(-1)])).not.toContain("private");
    expect(describeKuloError(failure).retryable).toBe(false);
    expect(describeReplyFailure(failure).retryable).toBe(false);
    await expect(hub.deliverClientMessage({ type: "chat.retry", requestId: "unsafe" })).rejects.toMatchObject({ code: "retry_effects_uncertain" });
    expect(calls).toHaveLength(1);
  });
});
