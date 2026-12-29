import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { KULO_VERSION } from "@kulo/protocol";
import { managedWriteProtectionAvailable } from "@kulo/env";
import { useTempDir } from "./helpers/temp-env.js";
import { createHubFixture, sendAndWait, toolResults, toolResultText, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { externalObservation, modelLabel, observeGeneration } from "../packages/hub/src/runtime-observation.js";

describe("on-demand runtime evidence", () => {
  it("lets the main conversation compare the running and selected Mac builds without exposing the update record", async () => {
    const inventoryHash = "a".repeat(64), macHealth = {
      formatVersion: 1 as const, version: KULO_VERSION, archiveSha256: "c".repeat(64), inventoryHash: "b".repeat(64),
    };
    let page = "", requests = 0;
    const { hub, api, close, stateDir, identityDir, localEnvRoot } = await createHubFixture({
      enableLocalEnv: true, config: { customization: {
        dataDir: useTempDir(), appRoot: useTempDir(), nodePath: process.execPath, macInventoryHash: inventoryHash,
      } },
      http: { localUpdateMode: "desktop", onLocalDesktopUpdate: async report => {
        requests++;
        report({ state: "restarting", targetVersion: KULO_VERSION, macHealth });
        return { status: "accepted", targetVersion: KULO_VERSION };
      } },
      orchestrator: [toolTurn("kulo_status", { action: "environment" }),
        ctx => { page = toolResultText(toolResults(ctx).at(-1)); return "已核对"; }],
    });
    expect((await api!.post("/api/devices/local/update", {})).status).toBe(200);
    await sendAndWait(hub, "为什么版本号一样，还在等更新？");
    expect(JSON.parse(page).runtime.hub.update).toMatchObject({
      state: "restarting", targetVersion: KULO_VERSION, reportedInventory: inventoryHash.slice(0, 16),
      selectedInventory: macHealth.inventoryHash.slice(0, 16), selection: "different",
    });
    expect(page).not.toContain(macHealth.archiveSha256.slice(0, 16));
    expect(page).not.toMatch(/a{32}|b{32}|\/Users|\/private|device-update-receipts/);
    await close();
    const restarted = await createHubFixture({
      enableLocalEnv: true, config: { stateDir, identityDir, localEnvRoot, customization: {
        dataDir: useTempDir(), appRoot: useTempDir(), nodePath: process.execPath, macInventoryHash: macHealth.inventoryHash,
      } },
      http: { localUpdateMode: "desktop" }, orchestrator: [toolTurn("kulo_status", { action: "environment" }),
        ctx => { page = toolResultText(toolResults(ctx).at(-1)); return "已查到上次重启"; }],
    });
    await sendAndWait(restarted.hub, "上次更新后，这里真正运行的是哪一版？");
    const runtime = JSON.parse(page).runtime;
    const inventory = macHealth.inventoryHash.slice(0, 16);
    expect(runtime.hub.update).toEqual({ reportedInventory: inventory,
      lastVerified: { version: KULO_VERSION, inventory, handoffAt: expect.any(Number), current: "matched" } });
    expect(runtime.hint).toContain("原消息");
    expect(page).not.toMatch(/a{32}|b{32}|c{16}|\/Users|\/private|device-update-receipts/);
    expect(requests).toBe(1);
  });

  it("distinguishes a stalled history preview, a reader failure and no usable context across completed turns", async () => {
    let page = "";
    const { hub } = await createHubFixture({ orchestrator: [
      toolTurn("kulo_status"), "第一轮有后续工具调用。", "第二轮。", "第三轮。",
      toolTurn("kulo_status", { action: "conversation", limit: 3 }),
      ctx => { page = toolResultText(toolResults(ctx).at(-1)); return "已核对。"; },
    ] });
    const history = hub.memoryRuntime.builtinMemory.history;
    const held = Promise.withResolvers<string>();
    const evidence = vi.spyOn(history, "evidence").mockReturnValueOnce(held.promise)
      .mockRejectedValueOnce(new Error("private-reader-error")).mockResolvedValue(undefined);
    try {
      for (const subject of ["umbrella", "coat", "sketchbook"]) {
        await sendAndWait(hub, "Where did I leave my private-" + subject + "?");
      }
      held.resolve("private-late-quote");
      await sendAndWait(hub, "刚才的原话为什么没被引用？");
      const facts = JSON.parse(page).conversation_facts;
      expect(facts).toMatchObject(["timeout", "error", "no_context"].map(history => ({
        attempts: [{ model: { recall: { history } } }],
      })));
      expect(facts[0].attempts[0].model).toMatchObject({ generations: 2, context: { historyQuote: false } });
      expect(page).not.toMatch(/private-|umbrella|sketchbook/);
    } finally {
      held.resolve("");
      evidence.mockRestore();
    }
  });

  it("prefers an authorized explicit reference even after an unrelated later failure", async () => {
    const failure = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "local detail" });
    let records = "";
    const { hub } = await createHubFixture({ orchestrator: [
      toolTurn("kulo_status"), failure(), "One", "Two", "Three", failure(),
      toolTurn("kulo_status", { action: "conversation", limit: 1 }),
      ctx => { records = toolResultText(toolResults(ctx).at(-1)); return "Summary"; },
    ] });
    await sendAndWait(hub, "First comparison", { requestId: "initial" });
    const first = await waitForTopicSettled(hub, "root", v => !!v.live.runFailure);
    const source = first.messages.find(m => m.role === "user")!;
    for (const id of ["one", "two", "three", "another"]) await sendAndWait(hub, id, { requestId: id });
    await sendAndWait(hub, "What happened that time?", { requestId: "review",
      replyTo: { messageId: source.id, role: "user", text: source.text } });
    const result = JSON.parse(records);
    expect(result.conversation_facts).toMatchObject([{ referenced: true, status: "failed",
      attempts: [{ stage: "continuation", toolCount: 1 }] }]);
    expect(result.factCoverage.truncated).toBe(true);
    expect(records).not.toMatch(/First comparison|local detail|initial|another/);
  });

  it("does not turn private provider identifiers or adapter output into claims about routing", () => {
    const request = { id: "example", provider: "oauth-openai-" + "a".repeat(24) };
    const observer = observeGeneration(request, "high", "medium", { historyQuote: false, compacted: true, messages: 2 });
    observer.payload({ model: "sensitive unrelated value", reasoning: { effort: "low" }, authorization: "omitted" }, request);
    const record = observer.finish({ model: "different response" });
    expect(record).toMatchObject({ request: { provider: "openai", model: "example", effort: "medium" },
      configuredEffort: "high", payload: { effort: "low" }, clientModel: "different", providerConfirmation: "unknown" });
    expect(modelLabel("private-profile", "/private/example", "a@company")).toEqual({ provider: "custom" });
    expect(JSON.stringify(record)).not.toMatch(/oauth-|sensitive|omitted|different response/);
    expect(externalObservation("acp:pi", "test/alpha", "high")).toMatchObject({ providerConfirmation: "unknown" });
  });

  it("keeps the primary useful when the background diagnostic fails and history is disabled", async () => {
    let info = "";
    const { hub } = await createHubFixture({ orchestrator: [toolTurn("kulo_status", { action: "environment" }),
      ctx => { info = toolResultText(toolResults(ctx).at(-1)); return "I can continue"; }] });
    const history = hub.memoryRuntime.builtinMemory.history;
    await history.setEnabled(false, (await history.options()).revision);
    vi.spyOn(hub.ambientModel, "status").mockRejectedValue(new Error("private endpoint"));
    await sendAndWait(hub, "Please check the current runtime");
    expect(JSON.parse(info)).toMatchObject({ runtime: { background: "unknown", history: "disabled", tools: { history: "disabled" } } });
    expect(info).not.toContain("private endpoint");
  });

  it("keeps environment, requested route, client receipt and actual provider confirmation distinct", async () => {
    let environment = "", records = "";
    const { hub } = await createHubFixture({ enableLocalEnv: true, orchestrator: [
      toolTurn("kulo_status", { action: "environment" }),
      ctx => { environment = toolResultText(toolResults(ctx).at(-1)); return "Environment check"; },
      toolTurn("kulo_status", { action: "conversation", limit: 2 }),
      ctx => { records = toolResultText(toolResults(ctx).at(-1)); return "Review"; },
    ] });
    await sendAndWait(hub, "Show me the environment", { requestId: "inspect-private" });
    await sendAndWait(hub, "What did you use?", { requestId: "review-private" });
    expect(JSON.parse(environment)).toMatchObject({ runtime: {
      version: KULO_VERSION, path: "builtin", member: "kulo", topic: "root",
      defaultExecutionMode: hub.envManager.getExecutionTrustMode(),
      hub: { managedFileWrites: managedWriteProtectionAvailable() ? "protected" : "unverified" },
      configured: { model: "test-model" }, history: "enabled", background: "off",
      worktree: "unverified", tools: { discovery: true },
    } });
    const attempt = JSON.parse(records).conversation_facts[0].attempts[0];
    expect(attempt).toMatchObject({ status: "published", version: KULO_VERSION, model: {
      request: { provider: "openai", model: "test-model" }, providerConfirmation: "unknown",
      generations: 2, elapsedMs: expect.any(Number), firstTextMs: expect.any(Number),
    } });
    expect(environment + records).not.toMatch(/Show me|inspect-private|review-private|Environment check|\/Users|\/private|https?:|127\.0|bindingKey|turnToken/);
  });

  it("does not return tickets, prior inputs or account data when asked for another runtime", async () => {
    let response = "";
    const { hub } = await createHubFixture({ orchestrator: [
      toolTurn("kulo_status", { action: "environment", include_closed: true }),
      ctx => { const r = toolResults(ctx).at(-1); response = (r?.isError ? "denied " : "allowed ") + toolResultText(r); return "OK"; },
    ] });
    await sendAndWait(hub, "Check");
    expect(response).toMatch(/^denied /);
    expect(response).not.toMatch(/tickets|runtime|\/Users/);
  });
});
