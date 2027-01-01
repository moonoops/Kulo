import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { isExternalAgentRequest, isValidExternalToolRequestMessage } from "../packages/env/src/external-agent-validation.js";
import { decideMainBrainPermission } from "../packages/env/src/main-brain-permission-policy.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpHarnessOptions, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { registerCleanup, TINY_PNG_B64, useTempDir, waitFor } from "./helpers/temp-env.js";

const name = "kulo_artifact";
const args = { action: "preview", path: "index.html" };
const image = { type: "image", mimeType: "image/png", data: TINY_PNG_B64 };
const facts = { ok: true, views: [{ width: 360, contentWidth: 391 }], note: "未测试交互。" };
const data = { ...facts, imageWidths: [360] };
const base = {
  operation: "run", binding: { kind: "antigravity", envId: "local", executable: process.execPath },
  taskId: "fixture", prompt: "Inspect draft", allowSubagents: false, taskTools: true, readOnly: false, timeoutMs: 10_000,
} as const;

function fixture(options: FakeAcpHarnessOptions = {}) {
  const rootDir = useTempDir("kulo-preview-mcp-");
  const turns: FakeAcpTurnContext[] = [];
  const acp = createFakeAcpPipe({ ...options, onTurn: turn => { turns.push(turn); } });
  const toolHandler = vi.fn(async (): Promise<unknown> => ({ __kuloMcpContent: "multimodal-v1", data, images: [image] }));
  const projectRegistry = new ProjectDirectoryRegistry({
    deviceId: "local", filePath: join(rootDir, "control/grants.json"), scratchRoot: join(rootDir, "scratch"),
  });
  const service = new ExternalAgentService({ envId: "local", rootDir, projectRegistry, pipeFactory: acp.pipeFactory, toolHandler });
  registerCleanup(() => service.close());
  const run = async (enabledMcpTools?: string[], extra: Partial<Extract<ExternalAgentRequest, { operation: "run" }>> = {}) => {
    const runEpoch = turns.length + 1, requestId = "preview-" + runEpoch;
    await service.request({ ...base, cwd: join(rootDir, "work"), runEpoch, requestId, enabledMcpTools,
      sessionId: turns.at(-1)?.sessionId, ...extra });
    const turn = await waitFor(() => turns[runEpoch - 1], 3000);
    let id = 0;
    const rpc = async (method: string, params?: unknown) => (await callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, {
      jsonrpc: "2.0", id: ++id, method, params,
    })).body;
    const list = async () => ((await rpc("tools/list")).result as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    const call = (input: object = args, tool = name) => rpc("tools/call", { name: tool, arguments: input });
    const finish = async () => {
      turn.emitText("done");
      turn.finish();
      return waitFor(async () => {
        const result = await service.request({ operation: "inspect", runId: requestId });
        return result.type === "run" && result.run.quiescent && result.run;
      }, 3000);
    };
    return { turn, list, call, finish };
  };
  return { acp, toolHandler, run };
}

it("rejects draft access in the main chat's request, tool and permission envelopes", () => {
  const scope = { taskId: base.taskId, cwd: "/tmp", runEpoch: 1, allowSubagents: false, requestId: "a".repeat(32) };
  const msg = { ...scope, runId: "run", name, args };
  const chat = { conversationId: 1, turnToken: "test" };
  expect(isExternalAgentRequest({ ...base, ...scope, enabledMcpTools: [name] })).toBe(true);
  expect(isExternalAgentRequest({ ...base, ...scope, enabledMcpTools: [name],
    mainBrain: { mode: "main_brain", agentName: "main", ...chat } })).toBe(false);
  expect(isValidExternalToolRequestMessage(msg)).toBe(true);
  expect(isValidExternalToolRequestMessage({ ...msg, scopeKind: "main", ...chat })).toBe(false);
  expect(decideMainBrainPermission({
    kind: "antigravity", posture: "isolated_brain", cwd: ".", enabledMcpTools: [name],
    choices: [{ kind: "allow_once", id: "once", label: "Once" }, { kind: "reject_once", id: "no", label: "Deny" }],
    title: "MCP Tool " + name, toolKind: "execute", toolName: "call_mcp_tool",
    rawInput: { ServerName: "kulo-brain", ToolName: name, Arguments: args },
  })).toMatchObject({ allow: false, choiceId: "no" });
});

it.each([true, false])("replaces the task's live tool grant across resume/load (resume=%s)", async resume => {
  const { acp, toolHandler, run } = fixture({ resume });
  const first = await run([name]);
  expect(await first.list()).toEqual([name]);
  expect(acp.seenSystemPromptAppends.at(-1)).toContain(name);
  expect(await first.call({ ...args, path: "../private.html" })).toMatchObject({
    result: { isError: true, structuredContent: { code: "invalid_arguments", side_effect: false } },
  });
  expect(toolHandler).not.toHaveBeenCalled();
  expect(await first.call()).toMatchObject({ result: { content: [{ type: "text", text: JSON.stringify(data) }, image] } });
  const done = await first.finish();
  expect(done.state).toBe("completed");
  expect(JSON.stringify(done.events)).not.toMatch(/private\.html|iVBOR/);
  await expect(first.call()).rejects.toThrow();
  const limited = await run(["kulo_task_context"]);
  expect(limited.turn.sessionId).toBe(first.turn.sessionId);
  expect(acp.sent.some(m => m.method === (resume ? "session/resume" : "session/load"))).toBe(true);
  expect(acp.seenSystemPromptAppends.at(-1)).not.toContain(name);
  expect(await limited.list()).toEqual(["kulo_task_context"]);
  expect(await limited.call()).toMatchObject({ error: { code: -32602 } });
  await limited.finish();
  const restored = await run([name]);
  expect(await restored.list()).toEqual([name]);
  expect(await restored.call()).toHaveProperty("result.content.1.type", "image");
  await restored.finish();
  expect(toolHandler).toHaveBeenCalledTimes(2);
  for (const [n, runEpoch] of [1, 3].entries()) {
    expect(toolHandler).toHaveBeenNthCalledWith(n + 1, expect.objectContaining({ name, runEpoch, args }));
  }
});

