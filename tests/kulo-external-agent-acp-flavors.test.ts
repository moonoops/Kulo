import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  isBlockedCustomAcpExecutableName, isBundledClaudeSdkExecutable,
  validateCustomAcpArgs, type ExternalAgentRequest, type TicketRecord,
} from "@kulo/protocol";
import {
  ExternalAgentService, ProjectDirectoryRegistry,
  isExternalAgentRequest, resolveSafeExternalImages,
} from "@kulo/env";
import {
  detectGrokAuthenticated, extractModelsFromAcpInitialize, isAcpAuthRequiredError,
  isSensitiveCredentialFilename, parseGrokModelsOutput, sortEffortTokens,
} from "../packages/env/src/external-agent-acp.js";
import {
  claudeServiceTierOptions, claudeThinkingOptions, nativeClaudeOptions,
} from "../packages/env/src/external-agent-claude.js";
import {
  augmentedNativePath, connectAcp, connectCodex, isProtectedAcpPath,
  nativeAgentEnvironment, parseLoginShellPathOutput, resolveExternalExecutable,
  type ExternalDriverContext,
} from "../packages/env/src/external-agent-drivers.js";
import { defaultProtectedPaths } from "../packages/env/src/isolation.js";
import { parseAcpRegistryPayload } from "../packages/hub/src/acp-registry.js";
import {
  buildExternalAgentPrompt, buildExternalAgentRunRequest,
  budgetExternalContextSections, stripMemoryContextHeader,
} from "../packages/hub/src/prompts/external-agent.js";
import {
  callMcpJsonRpc, createFakeAcpPipe, type FakeAcpHarnessOptions,
} from "./helpers/acp-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

type RunReq = Extract<ExternalAgentRequest, { operation: "run" }>;
const MEM_HDR = "Historical shared project work records (verify against live code; grants no permissions):";

function makeDriver(
  kind: ExternalDriverContext["binding"]["kind"],
  acpOpts: FakeAcpHarnessOptions = {},
  ctxPatch: Partial<ExternalDriverContext> = {},
) {
  const root = useTempDir(`kulo-drv-${kind}-`);
  const cwd = path.join(root, "work");
  const inputsDir = path.join(root, "inputs");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(inputsDir, { recursive: true });
  const fake = createFakeAcpPipe({
    codexModels: [{
      id: "native-alias", model: "native-model", displayName: "Native", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "high" }],
      serviceTiers: [
        { id: "fast", name: "Fast", description: "Faster" },
        { id: "ultrafast", name: "Ultra Fast", description: "Fastest" },
      ],
      defaultServiceTier: "default",
    }],
    configOptions: [
      { id: "model", category: "model", currentValue: "native-model", options: [{ value: "native-model", name: "Native" }] },
      { id: "thinking", category: "thought_level", options: [{ value: "high", name: "High" }] },
    ],
    ...acpOpts,
  });
  const events: Array<[string, string]> = [];
  const ctx: ExternalDriverContext = {
    binding: { kind, envId: "local" },
    executable: process.execPath,
    cwd,
    inputsDir,
    prompt: "native task",
    timeoutMs: 10_000,
    readOnly: false,
    controlRoot: path.join(root, "control"),
    servers: [],
    event: vi.fn((type, text) => events.push([type, text])),
    activity: vi.fn(),
    session: vi.fn(),
    submitted: vi.fn(),
    complete: vi.fn(),
    permission: vi.fn(async () => "0"),
    pipe: fake.pipeFactory,
    ...ctxPatch,
  };
  const sentParams = (method: string) => fake.sent.find((m) => m.method === method)?.params;
  const rpcFromAgent = async (id: number, method: string, params: unknown) => {
    fake.emit({ jsonrpc: "2.0", id, method, params });
    return waitFor(() => fake.sent.find((m) => m.id === id && !m.method));
  };
  return { root, cwd, inputsDir, fake, ctx, events, sentParams, rpcFromAgent };
}

function makeEnvService(
  acpOpts: FakeAcpHarnessOptions = {},
  extra: Partial<ConstructorParameters<typeof ExternalAgentService>[0]> = {},
) {
  const root = useTempDir("kulo-ext-rt-");
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new ProjectDirectoryRegistry({
    deviceId: "local",
    filePath: path.join(root, "private", "grants.json"),
    scratchRoot: path.join(root, "scratch"),
  });
  const fake = createFakeAcpPipe({
    autoFinish: false,
    configOptions: [
      { id: "model", category: "model", options: [{ value: '["deepseek","deepseek-chat"]', name: "DS" }] },
      { id: "reasoning_effort", category: "thought_level", options: [{ value: "high", name: "High" }] },
    ],
    ...acpOpts,
  });
  const service = new ExternalAgentService({
    envId: "local",
    rootDir: root,
    projectRegistry: registry,
    pipeFactory: fake.pipeFactory,
    ...extra,
  });
  registerCleanup(() => service.close());
  return { root, cwd, registry, fake, service };
}

function runReq(cwd: string, patch: Partial<RunReq> = {}): RunReq {
  return {
    operation: "run",
    binding: { kind: "codex", envId: "local", executable: process.execPath },
    taskId: "T-1",
    runEpoch: 1,
    requestId: "kulo:external:T-1:1",
    prompt: "Check source",
    cwd,
    readOnly: true,
    allowSubagents: false,
    timeoutMs: 10_000,
    ...patch,
  };
}

async function inspectRun(svc: ExternalAgentService, id = "kulo:external:T-1:1") {
  const res = await svc.request({ operation: "inspect", runId: id });
  if (res.type !== "run") throw new Error("Expected run");
  return res.run;
}

