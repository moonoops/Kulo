import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { HUB_EPHEMERAL_DATABASES } from "../packages/hub/src/core/protected-sqlite.js";
import { ACTIVE_TOOL_BYTES, activeToolResultTextBytes, createOrchestratorToolOverflowExtension, TOOL_OVERFLOW_MARKER_RE } from "../packages/hub/src/orchestrator-tool-overflow.js";
import { MemoryKeyStore } from "./helpers/domain-fixtures.js";
import { allToolResults, createHubFixture, sendAndWait, textTurn, toolResultText, toolTurn } from "./helpers/hub-harness.js";

async function sampleHub() {
  const provider = "archive-test", modelId = "long-window", models = createModels();
  const faux = fauxProvider({ provider, api: "openai-completions", models: [{ id: modelId, contextWindow: 512_000 }] });
  models.setProvider(faux.provider);
  const { hub, localEnvRoot, stateDir } = await createHubFixture({ models, provider, modelId, enableLocalEnv: true,
    hubInit: { dataProtection: { keyStore: new MemoryKeyStore() } } });
  const read = (i: number) => fauxToolCall("read", { path: "sample-" + i + ".txt" }, { id: "read-" + i });
  const sample = (i: number) => "prefix\n" + ("0123456789abcdef\n".repeat(400)) + "MARKER-" + i + "-MIDDLE\n"
    + "abcdefghijklmno\n".repeat(i >= 18 ? 1_000 : 450);
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(localEnvRoot, "sample-" + i + ".txt"), sample(i));
  const requests: TranscriptContext[] = [];
  const capture = (req: TranscriptContext) => { requests.push(req); return textTurn("done"); };
  const reads = Array.from({ length: 10 }, (_, i) => fauxAssistantMessage([read(i * 2), read(i * 2 + 1)], { stopReason: "toolUse" }));
  const send = async (message: string) => {
    expect((await sendAndWait(hub, message)).status).toBe("done");
    await hub.rootConversation.waitForIdle(ctx);
  };
  return { hub, stateDir, provider, modelId, models, faux, sample, read, reads, requests, capture, send };
}

