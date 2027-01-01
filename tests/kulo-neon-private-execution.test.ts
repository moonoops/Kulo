import { realpathSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { EnvManager } from "@kulo/env";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { expect, it, vi } from "vitest";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { mockArtifactDevice, previewJpeg } from "./helpers/artifact-preview.js";
import { createHubFixture, waitForTopicSettled } from "./helpers/hub-harness.js";
import { mockChatClient } from "./helpers/mock-external-worker.js";
import { registerCleanup, waitFor } from "./helpers/temp-env.js";

const request = "来！画一个鹈鹕骑自行车的html动画";
const modelId = "gemini-4-neon";
const thinkingLevel = "xhigh";
const name = "pelican.html";
const html = "<!doctype html><meta charset=utf-8><title>鹈鹕骑自行车</title><p>Neon 测试成品</p>";

async function call(turn: FakeAcpTurnContext, method: string, args: Record<string, unknown>, rpcId = 1, expectImage = false) {
  turn.emitTool(method);
  const { status, body } = await callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, {
    jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name: method, arguments: args },
  });
  expect(status).toBe(200);
  expect(body.error).toBeUndefined();
  const result = body.result as { content: Array<{ type: string; text: string; data?: string }>; isError?: boolean };
  expect(result.isError, result.content[0]!.text).not.toBe(true);
  expect(result.content.filter(c => c.type === "image").map(c => c.data)).toEqual(expectImage ? [previewJpeg] : []);
  return JSON.parse(result.content[0]!.text);
}