it("forwards only explicit cwd or scratch selectors and relative paths to Hub", async () => {
  const { run, toolHandler } = fixture();
  const turn = await run([name]);
  for (const input of [{ ...args, root: "/private" }, { ...args, root: "scratch", path: "/private/index.html" }]) {
    expect(await turn.call(input)).toMatchObject({ result: { isError: true, structuredContent: { side_effect: false } } });
  }
  expect(toolHandler).not.toHaveBeenCalled();
  for (const root of ["scratch", "cwd"]) {
    const input = { ...args, root };
    expect(await turn.call(input)).toHaveProperty("result.content.1.type", "image");
    expect(toolHandler).toHaveBeenLastCalledWith(expect.objectContaining({ name, args: input }));
  }
  expect(toolHandler).toHaveBeenCalledTimes(2);
  await turn.finish();
});

it("refuses a draft call during the ACP handshake before the task is submitted", async () => {
  let early: unknown;
  const { run, toolHandler } = fixture({ handlers: {
    "session/new": async msg => {
      const [server] = msg.params!.mcpServers as Array<{ url: string; headers: Array<{ value: string }> }>;
      early = (await callMcpJsonRpc(server!.url, server!.headers[0]!.value, {
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
      })).body;
      return { sessionId: "fixture" };
    },
  } });
  const turn = await run([name]);
  expect(early).toMatchObject({ result: { isError: true } });
  expect(toolHandler).not.toHaveBeenCalled();
  await turn.finish();
});

it("preserves observations and gaps but removes image claims for an explicitly text-only live client", async () => {
  const { run, toolHandler } = fixture({ image: false });
  const turn = await run([name]);
  const result = (await turn.call()).result as { content: Array<{ type: string; text: string }> };
  expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
  const text = JSON.parse(result.content[0]!.text);
  expect(text).toMatchObject({ views: facts.views, contentProvided: false, note: expect.stringContaining(facts.note) });
  expect(text.note).toContain("未提供截图");
  expect(text).not.toHaveProperty("imageWidths");
  expect(JSON.stringify(text)).not.toContain(image.data);
  toolHandler.mockResolvedValueOnce(facts);
  expect(await turn.call()).toMatchObject({ result: { content: [{ type: "text", text: JSON.stringify(facts) }] } });
  await turn.finish();
});

it("keeps the Hub's image decision for an unspecified capability and never serializes invalid image data into text", async () => {
  const { run, toolHandler } = fixture({ capabilities: { promptCapabilities: {} } });
  const turn = await run([name]);
  expect(await turn.call()).toHaveProperty("result.content.1.type", "image");
  toolHandler.mockResolvedValueOnce({ __kuloMcpContent: "multimodal-v1", data, images: [{ ...image, data: "broken" }] });
  const reply = await turn.call();
  expect(reply).toMatchObject({ result: { content: [{ type: "text", text: expect.stringContaining("未提供截图") }] } });
  expect(JSON.stringify(reply)).not.toMatch(/broken|imageWidths/);
  await turn.finish();
});

it("retains source text and the preview summary for text-only coordinators without claiming images", async () => {
  const { run, toolHandler } = fixture({ image: false });
  const turn = await run(["kulo_work"], { readOnly: true });
  const details = { inspection: "text", text: "source", contentProvided: true, artifact_preview: "360px 有横向溢出。" };
  toolHandler.mockResolvedValueOnce({
    __kuloMcpContent: "multimodal-v1", data: { ...details, image_widths: [360] }, images: [image],
  });
  const inspect = { action: "inspect", task_id: "child", asset_id: "report" };
  const result = (await turn.call(inspect, "kulo_work")).result as { content: Array<{ type: string; text: string }> };
  expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
  const output = JSON.parse(result.content[0]!.text);
  expect(output).toMatchObject({ ...details, note: expect.stringContaining("未提供截图") });
  expect(output).not.toHaveProperty("image_widths");
  await turn.finish();
});

it("does not advertise a task guide to a client without HTTP MCP", async () => {
  const { acp, run } = fixture({ httpMcp: false });
  const legacy = await run([name]);
  expect(legacy.turn.mcpUrl).toBeUndefined();
  expect(acp.seenSystemPromptAppends.join("")).not.toContain(name);
  expect(legacy.turn.promptText).toContain("HTTP MCP tools are unavailable");
  expect((await legacy.finish()).state).toBe("completed");
});

it("keeps legacy implicit task tools and empty allowlists free of preview access", async () => {
  const { run, toolHandler } = fixture();
  for (const tools of [undefined, [], ["kulo_task_context"]]) {
    const turn = await run(tools);
    expect(await turn.list()).not.toContain(name);
    expect(await turn.call()).toMatchObject({ error: { code: -32602 } });
    await turn.finish();
  }
  expect(toolHandler).not.toHaveBeenCalled();
});

it("does not revive preview from a stale tool list when task execution or writes are disabled", async () => {
  const { run, toolHandler } = fixture();
  for (const options of [{ readOnly: true }, { workspaceMode: "read_only" }, { taskTools: false }] as const) {
    const turn = await run([name], options);
    expect(await turn.list()).toEqual([]);
    expect(await turn.call()).toMatchObject({ error: { code: -32602 } });
    await turn.finish();
  }
  expect(toolHandler).not.toHaveBeenCalled();
});