it("folds old reads in-flight and after publication, keeps recent rounds and restores original text after expiry", async () => {
  const { hub, stateDir, provider, modelId, models, faux, sample, read, reads, requests, capture, send } = await sampleHub();
  let archiveId = "";
  const retrieve = (req: TranscriptContext) => {
    capture(req);
    archiveId = TOOL_OVERFLOW_MARKER_RE.exec(toolResultText(allToolResults(req, "read")[0]))?.[1] ?? "";
    return toolTurn("kulo_tool_output_read", { archive_id: archiveId, start_line: 402, end_line: 402 });
  };
  faux.setResponses([...reads, retrieve, capture, retrieve, capture, capture]);
  // The previous reply's usage plus the last two parallel calls cross the
  // blocking line at the same time as the UTF-8 threshold. No summary is due.
  const cv = hub.rootConversation, model = models.getModel(provider, modelId)!;
  const adjust = (reserveTokens: number) => cv.configure({ compaction: { modelOverrides: {
    [provider + "/" + modelId]: { keepRecentTokens: 8_192, reserveTokens, backgroundTokens: 0 },
  } } }, ctx);
  const admission = vi.spyOn(hub._rt.contextGuard, "admitCompaction");
  await adjust(512_000 - 79_000);
  try {
    await send("Read the samples");
    expect(admission.mock.calls[0]?.[0].reason).toBe("threshold");
    expect(await admission.mock.results[0]?.value).toBe(false);
  } finally { admission.mockRestore(); }
  await adjust(64_000);
  const view = await cv.context(ctx);
  expect(activeToolResultTextBytes(view.messages)).toBeGreaterThan(ACTIVE_TOOL_BYTES);
  expect(view.head).toBeUndefined();
  let authority = hub.connectionManager.mcpAuthority();
  const { projectTools } = createOrchestratorToolOverflowExtension({ stateDir, nodeId: hub.envManager.localEnvId,
    mcpAuthority: () => authority, getHarness: () => hub.harness, redact: t => t });
  expect(await projectTools(cv.id, view, model, ctx)).not.toBe(view.messages);
  const signed = [...view.messages, fauxAssistantMessage([{ ...read(21), thoughtSignature: "opaque" }])];
  expect(await projectTools(cv.id, view, model, ctx, undefined, signed)).toBe(signed);
  expect(await projectTools(cv.id, view, { ...model, reasoning: true }, ctx)).toBe(view.messages);
  const noReader = view.messages.filter(m => m.role !== "system");
  expect(await projectTools(cv.id, view, model, ctx, undefined, noReader)).toBe(noReader);
  const altered = view.messages.map(m => m.role === "toolResult" && m.toolCallId === "read-0"
    ? { ...m, content: [{ type: "text" as const, text: sample(0) + "edited" }] } : m);
  const edited = await projectTools(cv.id, view, model, ctx, undefined, altered);
  expect(edited.find(m => m.role === "toolResult")).toBe(altered.find(m => m.role === "toolResult"));
  authority += "-revoked";
  expect(await projectTools(cv.id, view, model, ctx)).toBe(view.messages);

  await send("Read the first sample again");
  const original = view.messages.filter(m => m.role === "toolResult").filter(m => m.toolName === "read");
  const folded = allToolResults(requests[0]!, "read");
  expect(folded).toHaveLength(20);
  expect(archiveId.length).toBeGreaterThan(20);
  expect(activeToolResultTextBytes(folded)).toBeLessThan(ACTIVE_TOOL_BYTES / 2);
  expect(folded.slice(-6)).toEqual(original.slice(-6));
  expect(folded.map(m => m.toolCallId)).toEqual(original.map(m => m.toolCallId));
  expect(folded.slice(0, -6).every(m => TOOL_OVERFLOW_MARKER_RE.test(toolResultText(m)))).toBe(true);
  expect(JSON.stringify(folded)).not.toContain("MARKER-0-MIDDLE");
  expect(toolResultText(allToolResults(requests[1]!, "kulo_tool_output_read")[0])).toContain("MARKER-0-MIDDLE");
  expect(toolResultText(allToolResults(requests[3]!, "kulo_tool_output_read").at(-1))).toContain("MARKER-0-MIDDLE");
  const active = await hub.rootConversation.context(ctx);
  expect(active.head).toBeUndefined();
  expect(toolResultText(active.messages.find(m => m.role === "toolResult"))).toBe(sample(0));
  const later = Date.now() + 86_400_001;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);
  try { await send("restore old samples"); } finally { clock.mockRestore(); }
  expect(toolResultText(allToolResults(requests[4]!, "read")[0])).toContain("MARKER-0-MIDDLE");
});

it("drops same-turn references on a later private tool, without publishing or losing the original reads", async () => {
  const { stateDir, faux, sample, reads, requests, capture, send } = await sampleHub();
  const file = path.join(stateDir, HUB_EPHEMERAL_DATABASES[0]);
  let existsDuringRun = false;
  faux.setResponses([...reads, req => {
    capture(req);
    existsDuringRun = fs.existsSync(file);
    return toolTurn("kulo_apple_health", { action: "status" });
  }, capture, capture]);
  await send("Read the samples, then check health access");
  expect(toolResultText(allToolResults(requests[0]!, "read")[0])).toMatch(TOOL_OVERFLOW_MARKER_RE);
  expect(existsDuringRun).toBe(false);
  expect(fs.existsSync(file)).toBe(false);
  expect(toolResultText(allToolResults(requests[1]!, "read")[0])).toBe(sample(0));
  await send("Check the earlier samples");
  expect(toolResultText(allToolResults(requests[2]!, "read")[0])).toBe(sample(0));
});