it.each(["file", "blocked", "preview", "preview_text", "preview_offline", "explicit"])("I07: returns an ACP member’s own %s result to its original Neon private chat", async outcome => {
  const main = vi.spyOn(EnvManager.prototype, "setMainBrainToolHandler");
  const worker = vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler");
  const { hub, localEnvRoot, scripted } = await createHubFixture({ enableLocalEnv: true, config: { roles: {}, externalClients: {} } });
  const enabled = outcome.startsWith("preview"), images = enabled && outcome !== "preview_text";
  const offline = outcome === "preview_offline";
  const render = mockArtifactDevice(hub, enabled);
  const mainBrainToolHandler = main.mock.calls.find(([handler]) => handler)?.[0]!;
  const toolHandler = worker.mock.calls.find(([handler]) => handler)?.[0]!;
  main.mockRestore();
  worker.mockRestore();
  const turns: FakeAcpTurnContext[] = [];
  const requests: Extract<ExternalAgentRequest, { operation: "run" }>[] = [];
  const pipe = createFakeAcpPipe({
    configOptions: [
      { id: "model", category: "model", type: "select", currentValue: modelId, options: [{ value: modelId, name: "Gemini 4 Neon" }] },
      { id: "thought_level", category: "thought_level", type: "select", currentValue: thinkingLevel,
        options: [{ value: thinkingLevel, name: "XHigh" }] },
    ],
    onTurn: turn => { turns.push(turn); },
  });
  const service = new ExternalAgentService({
    envId: "local", rootDir: localEnvRoot, pipeFactory: pipe.pipeFactory, mainBrainToolHandler,
    toolHandler: async inv => {
      if (offline && inv.name === "kulo_task_report") throw new Error("Hub disconnected");
      return toolHandler(inv);
    },
    projectRegistry: new ProjectDirectoryRegistry({
      deviceId: "local", filePath: join(localEnvRoot, ".kulo-env/grants.json"), scratchRoot: join(localEnvRoot, "scratch"),
    }),
  });
  registerCleanup(() => service.close());
  const mock = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_env, req, signal) => {
    if (req.operation === "run") requests.push(req);
    if (!["run", "inspect", "prewarm", "close", "cancel", "read_report_file"].includes(req.operation)) throw new Error("Unexpected " + req.operation);
    return service.request(req, signal);
  });
  registerCleanup(() => mock.mockRestore());
  const client = mockChatClient("antigravity");
  if (outcome === "preview_text") client.capabilityHints = { imageInput: false };
  client.models[0]!.id = modelId;
  client.models[0]!.efforts = [thinkingLevel];
  await hub.harness.commit(async tx => { (await tx.doc(KuloSettingsDoc)).externalClients = { [client.id]: client }; }, BG);
  await hub.refreshLiveSettings();
  const neon = await hub.collaboration.saveAgent({
    name: "Neon", instructions: "制作独立 HTML", memory: "",
    assistant: { defaultModel: "", thinkingLevel, mainBrain: {
      provider: "acp:antigravity", clientId: client.id, modelId, thinkingLevel, posture: "isolated_brain",
    } },
  });
  const topicId = neon.topicId;
  const jobs = async () => Object.values((await hub.harness.snapshot(KuloStateDoc, BG))!.tickets);
  const next = (index: number) => waitFor(() => turns[index], {
    timeoutMs: 4500, label: "Neon turn " + index,
    diagnose: async () => ({
      runs: requests.map(r => [r.taskId, r.modelId, r.thinkingLevel]),
      jobs: (await jobs()).map(t => [t.status, t.latestReport?.summary, t.finalRelay?.state]),
      failure: (await hub.getTopicView(topicId, BG)).live.runFailure?.reason,
    }),
  });

  await hub.sendUserMessage(request, { topicId, requestId: "neon-own-animation" }, BG);
  const first = await next(0);
  expect(first.promptText).toContain(request);
  const sent = await call(first, "kulo_dispatch", { inline_wait_ms: 0 });
  expect(sent.background_running).toBe(true);
  const replay = await call(first, "kulo_dispatch", {}, 2);
  expect(replay.task_id).toBe(sent.task_id);
  first.emitText("已经开始制作。");
  first.finish();
  const execution = await next(1);
  expect(execution.sessionId).not.toBe(first.sessionId);
  expect(execution.promptText).toContain(request);
  expect(requests[1]!.taskId).toBe(sent.task_id);
  expect(requests[1]!.mainBrain).toBeUndefined();
  expect(requests[0]!.enabledMcpTools ?? []).not.toContain("kulo_artifact");
  expect((requests[1]!.enabledMcpTools ?? []).includes("kulo_artifact")).toBe(enabled);
  expect(requests[1]!.enabledMcpTools ?? []).not.toContain("kulo_work");
  const [ticket] = await jobs();
  expect(ticket?.executionRoute).toMatchObject({ kind: "own", version: 1 });
  expect(ticket?.memberExecution).toMatchObject({ memberId: neon.id, mode: "self" });
  await waitForTopicSettled(hub, topicId, v => v.messages.some(m => m.text === "已经开始制作。"));
  const cwd = realpathSync(requests[1]!.cwd);
  expect(cwd.startsWith(realpathSync(localEnvRoot) + sep)).toBe(true);
  if (outcome === "blocked") {
    const blocked = await call(execution, "kulo_task_report", {
      state: "blocked", summary: "缺少确认", question: "需要继续检查吗？",
    });
    expect(blocked.recorded).toBe(true);
    // Real ACP clients may take seconds to close a turn after a terminal report.
    await hub._rt.ticketReconciler.queueWaitReconcile();
    expect((await jobs())[0]?.runEpoch).toBe(1);
    execution.emitText("等待补充。");
    execution.finish();
    const relay = await next(2);
    expect(relay.promptText).toContain("需要继续检查吗");
    relay.emitText("刚才的动画还需要你确认。");
    relay.finish();
    await waitForTopicSettled(hub, topicId, v => v.messages.some(m => m.text.includes("动画还需要你确认")));
    expect((await jobs())[0]?.finalRelay?.state).toBe("submitted");
    expect((await hub.getTopicView("root", BG)).messages).toHaveLength(0);
    return;
  }
  writeFileSync(join(cwd, name), html);
  if (enabled) {
    const preview = await call(execution, "kulo_artifact", { action: "preview", path: name, widths: [360] }, 3, images);
    expect(preview).toMatchObject({ views: [{ width: 360, contentWidth: 391, overflow: true, pageErrors: 1 }] });
    if (images) expect(preview.imageWidths).toEqual([360]);
    else {
      expect(preview).not.toHaveProperty("imageWidths");
      expect(preview).toMatchObject({ contentProvided: false, note: expect.stringContaining("没有提供截图") });
    }
    expect(render).toHaveBeenCalledOnce();
    expect(render.mock.calls[0]![1]).toEqual({ html, motion: false, widths: [360], images });
  }
  const limitation = "已核对 3 页和来源 [A]。实体设备未测。Not tested on a physical device.";
  const explicit = outcome === "explicit";
  const report = await call(execution, "kulo_task_report", {
    state: "ready", summary: "单文件 HTML 已就绪", files: [{ path: name }],
    ...(explicit ? { deliverable: limitation } : {}),
  });
  expect(report.recorded).toBe(true);
  if (offline) expect(report.queuedOffline).toBe(true);
  else expect(report.stagedAssets).toHaveLength(1);
  execution.emitText(explicit ? "退出阶段的无关文本" : limitation);
  execution.finish();

  const relay = await next(2);
  expect((await jobs())[0]!.latestReport).toMatchObject({ summary: "单文件 HTML 已就绪", deliverable: limitation });
  expect(relay.promptText).toContain(limitation);
  expect(relay.promptText).not.toContain("退出阶段的无关文本");
  const asset = (await jobs())[0]!.latestReport!.attachments![0]!;
  expect(asset.name).toBe(name);
  expect(relay.promptText).toContain(asset.id);
  expect(relay.promptText.includes("391px")).toBe(enabled);
  expect(relay.promptText).not.toContain(previewJpeg);
  expect(relay.promptText).not.toContain("Neon 测试成品");
  expect(requests[2]!.enabledMcpTools ?? []).not.toContain("kulo_artifact");
  expect(render).toHaveBeenCalledTimes(enabled ? 1 : 0);
  expect(requests[2]!.mainBrain!.conversationId).toBe(requests[0]!.mainBrain!.conversationId);
  const published = await call(relay, "kulo_present", { action: "publish_asset", asset_id: asset.id });
  expect(published).toMatchObject({ status: "published", id: asset.id });
  relay.emitText("鹈鹕骑自行车画好了，点开附件就能看。");
  relay.finish();
  const view = await waitForTopicSettled(hub, topicId, v => v.messages.some(m => m.text.includes("点开附件")));
  const attachments = view.messages.flatMap(m => m.parts ?? []).flatMap(p => "assetId" in p && p.asset ? [p.asset] : []);
  expect(attachments).toMatchObject([{ id: asset.id, name }]);
  expect(hub.uploads.readUploadBytes(hub.uploads.getUpload(asset.id)!).toString()).toBe(html);
  expect(await jobs()).toHaveLength(1);
  expect((await hub.getTopicView("root", BG)).messages).toHaveLength(0);
  expect(requests.map(r => [r.binding.kind, r.modelId, r.thinkingLevel])).toEqual(Array(3).fill(["antigravity", modelId, thinkingLevel]));
  expect(scripted!.calls.filter(c => c.role === "orchestrator" || c.role === "worker")).toHaveLength(0);
}, 20_000);