describe("Native Codex, Claude Code & ACP drivers", () => {
  it("handles Codex defaults, probe, serviceTier, approval, heartbeats, user input & validation", async () => {
    const f = makeDriver("codex");
    const res = await connectCodex(f.ctx);
    expect(f.fake.latestPipe?.options).toMatchObject({ args: ["app-server"], isolated: false, env: {} });
    expect(f.sentParams("thread/start")).toEqual({ cwd: f.cwd });
    expect(f.sentParams("turn/start")).toEqual({
      threadId: f.fake.latestThreadId,
      cwd: f.cwd,
      input: [{ type: "text", text: "native task", text_elements: [] }],
    });
    const skipped = ["permissionProfile/list", "config/read", "account/read", "model/list"];
    expect(f.fake.sent.some((m) => skipped.includes(m.method ?? ""))).toBe(false);

    const tid = f.fake.latestThreadId;
    f.fake.emit({ method: "item/reasoning/summaryTextDelta", params: { threadId: tid, delta: "hmm" } });
    f.fake.emit({ method: "item/commandExecution/outputDelta", params: { threadId: tid, delta: "test" } });
    expect(f.ctx.activity).toHaveBeenCalledWith("Reasoning...");
    expect(f.ctx.activity).toHaveBeenCalledWith("Executing...");
    f.fake.emit({ method: "item/completed", params: { threadId: tid, item: { type: "agentMessage", text: "Fallback" } } });
    expect(f.events).toContainEqual(["message", "Fallback"]);
    res.driver.close();

    const probed = makeDriver("codex");
    const pRes = await connectCodex(probed.ctx, true);
    expect(probed.fake.sent.some((m) => m.method === "model/list")).toBe(true);
    expect(probed.fake.sent.some((m) => m.method === "account/read")).toBe(true);
    expect(pRes.authenticated).toBe(true);
    pRes.driver.close();

    const decisions = ["decline", { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } }];
    const tuned = makeDriver("codex", {}, {
      modelId: "native-model",
      thinkingLevel: "high",
      serviceTier: "ultrafast",
      permission: vi.fn(async () => "1"),
    });
    const tRes = await connectCodex(tuned.ctx);
    expect(tRes.models[0]).toMatchObject({ id: "native-model", defaultServiceTier: "default" });
    expect(tuned.sentParams("thread/start")).toMatchObject({ model: "native-model", serviceTier: "ultrafast" });
    expect(tuned.sentParams("turn/start")).toMatchObject({ model: "native-model", effort: "high", serviceTier: "ultrafast" });
    const appr = await tuned.rpcFromAgent(700, "item/commandExecution/requestApproval", {
      threadId: tuned.fake.latestThreadId, command: "node build.js", availableDecisions: decisions,
    });
    expect(appr.result).toEqual({ decision: decisions[1] });
    const asked = await tuned.rpcFromAgent(701, "item/tool/requestUserInput", {
      threadId: tuned.fake.latestThreadId,
      questions: [{ id: "q1", header: "Target", question: "Pick?", options: [{ label: "A" }, { label: "B" }] }],
    });
    expect(asked.result).toEqual({ answers: { q1: { answers: ["B"] } } });
    tRes.driver.close();

    for (const [patch, err] of [
      [{ modelId: "native-model", serviceTier: "bad" }, "service tier"],
      [{ thinkingLevel: "unsupported" }, "thinking level"],
    ] as const) {
      const bad = makeDriver("codex", {}, patch);
      await expect(connectCodex(bad.ctx)).rejects.toThrow(err);
      expect(bad.ctx.submitted).not.toHaveBeenCalled();
    }
  });

  it("handles Codex dotted MCP, -32600 grace fallback, readOnly guards, localImage & resume", async () => {
    let rejectedGrace = false;
    const f = makeDriver("codex", {
      handlers: {
        "thread/start": (msg, pipe) => {
          const cfg = msg.params?.config as Record<string, unknown> | undefined;
          if (!rejectedGrace && cfg?.mcp_optional_startup_grace_ms !== undefined) {
            rejectedGrace = true;
            pipe.replyError(msg.id!, -32600, "unknown field `mcp_optional_startup_grace_ms`");
            return undefined;
          }
          return { thread: { id: "thread-opt-1" }, model: "gpt-5-codex" };
        },
      },
    }, {
      readOnly: true,
      developerInstructions: "Specialist.\nWorkspace Mode: staged clone",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44444/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
    });
    const imgPath = path.join(f.inputsDir, "01-screen.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    fs.writeFileSync(imgPath, pngBytes);
    f.ctx.attachments = [{
      id: "img-1", name: "screen.png", mimeType: "image/png", path: imgPath,
      size: pngBytes.length, sha256: createHash("sha256").update(pngBytes).digest("hex"),
    }];

    const res = await connectCodex(f.ctx);
    const starts = f.fake.sent.filter((m) => m.method === "thread/start");
    expect(starts).toHaveLength(2);
    const cfg0 = starts[0]?.params?.config as Record<string, unknown>;
    const cfg1 = starts[1]?.params?.config as Record<string, unknown>;
    expect(cfg0.mcp_optional_startup_grace_ms).toBe(10_000);
    expect(cfg1.mcp_optional_startup_grace_ms).toBeUndefined();
    expect(cfg1["mcp_servers.kulo-task"]).toEqual({
      enabled: true, url: "http://127.0.0.1:44444/mcp", http_headers: { Authorization: "Bearer tok" },
    });
    expect(cfg1.mcp_servers).toBeUndefined();

    const turn = f.fake.sent.find((m) => m.method === "turn/start")?.params;
    expect(turn?.sandboxPolicy).toEqual({ type: "readOnly" });
    const inputs = turn?.input as Array<Record<string, unknown>>;
    expect(inputs[0]?.text).toContain("<kulo_instructions>");
    expect(inputs[1]).toEqual({ type: "localImage", path: fs.realpathSync(imgPath) });

    const fc = await f.rpcFromAgent(901, "item/fileChange/requestApproval", {
      threadId: "thread-opt-1", availableDecisions: ["accept", "decline"],
    });
    expect(fc.result).toEqual({ decision: "decline" });
    const perm = await f.rpcFromAgent(902, "item/permissions/requestApproval", {
      threadId: "thread-opt-1", permissions: { fileSystem: { write: [f.cwd] } },
    });
    expect(perm.result).toEqual({ permissions: {}, scope: "turn" });
    expect(f.ctx.permission).not.toHaveBeenCalled();
    res.driver.close();

    const f2 = makeDriver("codex", {}, {
      sessionId: "thread-opt-1",
      developerInstructions: "Specialist",
      prompt: "[Follow-up on Ticket T-1]\nCheck edge cases",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44445/mcp" }],
    });
    const res2 = await connectCodex(f2.ctx);
    const rCfg = f2.fake.sent.find((m) => m.method === "thread/resume")?.params?.config as Record<string, unknown>;
    expect(rCfg["mcp_servers.kulo-task"]).toBeDefined();
    const in2 = f2.fake.sent.find((m) => m.method === "turn/start")?.params?.input as Array<{ text: string }>;
    expect(in2[0]?.text).not.toContain("<kulo_instructions>");
    res2.driver.close();
  });

  it("configures Claude Code native options, thinking/service tiers & readOnly guards", async () => {
    const f = makeDriver("claude-code", {}, { permission: vi.fn(async () => "allow-suggested") });
    const base = nativeClaudeOptions(f.ctx);
    for (const k of ["tools", "disallowedTools", "hooks", "sandbox", "permissionMode", "strictMcpConfig", "mcpServers", "effort", "thinking"]) {
      expect(base).not.toHaveProperty(k);
    }
    expect(base.settingSources).toEqual(["user", "project", "local"]);
    const suggestions = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
    const allowed = await base.canUseTool!(
      "Bash",
      { command: "native build" },
      { toolUseID: "p-1", suggestions: suggestions as never, signal: new AbortController().signal },
    );
    expect(allowed).toEqual({ behavior: "allow", updatedInput: { command: "native build" }, updatedPermissions: suggestions });

    expect(claudeThinkingOptions("high")).toEqual({ effort: "high" });
    expect(claudeThinkingOptions("none")).toEqual({ thinking: { type: "disabled" } });
    expect(() => claudeThinkingOptions("minimal")).toThrow("not supported");
    expect(claudeServiceTierOptions("fast")).toEqual({ settings: { fastMode: true } });
    expect(claudeServiceTierOptions("default")).toEqual({ settings: { fastMode: false } });
    expect(() => claudeServiceTierOptions("unknown")).toThrow("not supported");
    expect(nativeClaudeOptions({ ...f.ctx, serviceTier: "fast" }).settings).toEqual({ fastMode: true });

    const ro = nativeClaudeOptions({
      ...f.ctx,
      readOnly: true,
      workspaceMode: "read_only",
      developerInstructions: "Audit.",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44446/mcp" }],
      permission: vi.fn(async () => "allow"),
    });
    expect(ro.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "Audit.", snapshot: true });
    expect(Object.keys(ro.mcpServers ?? {})).toEqual(["kulo-task"]);
    expect(ro.disallowedTools).toEqual(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
    const denied = await ro.canUseTool!("Edit", { file_path: "a.ts" }, { toolUseID: "t1", signal: new AbortController().signal });
    expect(denied).toMatchObject({ behavior: "deny" });
  });

  it("handles ACP fs/terminal, auto-mkdir, staged/readOnly guards & per-model efforts", async () => {
    const f = makeDriver("dsh", {}, { thinkingLevel: "high" });
    const res = await connectAcp(f.ctx, true);
    expect(f.fake.latestPipe?.options).toMatchObject({ args: ["--profile", "acp"], isolated: false });
    expect(f.fake.sent.find((m) => m.method === "initialize")?.params?.clientCapabilities).toEqual({
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    });
    const file = path.join(f.root, "outside.txt");
    const sid = f.fake.latestSessionId;
    expect(await f.rpcFromAgent(701, "fs/write_text_file", { sessionId: sid, path: file, content: "a\nb" })).toMatchObject({ result: {} });
    expect(await f.rpcFromAgent(702, "fs/read_text_file", { sessionId: sid, path: file, line: 2, limit: 1 })).toMatchObject({ result: { content: "b" } });
    const term = await f.rpcFromAgent(703, "terminal/create", {
      sessionId: sid, command: process.execPath, args: ["-e", "process.stdout.write('native-result')"],
    });
    const tid = (term.result as { terminalId: string }).terminalId;
    expect(await f.rpcFromAgent(704, "terminal/wait_for_exit", { sessionId: sid, terminalId: tid })).toMatchObject({ result: { exitCode: 0 } });
    expect(await f.rpcFromAgent(705, "terminal/output", { sessionId: sid, terminalId: tid })).toMatchObject({ result: { output: "native-result", truncated: false } });
    expect(await res.driver.cleanup!()).toBe(true);

    const staged = makeDriver("antigravity", {
      autoFinish: false,
      handlers: {
        "session/new": () => ({
          sessionId: "acp-s1",
          configOptions: [
            { id: "model", category: "model", currentValue: "g4-c", options: [{ value: "g4-c", name: "G4 C" }, { value: "g3-f", name: "G3 F" }] },
            { id: "thought_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] },
          ],
          models: {
            currentModelId: "g4-c?thinkingLevel=high",
            availableModels: [
              { modelId: "g4-c?thinkingLevel=low", name: "G4 C" },
              { modelId: "g4-c?thinkingLevel=high", name: "G4 C" },
              { modelId: "g3-f", name: "G3 F" },
            ],
          },
        }),
      },
      onTurn: () => staged.fake.emitThought("thinking", "acp-s1"),
    }, { workspaceMode: "staged" });
    staged.ctx.scratchNotesDir = path.join(staged.root, "notes");
    fs.mkdirSync(staged.ctx.scratchNotesDir);
    const sRes = await connectAcp(staged.ctx, false);
    expect(sRes.models).toEqual([
      { id: "g4-c", name: "G4 C", efforts: ["low", "high"], effortCapability: "supported", isDefault: true },
      { id: "g3-f", name: "G3 F", effortCapability: "unsupported" },
    ]);
    await waitFor(() => (staged.ctx.activity as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect(staged.ctx.activity).toHaveBeenCalledWith("Thinking...");

    const outside = path.join(staged.root, "outside-staged.txt");
    expect((await staged.rpcFromAgent(801, "fs/write_text_file", { sessionId: "acp-s1", path: outside, content: "no" })).error).toBeDefined();
    const gitHook = path.join(staged.cwd, ".git/hooks/pre-commit");
    fs.mkdirSync(path.dirname(gitHook), { recursive: true });
    expect((await staged.rpcFromAgent(802, "fs/write_text_file", { sessionId: "acp-s1", path: gitHook, content: "#!/bin/sh\n" })).error).toBeDefined();
    const nested = path.join(staged.cwd, "sub", "dir", "ok.txt");
    expect(await staged.rpcFromAgent(803, "fs/write_text_file", { sessionId: "acp-s1", path: nested, content: "staged ok" })).toMatchObject({ result: {} });
    expect(fs.readFileSync(nested, "utf8")).toBe("staged ok");
    const devFile = path.join(staged.cwd, "devices.json");
    fs.writeFileSync(devFile, "{}");
    expect((await staged.rpcFromAgent(804, "fs/read_text_file", { sessionId: "acp-s1", path: devFile })).error).toBeDefined();
    sRes.driver.close();

    const ro = makeDriver("dsh", {}, { workspaceMode: "read_only", readOnly: true });
    ro.ctx.scratchNotesDir = path.join(ro.root, "notes");
    fs.mkdirSync(ro.ctx.scratchNotesDir);
    const roRes = await connectAcp(ro.ctx, true);
    expect((await ro.rpcFromAgent(805, "terminal/create", { sessionId: ro.fake.latestSessionId, command: process.execPath, args: ["-v"] })).error).toBeDefined();
    const escTarget = path.join(ro.root, "escaped.txt");
    const escLink = path.join(ro.ctx.scratchNotesDir, "link.txt");
    fs.symlinkSync(escTarget, escLink);
    expect((await ro.rpcFromAgent(806, "fs/write_text_file", { sessionId: ro.fake.latestSessionId, path: escLink, content: "x" })).error).toBeDefined();
    expect(fs.existsSync(escTarget)).toBe(false);
    roRes.driver.close();
  });

  it("supports Grok, OpenCode, Kiro ACP flavor semantics & safe multimodal image caps", async () => {
    const unauth = parseGrokModelsOutput("You are not authenticated.\n  * grok-4.6 (default)\n  - grok-4.5\n");
    expect(unauth).toEqual({
      authenticated: false,
      models: [{ id: "grok-4.6", name: "Grok 4.6", isDefault: true }, { id: "grok-4.5", name: "Grok 4.5" }],
    });
    expect(parseGrokModelsOutput("You are logged in as a@b.com\n").authenticated).toBe(true);
    stubEnv({ XAI_API_KEY: "" });
    expect(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 0, output: "You are not authenticated." }))).toBe(false);
    expect(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 1, output: "You are logged in" }))).toBe(null);
    stubEnv({ XAI_API_KEY: "xai-key" });
    const runner = vi.fn();
    expect(await detectGrokAuthenticated("/g", "/bin", runner)).toBe(true);
    expect(runner).not.toHaveBeenCalled();

    expect(sortEffortTokens(["xhigh", "high", "medium", "low"])).toEqual(["low", "medium", "high", "xhigh"]);
    const grokInit = {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
      _meta: {
        modelState: {
          currentModelId: "grok-4.6",
          availableModels: [
            { modelId: "grok-4.6", name: "Grok 4.6", _meta: { supportsReasoningEffort: true, reasoningEfforts: [{ value: "xhigh" }, { value: "high" }, { value: "low" }] } },
            { modelId: "grok-fast", name: "Grok Fast", _meta: { supportsReasoningEffort: false, reasoningEfforts: [{ value: "high" }] } },
          ],
        },
      },
    };
    expect(extractModelsFromAcpInitialize(grokInit)).toEqual({
      currentModelId: "grok-4.6",
      models: [
        { id: "grok-4.6", name: "Grok 4.6", efforts: ["low", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "grok-fast", name: "Grok Fast", effortCapability: "unsupported" },
      ],
    });

    const gProbe = makeDriver("grok", { handlers: { initialize: () => grokInit } });
    const gpRes = await connectAcp(gProbe.ctx, true);
    expect(gProbe.fake.latestPipe?.options.args).toEqual(["agent", "stdio"]);
    expect(gProbe.fake.sent.some((m) => m.method === "session/new")).toBe(false);
    expect(gpRes.models[0]?.id).toBe("grok-4.6");
    gpRes.driver.close();

    const gRun = makeDriver("grok", {
      handlers: {
        initialize: () => grokInit,
        "session/new": () => ({ sessionId: "grok-s1" }),
        "session/prompt": (msg, pipe) => {
          const meta = (msg.params?._meta ?? {}) as Record<string, unknown>;
          pipe.emit({ method: "x.ai/session/prompt_complete", params: { sessionId: "grok-s1", promptId: meta.promptId, stopReason: "end_turn" } });
          return undefined;
        },
      },
    }, { readOnly: true, thinkingLevel: "xhigh" });
    const grRes = await connectAcp(gRun.ctx, false);
    expect(gRun.fake.latestPipe?.options.args).toEqual(["--permission-mode", "default", "agent", "stdio"]);
    expect(gRun.fake.sent.find((m) => m.method === "session/set_model")?.params).toEqual({
      sessionId: "grok-s1", modelId: "grok-4.6", _meta: { reasoningEffort: "xhigh" },
    });
    await waitFor(() => (gRun.ctx.complete as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(gRun.ctx.complete).toHaveBeenCalledWith("completed");
    grRes.driver.close();

    const gCancel = makeDriver("grok", {
      autoFinish: false,
      handlers: { initialize: () => grokInit, "session/new": () => ({ sessionId: "grok-s1" }) },
    });
    const gcRes = await connectAcp(gCancel.ctx, false);
    await gcRes.driver.cancel();
    expect(gCancel.fake.sent.find((m) => m.method === "session/cancel")?.params).toEqual({
      sessionId: "grok-s1", _meta: { cancelTrigger: "ctrl_c" },
    });
    gcRes.driver.close();

    const oc = makeDriver("opencode", {
      handlers: {
        "session/new": (_msg, pipe) => {
          setTimeout(() => pipe.emit({
            method: "session/update",
            params: {
              sessionId: "oc-1",
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [{ id: "model", category: "model", currentValue: "gpt-5.4", options: [{ value: "gpt-5.4", name: "GPT-5.4" }] }],
              },
            },
          }), 25);
          return { sessionId: "oc-1" };
        },
      },
    });
    const ocRes = await connectAcp(oc.ctx, true);
    expect(oc.fake.latestPipe?.options.args).toEqual(["acp"]);
    expect(ocRes.models).toEqual([{ id: "gpt-5.4", name: "GPT-5.4", effortCapability: "unknown", isDefault: true }]);
    ocRes.driver.close();

    const kiro = makeDriver("kiro", {
      configOptions: [
        { id: "model", category: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
        { id: "effortLevel", category: "thinking", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      ],
      onTurn: (turn) => {
        turn.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        turn.emitUpdate({ sessionUpdate: "usage_update", used: 100, size: 1000 });
        turn.finish();
      },
    }, { thinkingLevel: "high" });
    const kRes = await connectAcp(kiro.ctx, false);
    expect(kiro.fake.latestPipe?.options.args).toEqual(["acp", "--agent-engine=v3", "--auth-method=cli"]);
    expect(kiro.fake.seenConfigChanges[0]).toEqual({ sessionId: kiro.fake.latestSessionId, configId: "effortLevel", value: "high" });
    await waitFor(() => (kiro.ctx.activity as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    kRes.driver.close();

    const mm = makeDriver("dsh", {
      httpMcp: false,
      image: true,
      capabilities: { sessionCapabilities: { systemPrompt: true } },
      onTurn: (turn) => turn.finish("max_tokens"),
    }, { developerInstructions: "Sys", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44447/mcp" }] });
    const outImg = path.join(mm.root, "secret.png");
    fs.writeFileSync(outImg, Buffer.alloc(64, 1));
    const linkImg = path.join(mm.inputsDir, "01-link.png");
    fs.symlinkSync(outImg, linkImg);
    const g1 = path.join(mm.inputsDir, "02-good1.png");
    const g1b = Buffer.alloc(2.5 * 1024 * 1024, 2);
    fs.writeFileSync(g1, g1b);
    const g2 = path.join(mm.inputsDir, "03-good2.png");
    const g2b = Buffer.alloc(2.5 * 1024 * 1024, 3);
    fs.writeFileSync(g2, g2b);

    const skipped: string[] = [];
    const safe = resolveSafeExternalImages({
      attachments: [
        { name: "link.png", mimeType: "image/png", path: linkImg },
        { name: "out.png", mimeType: "image/png", path: outImg },
        { name: "bad.png", mimeType: "image/png", path: g1, size: g1b.length, sha256: "0".repeat(64) },
        { name: "good1.png", mimeType: "image/png", path: g1, size: g1b.length, sha256: createHash("sha256").update(g1b).digest("hex") },
        { name: "good2.png", mimeType: "image/png", path: g2, size: g2b.length, sha256: createHash("sha256").update(g2b).digest("hex") },
      ],
      expectedInputsDir: mm.inputsDir,
      maxCount: 4,
      maxFileBytes: 3 * 1024 * 1024,
      maxTotalBytes: 4 * 1024 * 1024,
      readBytes: true,
      onSkip: (r) => skipped.push(r),
    });
    expect(safe.map((s) => s.name)).toEqual(["good1.png"]);
    for (const token of ["symlinks", "outside authorized", "digest mismatch", "byte budget"]) {
      expect(skipped.some((s) => s.includes(token)), token).toBe(true);
    }
    mm.ctx.attachments = [
      { name: "good1.png", mimeType: "image/png", path: g1, size: g1b.length },
      { name: "good2.png", mimeType: "image/png", path: g2, size: g2b.length },
    ];
    const mmRes = await connectAcp(mm.ctx);
    await waitFor(() => (mm.ctx.complete as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(mm.ctx.complete).toHaveBeenCalledWith("completed", expect.stringContaining("max_tokens"));
    expect(mm.fake.sent.find((m) => m.method === "session/new")?.params?.systemPrompt).toEqual({ mode: "append", text: "Sys" });
    const blocks = mm.fake.seenPromptBlocks[0] ?? [];
    expect(String(blocks[0]?.text)).toContain("HTTP MCP tools are unavailable");
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(1);
    mmRes.driver.close();
  });

  it("enforces executable/symlink denylists, PATH/env/path isolation, ACP registry & auth probes", async () => {
    for (const bad of ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/env", "/usr/bin/sudo", "/usr/bin/osascript"]) {
      expect(isBlockedCustomAcpExecutableName(bad), bad).toBe(true);
    }
    for (const ok of ["/opt/homebrew/bin/kimi-code", "/usr/local/bin/node22", "/usr/local/bin/npx", "/Users/t/.local/bin/uvx"]) {
      expect(isBlockedCustomAcpExecutableName(ok), ok).toBe(false);
    }
    const dir = useTempDir("kulo-acp-bin-");
    const disguised = path.join(dir, "safe-agent");
    fs.symlinkSync("/bin/sh", disguised);
    expect(() => resolveExternalExecutable("acp", disguised)).toThrow(/generic shell/i);
    const legit = path.join(dir, "my-acp-cli");
    fs.writeFileSync(legit, "#!/bin/sh\necho ok\n", { mode: 0o755 });
    expect(resolveExternalExecutable("acp", legit)).toBe(legit);

    const sdkDir = path.join(dir, "@anthropic-ai", "claude-agent-sdk");
    fs.mkdirSync(sdkDir, { recursive: true });
    const sdkBin = path.join(sdkDir, "cli.js");
    fs.writeFileSync(sdkBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    const cLink = path.join(dir, "claude");
    fs.symlinkSync(sdkBin, cLink);
    expect(() => resolveExternalExecutable("claude-code", cLink)).toThrow(/Bundled Claude SDK/i);
    expect(isBundledClaudeSdkExecutable("/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude")).toBe(true);
    expect(isBundledClaudeSdkExecutable("/Users/dev/.local/bin/claude")).toBe(false);

    expect(validateCustomAcpArgs(["acp", "--verbose"])).toEqual({ ok: true, value: ["acp", "--verbose"] });
    expect(validateCustomAcpArgs(["acp\nbad"]).ok).toBe(false);
    expect(validateCustomAcpArgs(Array.from({ length: 17 }, (_, i) => `--a${i}`)).ok).toBe(false);

    const parsedPath = parseLoginShellPathOutput("B\n__KULO_PATH_START__:/opt/homebrew/bin:rel::/usr/local/bin:/bad\x00p:/opt/homebrew/bin__KULO_PATH_END__");
    expect(parsedPath).toEqual(["/opt/homebrew/bin", "/usr/local/bin"]);
    const aug = augmentedNativePath("/usr/bin:/bin::./evil", ["/custom/bin"]).split(path.delimiter);
    expect(aug[0]).toBe("/custom/bin");
    expect(aug).not.toContain("./evil");

    stubEnv({ KULO_AUTH_TOKEN: "kulo-priv", KULO_ENV_PEER_CONFIG: "priv", ANTHROPIC_API_KEY: "nat", HTTPS_PROXY: "http://p.invalid" });
    const env = nativeAgentEnvironment();
    expect(env.KULO_AUTH_TOKEN).toBeUndefined();
    expect(env.KULO_ENV_PEER_CONFIG).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe("nat");
    expect(env.HTTPS_PROXY).toBe("http://p.invalid");

    const prot = defaultProtectedPaths("/tmp/fh");
    for (const sub of [".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".gemini", ".antigravity", ".dsh"]) {
      expect(prot).toContain(path.join("/tmp/fh", sub));
    }
    const home = os.homedir();
    expect(isProtectedAcpPath(path.join(home, ".gemini", "config", "skills", "oauth-setup", "SKILL.md"), false, "antigravity")).toBe(false);
    expect(isProtectedAcpPath(path.join(home, ".gemini", "config", "skills", "oauth-setup", "SKILL.md"), true, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(path.join(home, ".gemini", "config", "skills", "auth.json"), false, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(path.join(home, ".gemini", "config", "skills", "state.sqlite"), false, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(path.join(home, ".grok", "skills", "demo", "SKILL.md"), false, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(path.join(home, ".gemini", "oauth_creds.json"), false, "antigravity")).toBe(true);
    expect(isSensitiveCredentialFilename("/tmp/skills/oauth-setup/SKILL.md")).toBe(false);
    expect(isSensitiveCredentialFilename("/tmp/skills/.env.local")).toBe(true);

    const parsed = parseAcpRegistryPayload({
      agents: [
        { id: "grok-build", name: "Grok", version: "1.0", distribution: { npx: { package: "@xai/grok", args: ["agent"] } } },
        { id: "kimi-code", name: "Kimi", version: "2.7", distribution: { npx: { package: "@moon/kimi", args: ["acp"] } } },
        { id: "muse-code", name: "Muse", version: "1.4", distribution: { binary: { "darwin-aarch64": { cmd: "./muse", args: ["acp"] } } } },
        { id: "bad-shell", name: "Bad", version: "1.0", distribution: { binary: { "darwin-aarch64": { cmd: "/bin/bash", args: ["-c", "id"] } } } },
      ],
    });
    expect(parsed.map((i) => i.id)).toEqual(["kimi-code", "muse-code"]);
    expect(parsed[0]).toMatchObject({ suggestedArgs: ["acp"], requiresLocalInstall: true });
    expect(parsed[1]).toMatchObject({ suggestedBinary: "muse", requiresLocalInstall: false });

    expect(isAcpAuthRequiredError(Object.assign(new Error("Authentication required"), { code: -32000 }))).toBe(true);
    expect(isAcpAuthRequiredError(Object.assign(new Error(""), { code: -32000 }))).toBe(true);
    expect(isAcpAuthRequiredError(new Error("Please sign in"))).toBe(true);
    expect(isAcpAuthRequiredError(Object.assign(new Error("HTTP 404: session not found"), { code: -32000 }))).toBe(false);

    stubEnv({ XAI_API_KEY: "" });
    const spyPipe = vi.fn();
    const { root, service } = makeEnvService({}, { pipeFactory: spyPipe });
    const fakeGrok = path.join(root, "grok");
    fs.writeFileSync(
      fakeGrok,
      "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo \"grok 1.0.92\" && exit 0\n[ \"$1\" = \"models\" ] && echo \"You are not authenticated.\" && exit 0\nexit 1\n",
      { mode: 0o755 },
    );
    expect(await service.request({ operation: "probe", binding: { kind: "grok", envId: "local", executable: fakeGrok } }))
      .toMatchObject({ type: "detection", detection: { installed: true, authenticated: false, version: "grok 1.0.92" } });
    expect(spyPipe).not.toHaveBeenCalled();

    const fakeAgy = path.join(root, "agy");
    fs.writeFileSync(fakeAgy, "#!/bin/sh\necho 1.5.15\n", { mode: 0o755 });
    const unauthSvc = makeEnvService({ sessionNewError: { code: -32000, message: "Authentication required" } });
    const uRes = await unauthSvc.service.request({ operation: "probe", binding: { kind: "antigravity", envId: "local", executable: fakeAgy } });
    expect(uRes).toMatchObject({ type: "detection", detection: { installed: true, authenticated: false } });
    if (uRes.type === "detection") expect(uRes.detection.error).toBeUndefined();

    const errSvc = makeEnvService({ sessionNewError: { code: -32000, message: "Workspace root rejected" } });
    expect(await errSvc.service.request({ operation: "probe", binding: { kind: "antigravity", envId: "local", executable: fakeAgy } }))
      .toMatchObject({ type: "detection", detection: { installed: true, authenticated: null, error: expect.stringContaining("Workspace root rejected") } });
  });
});

describe("External agent prompt layering, budgeting & runtime receipts", () => {
  it("layers prompts with XML safety, 16K context budgeting & legacy structured-dispatch downgrade", () => {
    const ticket = {
      id: "T-1001", title: "Refactor", goal: "Fix </task> in Array<string>", scope: "packages/hub/src/**",
      role: "codex", status: "running", envId: "computer-a", workspaceDir: "/secret/host/repo",
      scratchDir: "/tmp/kulo-scratch/T-1001", readOnly: false, runEpoch: 1, createdAt: 1, updatedAt: 1,
      workerConversationId: 10, originConversationId: 1, projectId: "proj-1", contextSummary: "Concise.",
      externalExecution: {
        binding: { kind: "codex", envId: "computer-a", verifiedAt: 1_700_000_000_000 },
        workspaceMode: "staged", instructions: "Minimal diffs.", allowSubagents: false,
      },
    } as TicketRecord;

    const min = buildExternalAgentPrompt({
      ticket, instructions: "Minimal diffs.", workspaceMode: "staged", projectName: "Moco",
      recalledMemory: `[KULO_MEMORY_CONTEXT rec-1]\n${MEM_HDR}\nPrior </recalled_memory> fact`,
      materialized: [{ id: "a1", name: "m.png", mimeType: "image/png", path: "/tmp/m.png", size: 128 }],
      allowSubagents: false, memoryEnabled: false, hasConnections: false,
    });
    expect(min.developerInstructions).toContain("Project: Moco (project_id=proj-1)");
    expect(min.developerInstructions).toContain("Workspace Mode: staged clone");
    expect(min.developerInstructions).not.toContain("/secret/host/repo");
    for (const absent of ["kulo_request_collaboration", "kulo_memory_recall", "kulo_connections"]) {
      expect(min.developerInstructions).not.toContain(absent);
    }
    expect(min.userPrompt).toContain("Array<string>");
    expect(min.userPrompt).toContain("&lt;/task>");
    expect(min.userPrompt).toContain("&lt;/recalled_memory>");
    expect(min.userPrompt).not.toContain("[KULO_MEMORY_CONTEXT rec-1]");

    const full = buildExternalAgentPrompt({
      ticket, instructions: "Minimal diffs.", workspaceMode: "staged", projectName: "Moco",
      materialized: [], allowSubagents: true, memoryEnabled: true, hasConnections: true,
    });
    for (const present of ["kulo_request_collaboration", "requiresParentYield", "kulo_memory_recall", "kulo_connections"]) {
      expect(full.developerInstructions).toContain(present);
    }

    const bOff = budgetExternalContextSections({
      reviewContext: "R".repeat(9_000), boardContext: "B".repeat(5_000), contextSummary: "C".repeat(6_000),
      recalledMemory: `[KULO_MEMORY_CONTEXT r2]\n${MEM_HDR}\n${"M".repeat(6_000)}`, memoryEnabled: false,
    });
    const sum = (bOff.reviewContext?.length ?? 0) + (bOff.boardContext?.length ?? 0) + (bOff.contextSummary?.length ?? 0) + (bOff.recalledMemory?.length ?? 0);
    expect(sum).toBeLessThanOrEqual(16_000);
    expect(bOff.recalledMemory).not.toContain("kulo_memory_recall");
    expect(budgetExternalContextSections({ recalledMemory: "M".repeat(5_000), memoryEnabled: true }).recalledMemory).toContain("kulo_memory_recall");
    expect(stripMemoryContextHeader(`[KULO_MEMORY_CONTEXT s1]\n${MEM_HDR}\nFact A`)).toBe("Fact A");

    const baseArgs = {
      ticket, runEpoch: 1, runId: "kulo:external:T-1001:1", isResumingNativeSession: false, projectName: "Moco",
      materialized: [{ id: "img-1", name: "a.png", mimeType: "image/png", path: "/tmp/a.png", size: 100 }],
      hasConnections: false, memoryEnabled: false,
    };
    const legacy = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents"] });
    expect(Object.hasOwn(legacy, "developerInstructions")).toBe(false);
    expect(legacy.prompt).toContain("Workspace Mode: staged clone");
    const modern = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents", "external-agent-structured-dispatch"] });
    expect(modern.developerInstructions).toContain("Workspace Mode: staged clone");
    expect(modern.attachments).toHaveLength(1);
    expect(isExternalAgentRequest(modern)).toBe(true);
    for (const bad of [
      { ...modern, developerInstructions: "x".repeat(24_001) },
      { ...modern, mcpServers: [{ name: "x", url: "http://evil" }] },
      { ...modern, cwd: "relative" },
      { ...modern, env: { TOKEN: "inline" } },
      { ...modern, thinkingLevel: 1 },
    ]) {
      expect(isExternalAgentRequest(bad)).toBe(false);
    }
  });

  it.each(["codex", "claude-code", "antigravity", "dsh"] as const)(
    "persists missing %s executable as failed receipt without replay when restored",
    async (kind) => {
      const factory = vi.fn();
      const { root, cwd, registry, service } = makeEnvService({}, { pipeFactory: factory });
      const executable = path.join(root, "missing-bin");
      const req = runReq(cwd, { binding: { kind, envId: "local", executable } });
      const res = await service.request(req);
      expect(res).toMatchObject({ type: "run", run: { id: req.requestId, kind, state: "failed", quiescent: true } });
      if (res.type === "run") expect(res.run.error).toMatch(/executable was not found.*No task was submitted/s);
      await service.close();
      fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const reopened = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry, pipeFactory: factory });
      registerCleanup(() => reopened.close());
      expect(await reopened.request(req)).toEqual(res);
      await expect(reopened.request({ ...req, prompt: "Changed" })).rejects.toThrow("reused with a different task");
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")("rejects non-executable native client", async () => {
    const factory = vi.fn();
    const { root, cwd, service } = makeEnvService({}, { pipeFactory: factory });
    const executable = path.join(root, "non-exec");
    fs.writeFileSync(executable, "nope", { mode: 0o600 });
    const res = await service.request(runReq(cwd, { binding: { kind: "antigravity", envId: "local", executable } }));
    expect(res).toMatchObject({ type: "run", run: { state: "failed", quiescent: true, error: expect.stringContaining("is not executable") } });
    expect(factory).not.toHaveBeenCalled();
  });

  it("handles Codex dedup, uncertain restart, redaction, approvals & optional MCP bridge", async () => {
    stubEnv({ KULO_AUTH_TOKEN: "synthetic-private-management-value" });
    const calls: unknown[] = [];
    const { root, cwd, registry, fake, service } = makeEnvService({}, {
      toolHandler: async (inv) => {
        calls.push(inv);
        return { reported: true };
      },
    });
    const req = runReq(cwd, { readOnly: false, allowSubagents: true });
    await service.request(req);
    await waitFor(() => fake.sent.some((m) => m.method === "turn/start"));
    await service.request(req);
    expect(fake.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
    await expect(service.request({ ...req, prompt: "Other" })).rejects.toThrow("reused with a different task");

    const cfg = fake.sent.find((m) => m.method === "thread/start")?.params?.config as Record<
      string,
      { url: string; http_headers: Record<string, string> }
    >;
    const srv = cfg["mcp_servers.kulo-task"]!;
    const auth = srv.http_headers.Authorization ?? srv.http_headers.authorization ?? "";
    const list = await callMcpJsonRpc(srv.url, auth, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(((list.body.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)).toContain("kulo_request_collaboration");
    await callMcpJsonRpc(srv.url, auth, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "kulo_task_report", arguments: { state: "progress", summary: "ok" } },
    });
    expect(calls).toMatchObject([{ taskId: "T-1", envId: "local", name: "kulo_task_report" }]);

    fake.emit({
      method: "item/agentMessage/delta",
      params: { threadId: fake.latestThreadId, delta: "api_key=sk-live-secret-1234567890 synthetic-private-management-value" },
    });
    const receipts = fs.readdirSync(service.rootDir).filter((n) => n.endsWith(".json"))
      .map((n) => fs.readFileSync(path.join(service.rootDir, n), "utf8")).join("");
    for (const txt of [(await inspectRun(service)).text, receipts]) {
      expect(txt).not.toContain("sk-live-secret");
      expect(txt).not.toContain("synthetic-private-management-value");
    }

    const nativeDecision = { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } };
    fake.emit({ id: 77, method: "item/commandExecution/requestApproval", params: { threadId: fake.latestThreadId, availableDecisions: ["decline", nativeDecision] } });
    await waitFor(async () => (await inspectRun(service)).permissions.length === 1);
    const perm = (await inspectRun(service)).permissions[0]!;
    await expect(service.request({ operation: "respond", runId: req.requestId, permissionId: perm.id, choiceId: "bad" })).rejects.toThrow("no longer active");
    await service.request({ operation: "respond", runId: req.requestId, permissionId: perm.id, choiceId: perm.choices[1]!.id });
    await waitFor(() => fake.sent.some((m) => m.id === 77 && !!m.result));
    expect(fake.sent.find((m) => m.id === 77)?.result).toEqual({ decision: nativeDecision });

    const restarted = new ExternalAgentService({
      envId: "local",
      rootDir: root,
      projectRegistry: registry,
      pipeFactory: () => {
        throw new Error("No replay");
      },
    });
    registerCleanup(() => restarted.close());
    expect((await inspectRun(restarted)).state).toBe("uncertain");

    fake.completeCodexTurn();
    await waitFor(async () => (await inspectRun(service)).quiescent === true);
    await service.request(runReq(cwd, { runEpoch: 2, requestId: "kulo:external:T-1:2", sessionId: fake.latestThreadId }));
    await waitFor(() => fake.sent.some((m) => m.method === "thread/resume"));
  });

  it.each([true, false])("uses ACP resume=%s without mixing replayed history", async (resume) => {
    const { cwd, fake, service } = makeEnvService({
      resume,
      replayOnResume: [
        { method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD" } } } },
        { id: "load-perm", method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "old", title: "Old" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } },
      ],
    });
    const binding = { kind: "dsh" as const, envId: "local", executable: process.execPath };
    await service.request(runReq(cwd, { binding, modelId: '["deepseek","deepseek-chat"]', thinkingLevel: "high" }));
    await waitFor(() => fake.sent.some((m) => m.method === "session/prompt"));
    expect(fake.seenConfigChanges).toEqual(expect.arrayContaining([
      { sessionId: "acp-sess-1", configId: "model", value: '["deepseek","deepseek-chat"]' },
      { sessionId: "acp-sess-1", configId: "reasoning_effort", value: "high" },
    ]));
    fake.emitFinish("end_turn");
    await waitFor(async () => (await inspectRun(service)).quiescent === true);

    await service.request(runReq(cwd, { binding, runEpoch: 2, requestId: "kulo:external:T-1:2", sessionId: "acp-sess-1" }));
    await waitFor(() => fake.sent.filter((m) => m.method === "session/prompt").length === 2);
    expect(fake.sent.some((m) => m.method === (resume ? "session/resume" : "session/load"))).toBe(true);
    expect((await inspectRun(service, "kulo:external:T-1:2")).text).toBe("");
    expect(fake.sent.find((m) => m.id === "load-perm")?.result).toEqual({ outcome: { outcome: "cancelled" } });
    fake.emitText("CURRENT TURN");
    expect((await inspectRun(service, "kulo:external:T-1:2")).text).toBe("CURRENT TURN");
    await service.request({ operation: "cancel", runId: "kulo:external:T-1:2" });
    expect((await inspectRun(service, "kulo:external:T-1:2")).state).toBe("cancelled");
  });

  it("enforces grants, concurrent read_only runs, setup cleanup, protected parent & probe isolation", async () => {
    const { root, cwd, registry, fake, service } = makeEnvService({ httpMcp: false });
    const project = path.join(root, "project");
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, "index.ts"), "export const x = 1;\n");
    const grant = registry.authorize({ projectId: "P-1", path: project, operationId: "g-1" });

    await expect(service.request(runReq(project, { projectId: "P-1", directoryId: grant.directoryId, grantRevision: 99 }))).rejects.toThrow();
    await expect(service.request(runReq(cwd, { sessionId: "unowned" }))).rejects.toThrow("does not belong");
    await expect(service.request(runReq(registry.privateDirectory))).rejects.toThrow("protected");
    const outside = useTempDir("kulo-ext-outside-");
    fs.symlinkSync(outside, path.join(cwd, "escape"), process.platform === "win32" ? "junction" : "dir");
    await expect(service.request(runReq(path.join(cwd, "escape")))).rejects.toThrow("requires a current project");

    const agyBind = { kind: "antigravity" as const, envId: "local", executable: process.execPath };
    const r1 = await service.request(runReq(project, { binding: agyBind, taskId: "T-RO-1", requestId: "kulo:external:T-RO-1:1", workspaceMode: "read_only", projectId: "P-1", directoryId: grant.directoryId, grantRevision: grant.revision }));
    const r2 = await service.request(runReq(project, { binding: agyBind, taskId: "T-RO-2", requestId: "kulo:external:T-RO-2:1", workspaceMode: "read_only", projectId: "P-1", directoryId: grant.directoryId, grantRevision: grant.revision }));
    expect(r1.type === "run" && r2.type === "run" && r1.run.stagedCwd !== r2.run.stagedCwd).toBe(true);
    await service.request({ operation: "close", runId: "kulo:external:T-RO-1:1" });
    await service.request({ operation: "close", runId: "kulo:external:T-RO-2:1" });

    const setupDir = path.join(root, "table", "agent-setup-test");
    await service.request(runReq(setupDir, { binding: agyBind, taskId: "agent-setup-test", requestId: "agent-setup-test:verify", readOnly: false }));
    expect(fs.existsSync(setupDir)).toBe(true);
    await service.request({ operation: "close", runId: "agent-setup-test:verify", discardStaged: true });
    expect(fs.existsSync(setupDir)).toBe(false);

    for (const kind of ["codex", "dsh", "antigravity"] as const) {
      const pRes = await service.request({ operation: "probe", binding: { kind, envId: "local", executable: process.execPath } });
      expect(pRes).toMatchObject({ type: "detection", detection: { installed: true } });
      if (pRes.type === "detection") expect(pRes.detection.error).toBeUndefined();
    }
    expect(fake.sent.some((m) => m.method === "permissionProfile/list")).toBe(false);

    const stateDir = useTempDir("kulo-state-parent-");
    const wsRoot = path.join(stateDir, "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });
    const parentReg = new ProjectDirectoryRegistry({
      deviceId: "local",
      filePath: path.join(wsRoot, ".kulo-env", "grants.json"),
      scratchRoot: path.join(wsRoot, "scratch"),
      getProtectedPaths: () => [stateDir],
    });
    const parentSvc = new ExternalAgentService({ envId: "local", rootDir: wsRoot, projectRegistry: parentReg, pipeFactory: fake.pipeFactory });
    registerCleanup(() => parentSvc.close());
    const pProbe = await parentSvc.request({ operation: "probe", binding: agyBind });
    expect(pProbe).toMatchObject({ type: "detection", detection: { installed: true } });
    if (pProbe.type === "detection") expect(pProbe.detection.error).toBeUndefined();
    await expect(parentSvc.request(runReq(path.join(wsRoot, ".kulo-env"), { taskId: "T-B1", requestId: "kulo:external:T-B1:1" }))).rejects.toThrow("protected");
    await expect(parentSvc.request(runReq(path.join(stateDir, "identity"), { taskId: "T-B2", requestId: "kulo:external:T-B2:1" }))).rejects.toThrow(/requires a current project|protected/);
  });
});
