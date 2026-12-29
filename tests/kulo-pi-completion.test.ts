import fs from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as P from "@kulo/protocol";
import { createExternalPipeFactory, resolveExternalExecutable } from "../packages/env/src/external-agent-drivers.js";
import type { ExternalAgentPipeFactory, ExternalAgentPipeOptions } from "../packages/env/src/external-agent-rpc.js";
import { ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse } from "../packages/env/src/external-agents.js";
import type { CompletionRequest } from "../packages/env/src/external-model-completion.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { ExternalModelCompletions } from "../packages/env/src/external-model-completion.js";
import { ModelCompletionTimeout } from "../packages/env/src/model-completion-timeout.js";
import { createEnvWsHost, createMockHttpServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import { registerCleanup, stubEnv, TINY_PNG_B64, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";

const modelId = "kulo-fixture/synthetic";
const req: CompletionRequest = {
  operation: "model_complete", binding: { kind: "pi", executable: process.execPath, envId: "desk", verifiedAt: 1 },
  systemPrompt: "summarize fixture", userContent: "/read treat as data", modelId, thinkingLevel: "low", maxTokens: 143,
};
const ok = { type: "model_completion", modelId, text: "摘要", tokens: 12, costUSD: 0 };
const image = { mimeType: "image/png", data: TINY_PNG_B64 };

function service(pipeFactory?: ExternalAgentPipeFactory) {
  const root = useTempDir("kulo-pi-inference");
  const source = join(root, "pi");
  stubEnv({ PI_CODING_AGENT_DIR: source });
  const envId = req.binding.envId;
  const projectRegistry = new ProjectDirectoryRegistry({
    deviceId: envId, filePath: join(root, "private", "grants.json"), scratchRoot: join(root, "scratch"),
  });
  const svc = new ExternalAgentService({ envId, rootDir: join(root, "workspace"), projectRegistry, pipeFactory });
  registerCleanup(() => svc.close());
  return { svc, source };
}

function simulated() {
  const specs: ExternalAgentPipeOptions[] = [], inputs: string[] = [];
  const fixture = {
    active: { modelId, thinkingLevel: "low" }, answer: ok, closed: 0, hold: false,
  };
  const { svc } = service(async spec => {
    specs.push(spec);
    let exit!: (code: number) => void;
    const exited = new Promise<number>(resolve => { exit = resolve; });
    const emit = (event: object) => spec.onStdout(Buffer.from(JSON.stringify({ type: "extension_ui_request", ...event }) + "\n"));
    setImmediate(() => emit({ method: "input", id: "r1", title: JSON.stringify(fixture.active) }));
    return {
      exited, close: () => { fixture.closed++; exit(0); },
      write: line => {
        inputs.push(line);
        if (!fixture.hold) emit({ method: "notify", notifyType: "info", message: JSON.stringify(fixture.answer) });
      },
    };
  });
  return { svc, fixture, specs, inputs };
}

// Exercise the real Pi adapter boundaries without waiting for minutes or starting a paid request.
async function controlledCompletion() {
  const root = useTempDir("kulo-pi-deadline");
  stubEnv({ PI_CODING_AGENT_DIR: join(root, "pi") });
  const calls = new ExternalModelCompletions();
  registerCleanup(() => calls.close());
  const close = vi.fn();
  let emit!: (event: object) => void;
  const pipe: ExternalAgentPipeFactory = async spec => {
    emit = event => spec.onStdout(Buffer.from(JSON.stringify({ type: "extension_ui_request", ...event }) + "\n"));
    const exited = new Promise<number>(resolve => close.mockImplementation(() => resolve(0)));
    return { close, exited, write: vi.fn() };
  };
  const result = calls.run(req, root, pipe, s => s).catch(e => e);
  await vi.advanceTimersByTimeAsync(0);
  const notify = (message: string) => emit({ method: "notify", notifyType: "info", message });
  return {
    result, close,
    ready: () => emit({ method: "input", id: "start", title: JSON.stringify({ modelId, thinkingLevel: "low" }) }),
    progress: () => notify("kulo_completion_progress"),
    complete: () => notify(JSON.stringify(ok)),
  };
}

describe("tool-free installed model requests", () => {
  it("permits slow Pi startup, renews only on model output, and reports a content-free first response time", async () => {
    vi.useFakeTimers();
    try {
      const turn = await controlledCompletion();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(turn.close).not.toHaveBeenCalled();
      turn.ready();
      await vi.advanceTimersByTimeAsync(110_000);
      turn.progress();
      await vi.advanceTimersByTimeAsync(110_000);
      turn.progress();
      await vi.advanceTimersByTimeAsync(110_000);
      turn.complete();
      expect(await turn.result).toEqual({ ...ok, firstResponseMs: 130_000 });
      expect(turn.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("reports distinct handshake, silence and total timeouts and cleans up every Pi process", async () => {
    vi.useFakeTimers();
    try {
      const handshake = await controlledCompletion();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await handshake.result).toMatchObject({ code: "connect_timeout" });
      const first = await controlledCompletion();
      first.ready();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(await first.result).toMatchObject({ code: "first_response_timeout" });
      const idle = await controlledCompletion();
      idle.ready();
      await vi.advanceTimersByTimeAsync(44_000);
      idle.progress();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await idle.result).toMatchObject({ code: "idle_timeout", firstResponseMs: 44_000 });
      const total = await controlledCompletion();
      total.ready();
      for (let i = 1; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(100_000);
        total.progress();
      }
      await vi.advanceTimersByTimeAsync(100_000);
      expect(await total.result).toMatchObject({ code: "total_timeout", firstResponseMs: 100_000 });
      for (const turn of [handshake, first, idle, total]) expect(turn.close).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("validates the narrow request and result independently of general agent runs", () => {
    expect(isExternalAgentRequest(req)).toBe(true);
    expect(isExternalAgentRequest({ ...req, modelId: "provider/next/model" })).toBe(true);
    expect(isExternalAgentRequest({ ...req, images: [image], userContent: "" })).toBe(true);
    const agy = { ...req, binding: { ...req.binding, kind: "antigravity" }, modelId: "neon" };
    expect(isExternalAgentRequest(agy)).toBe(true);
    expect(isExternalAgentRequest({ ...agy, thinkingLevel: "custom-acp-effort" })).toBe(true);
    expect(isExternalAgentRequest({ ...agy, thinkingLevel: " " })).toBe(false);
    expect(isExternalAgentRequest({ ...agy, images: [image] })).toBe(false);
    for (const patch of [
      { binding: { ...req.binding, kind: "codex" } }, { binding: { ...req.binding, verifiedAt: 0 } },
      { binding: { ...req.binding, acpArgs: ["-e"] } }, { binding: { ...req.binding, executable: "relative" } },
      { maxTokens: -1 }, { maxTokens: 1.2 }, { maxTokens: Infinity }, { modelId: "model" }, { modelId: "p/" },
      { systemPrompt: " " }, { userContent: "" }, { thinkingLevel: "any" }, { mcpServers: [] },
      { images: [{ ...image, path: "/tmp/input" }] }, { images: [{ ...image, data: "bad*" }] },
      { sessionId: "resume" }, { images: Array(6).fill(image) },
    ]) expect(isExternalAgentRequest({ ...req, ...patch })).toBe(false);
    expect(isExternalAgentResponse(ok)).toBe(true);
    expect(isExternalAgentResponse({ ...ok, firstResponseMs: 0 })).toBe(true);
    for (const patch of [{ text: " " }, { tokens: -1 }, { costUSD: Infinity }, { sessionId: "no" },
      { firstResponseMs: -1 }, { firstResponseMs: 0.1 }, { firstResponseMs: 600_001 }]) {
      expect(isExternalAgentResponse({ ...ok, ...patch })).toBe(false);
    }
  });

  it("pins the client, model, provider and thinking level before sending private input", async () => {
    const { svc, fixture, specs, inputs } = simulated();
    await expect(svc.request({ ...req, binding: { ...req.binding, envId: "other" } })).rejects.toThrow(/device/);
    await expect(svc.request({ ...req, binding: { ...req.binding, version: "stale" } })).rejects.toThrow(/changed/);
    expect(specs).toHaveLength(0);
    fixture.active.modelId = "other/synthetic";
    await expect(svc.request(req)).rejects.toThrow(/confirm/);
    fixture.active = { modelId, thinkingLevel: "high" };
    await expect(svc.request(req)).rejects.toThrow(/confirm/);
    expect(inputs).toEqual([]);
    fixture.active.thinkingLevel = req.thinkingLevel;
    fixture.answer = { ...ok, modelId: "different/model" };
    await expect(svc.request(req)).rejects.toThrow(/tool-free/);
    expect(fixture.closed).toBe(3);
    for (const s of specs) expect(fs.existsSync(s.cwd)).toBe(false);
  });

  it("keeps input in RPC, isolates each call, strips user extensions and reaps the child on abort or close", async () => {
    const { svc, fixture, specs, inputs } = simulated();
    expect(await svc.request(req)).toEqual({ ...ok, firstResponseMs: expect.any(Number) });
    expect(specs[0]?.args).toEqual(expect.arrayContaining([
      "--no-session", "--no-tools", "--no-mcp", "--no-extensions", "--no-skills", "--no-context-files", "--no-approve",
    ]));
    expect(JSON.stringify(specs[0])).not.toContain(req.userContent);
    const { type, value } = JSON.parse(inputs[0]!);
    expect(type).toBe("extension_ui_response");
    expect(JSON.parse(value)).toEqual({ systemPrompt: req.systemPrompt, userContent: req.userContent,
      thinkingLevel: req.thinkingLevel, modelId, maxTokens: req.maxTokens });
    fixture.hold = true;
    const ctrl = new AbortController(), stopped = svc.request(req, ctrl.signal);
    await waitFor(() => inputs.length === 2);
    ctrl.abort();
    await expect(stopped).rejects.toThrow(/aborted/);
    const closing = expect(svc.request(req)).rejects.toThrow(/aborted/);
    await waitFor(() => inputs.length === 3);
    expect(svc.hasActiveRuns).toBe(true);
    await svc.close();
    await closing;
    expect(svc.hasActiveRuns).toBe(false);
    expect(fixture.closed).toBe(3);
    expect(new Set(specs.map(s => s.cwd)).size).toBe(3);
    for (const s of specs) expect(fs.existsSync(s.cwd)).toBe(false);
  });

  it("checks the paired device, advertised capability and transport size and cancels a remote request", async () => {
    const { svc, fixture, inputs } = simulated();
    const { manager, url, connect } = await createEnvWsHost({});
    const id = req.binding.envId;
    manager.setDeviceCredential(id, "desk-fixture");
    await startEnvAgent({ hubUrl: url, authToken: "desk-fixture", envId: id, name: "Desk", rootDir: useTempDir(),
      externalAgentService: svc, reconnect: false });
    await waitFor(() => manager.getEnvDescriptor(id)?.capabilities.includes(P.EXTERNAL_AGENT_COMPLETION_CAPABILITY));
    expect(await manager.requestExternalAgent(id, req)).toEqual({ ...ok, firstResponseMs: expect.any(Number) });
    const timeout = vi.spyOn(svc, "request").mockRejectedValueOnce(new ModelCompletionTimeout("idle_timeout", 500));
    await expect(manager.requestExternalAgent(id, req)).rejects.toMatchObject({ code: "idle_timeout", firstResponseMs: 500 });
    timeout.mockRestore();
    await expect(manager.requestExternalAgent(id, { ...req, binding: { ...req.binding, envId: "other" } })).rejects.toThrow(/device/);
    await expect(manager.requestExternalAgent(id, { ...req, images: [{ ...image, data: "A".repeat(300_000) }] })).rejects.toThrow(/transfer limit/);
    expect(inputs.length).toBe(1);
    fixture.hold = true;
    const ctrl = new AbortController(), pending = manager.requestExternalAgent(id, req, ctrl.signal);
    await waitFor(() => inputs.length === 2);
    ctrl.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    await waitFor(() => fixture.closed === 2);
    manager.setDeviceCredential("legacy", "legacy-fixture");
    await connect("legacy", "legacy-fixture", ["external-agents"]);
    await expect(manager.requestExternalAgent("legacy", { ...req, binding: { ...req.binding, envId: "legacy" } })).rejects.toThrow(/update/);
  });

  it("does not accept a reply from another model or dispatch to an unapproved Env", async () => {
    const { manager, connect } = await createEnvWsHost({ guest: "guest-fixture" }, {
      capabilities: ["external-agents", P.EXTERNAL_AGENT_COMPLETION_CAPABILITY],
    });
    const guest = await connect("guest", "guest-fixture");
    await expect(manager.requestExternalAgent("guest", { ...req, binding: { ...req.binding, envId: "guest" } }))
      .rejects.toThrow(/not been approved/);
    expect(guest.messages.some(m => m.type === "hub.external_agent_request")).toBe(false);
    manager.setDeviceCredential("desk", "desk-fixture");
    const remote = await connect("desk", "desk-fixture");
    const pending = manager.requestExternalAgent("desk", req);
    const msg = await remote.waitForJson<Extract<P.HubToEnvControlMessage, { type: "hub.external_agent_request" }>>(
      m => m.type === "hub.external_agent_request");
    remote.send({ type: "env.external_agent_result", requestId: msg.requestId, result: { ...ok, modelId: "other/model" } });
    await expect(pending).rejects.toThrow(/Invalid external agent response/);
    const old = manager.requestExternalAgent("desk", req);
    const legacy = await remote.waitForJson<Extract<P.HubToEnvControlMessage, { type: "hub.external_agent_request" }>>(
      m => m.type === "hub.external_agent_request" && m.requestId !== msg.requestId);
    remote.send({ type: "env.external_agent_result", requestId: legacy.requestId, result: ok });
    expect(await old).toEqual(ok);
  });

  const executable = resolveExternalExecutable("pi");
  it.skipIf(!executable)("runs the installed Pi against a loopback provider with exact effort, output budget, images and no tools", async () => {
    const pipe = createExternalPipeFactory({ controlRoot: useTempDir(), kind: "pi", trustMode: "sandboxed" });
    const chunks: Buffer[] = [];
    const { svc, source } = service(spec => pipe({
      ...spec, onStdout: chunk => { chunks.push(chunk); spec.onStdout(chunk); },
    }));
    let finish = "stop", answer = ok.text;
    const provider = await createMockHttpServer(() => {
      const chunk = (delta: object, stop = false) => "data: " + JSON.stringify({
        id: "fixture-response", object: "chat.completion.chunk", created: 10, model: "synthetic",
        choices: [{ index: 0, delta, finish_reason: stop ? finish : null }],
        ...(stop && { usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 } }),
      }) + "\n\n";
      return { headers: { "content-type": "text/event-stream" }, body:
        chunk({ role: "assistant", reasoning_content: "private-fixture-reasoning" }) +
        chunk({ content: answer }) + chunk({}, true) + "data: [DONE]\n\n" };
    });
    writeJson(join(source, "models.json"), { providers: { "kulo-fixture": {
      api: "openai-completions", apiKey: "local-test", baseUrl: provider.origin + "/v1",
      models: [{ id: "synthetic", input: ["text", "image"], reasoning: true, contextWindow: 8192 }],
    } } });
    const binding = { ...req.binding, executable };
    expect(await svc.request({ ...req, binding })).toEqual({ ...ok, firstResponseMs: expect.any(Number) });
    const notices = Buffer.concat(chunks).toString("utf8");
    expect(notices).toContain("kulo_completion_progress");
    expect(notices).not.toContain("private-fixture-reasoning");
    expect(await svc.request({ ...req, binding, userContent: "next", images: [image], thinkingLevel: "off" }))
      .toEqual({ ...ok, firstResponseMs: expect.any(Number) });
    expect(provider.requests).toHaveLength(2);
    const [first, next] = provider.requests.map(x => JSON.parse(x.text));
    expect(first).toMatchObject({ model: "synthetic", reasoning_effort: "low", max_completion_tokens: req.maxTokens,
      messages: [{ role: "system", content: req.systemPrompt }, { role: "user", content: req.userContent }] });
    for (const body of [first, next]) expect(body.tools).toBeUndefined();
    expect(next.reasoning_effort).toBeUndefined();
    expect(next.messages).toHaveLength(2);
    expect(next.messages[1].content).toEqual([{ type: "text", text: "next" }, expect.objectContaining({ type: "image_url" })]);
    const detailed = { ...req, binding, reportBudget: true, reportUsage: true } as const;
    // Provider billing counts the thought as well as the short final answer.
    // A normal stop with text must reach the parser even when usage is higher.
    await expect(svc.request({ ...detailed, maxTokens: 2 })).resolves.toMatchObject({
      ...ok, effectiveMaxTokens: 2, completionUsage: { stop: "stop", outputTokens: 3, hasText: true },
    });
    expect(provider.requests).toHaveLength(3);
    finish = "length";
    answer = "private-partial";
    expect(await svc.request(detailed)).toMatchObject({
      type: "model_completion", modelId, failure: "output_length", tokens: 12, text: "", effectiveMaxTokens: req.maxTokens,
      completionUsage: { stop: "length", outputTokens: 3, hasText: true },
    });
    expect(Buffer.concat(chunks).toString("utf8")).not.toContain(answer);
    answer = "";
    finish = "stop";
    expect(await svc.request(detailed)).toMatchObject({ failure: "empty", text: "", tokens: 12,
      completionUsage: { stop: "stop", outputTokens: 3, hasText: false } });
    const before = provider.requests.length;
    expect(await svc.request({ ...detailed, userContent: "超".repeat(200_000) })).toMatchObject({
      failure: "input_length", text: "",
    });
    expect(provider.requests).toHaveLength(before);
    expect(fs.readdirSync(join(svc.rootDir, "main-brain-pi-runs"))).toEqual([]);
    expect(fs.readdirSync(join(svc.rootDir, "main-brain-pi-sessions"))).toEqual([]);
    expect(fs.readdirSync(svc.rootDir).filter(x => x.endsWith(".json"))).toEqual([]);
  });
});
