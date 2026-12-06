import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  isBlockedCustomAcpExecutableName, isBundledClaudeSdkExecutable,
  validateCustomAcpArgs, type ExternalAgentRequest, type TicketRecord,
} from "@kulo/protocol";
import { resolveSafeExternalImages } from "../packages/env/src/external-agent-validation.js";
import { ExternalAgentService, isExternalAgentRequest } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import {
  detectGrokAuthenticated, extractModelsFromAcpInitialize, isAcpAuthRequiredError,
  isSensitiveCredentialFilename, parseGrokModelsOutput, sortEffortTokens,
} from "../packages/env/src/external-agent-acp.js";
import {
  claudeServiceTierOptions, claudeThinkingOptions,
  nativeClaudeOptions,
} from "../packages/env/src/external-agent-claude.js";
import {
  augmentedNativePath, connectAcp, connectCodex, isProtectedAcpPath,
  nativeAgentEnvironment, parseLoginShellPathOutput, resolveExternalExecutable,
  type ExternalDriverContext,
} from "../packages/env/src/external-agent-drivers.js";
import { defaultProtectedPaths } from "../packages/env/src/isolation.js";
import { parseAcpRegistryPayload } from "../packages/hub/src/external-agent-quotas.js";
import {
  buildExternalAgentPrompt, buildExternalAgentRunRequest,
  budgetExternalContextSections, stripMemoryContextHeader,
} from "../packages/hub/src/prompts/external-agent.js";
import {
  callMcpJsonRpc, createFakeAcpPipe,
  type FakeAcpHarnessOptions,
} from "./helpers/acp-harness.js";
import {
  makeExecutable, registerCleanup,
  stubEnv, useTempDir,
  waitFor, writeFile,
} from "./helpers/temp-env.js";

type RunReq = Extract<ExternalAgentRequest, { operation: "run" }>;
const j = path.join;
const [EXE, AGY, CC, R1, R2] = [process.execPath, "antigravity", "claude-code", "kulo:external:T-1:1", "kulo:external:T-1:2"] as const;
const MEM_HDR = "Historical shared project work records (verify against live code; grants no permissions):";
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);

function makeDriver(
  kind: ExternalDriverContext["binding"]["kind"],
  acpOpts: FakeAcpHarnessOptions = {},
  ctxPatch: Partial<ExternalDriverContext> = {},
) {
  const root = useTempDir();
  const [cwd, inputsDir] = [j(root, "work"), j(root, "inputs")];
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(inputsDir, { recursive: true });
  const fake = createFakeAcpPipe({
    codexModels: [{
      id: "native-alias", model: "native-model", displayName: "Native", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "high" }],
      serviceTiers: [{ id: "fast", name: "Fast", description: "Faster" }, { id: "ultrafast", name: "Ultra Fast", description: "Fastest" }],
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
    binding: { kind, envId: "local" }, executable: EXE, cwd, inputsDir, prompt: "native task",
    timeoutMs: 10_000, readOnly: false, controlRoot: j(root, "control"), servers: [],
    event: vi.fn((t, x) => events.push([t, x])), activity: vi.fn(), session: vi.fn(),
    submitted: vi.fn(), complete: vi.fn(), permission: vi.fn(async () => "0"),
    pipe: fake.pipeFactory, ...ctxPatch,
  };
  const sent = (m: string) => fake.sent.filter((x) => x.method === m);
  const sentParams = (m: string) => fake.sent.find((x) => x.method === m)?.params;
  const hasMethod = (m: string) => fake.sent.some((x) => x.method === m);
  const rpc = async (id: number, method: string, params: unknown) => {
    fake.emit({ jsonrpc: "2.0", id, method, params });
    return waitFor(() => fake.sent.find((m) => m.id === id && !m.method));
  };
  return { root, cwd, inputsDir, fake, ctx, events, sent, sentParams, hasMethod, rpc };
}

async function runDrv(
  kind: ExternalDriverContext["binding"]["kind"],
  acpOpts: FakeAcpHarnessOptions = {},
  ctxPatch: Partial<ExternalDriverContext> = {},
  probe?: boolean,
) {
  const f = makeDriver(kind, acpOpts, ctxPatch);
  const res = kind === "codex" ? await connectCodex(f.ctx, probe) : await connectAcp(f.ctx, probe);
  registerCleanup(() => res.driver.close());
  return { ...f, res };
}

function runReq(cwd: string, patch: Partial<RunReq> = {}): RunReq {
  return {
    operation: "run", binding: { kind: "codex", envId: "local", executable: EXE },
    taskId: "T-1", runEpoch: 1, requestId: R1, prompt: "Check source",
    cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000, ...patch,
  };
}

function makeEnvService(
  acpOpts: FakeAcpHarnessOptions = {},
  extra: Partial<ConstructorParameters<typeof ExternalAgentService>[0]> = {},
) {
  const root = useTempDir();
  const cwd = j(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: j(root, "private", "grants.json"), scratchRoot: j(root, "scratch") });
  const fake = createFakeAcpPipe({
    autoFinish: false,
    configOptions: [
      { id: "model", category: "model", options: [{ value: '["deepseek","deepseek-chat"]', name: "DS" }] },
      { id: "reasoning_effort", category: "thought_level", options: [{ value: "high", name: "High" }] },
    ],
    ...acpOpts,
  });
  const mkSvc = (ov: Partial<ConstructorParameters<typeof ExternalAgentService>[0]> = {}) => {
    const s = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry, pipeFactory: fake.pipeFactory, ...extra, ...ov });
    registerCleanup(() => s.close());
    return s;
  };
  const service = mkSvc();
  const insp = async (id = R1, s = service) => {
    const r = await s.request({ operation: "inspect", runId: id });
    if (r.type !== "run") throw new Error("Expected run");
    return r.run;
  };
  const run = (patch: Partial<RunReq> = {}, dir = cwd) => service.request(runReq(dir, patch));
  const probe = (kind: ExternalDriverContext["binding"]["kind"], executable = EXE, s = service) =>
    s.request({ operation: "probe", binding: { kind, envId: "local", executable } });
  return { root, cwd, registry, fake, service, mkSvc, insp, run, probe };
}

describe("Native Codex, Claude Code & ACP drivers", () => {
  it("handles Codex defaults, probe, serviceTier, approval, heartbeats, user input & validation", async () => {
    const f = await runDrv("codex");
    mo(f.fake.latestPipe?.options, { args: ["app-server"], isolated: false, env: {} });
    eq(f.sentParams("thread/start"), { cwd: f.cwd });
    eq(f.sentParams("turn/start"), { threadId: f.fake.latestThreadId, cwd: f.cwd, input: [{ type: "text", text: "native task", text_elements: [] }] });
    for (const m of ["permissionProfile/list", "config/read", "account/read", "model/list"])
      eq(f.hasMethod(m), false);

    const tid = f.fake.latestThreadId;
    f.fake.emit({ method: "item/reasoning/summaryTextDelta", params: { threadId: tid, delta: "hmm" } });
    f.fake.emit({ method: "item/commandExecution/outputDelta", params: { threadId: tid, delta: "test" } });
    expect(f.ctx.activity).toHaveBeenCalledWith("Reasoning...");
    expect(f.ctx.activity).toHaveBeenCalledWith("Executing...");
    f.fake.emit({ method: "item/completed", params: { threadId: tid, item: { type: "agentMessage", text: "Fallback" } } });
    expect(f.events).toContainEqual(["message", "Fallback"]);

    const p = await runDrv("codex", {}, {}, true);
    eq([p.hasMethod("model/list"), p.hasMethod("account/read"), p.res.authenticated], [true, true, true]);

    const decisions = ["decline", { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } }];
    const tuned = await runDrv("codex", {}, {
      modelId: "native-model", thinkingLevel: "high", serviceTier: "ultrafast", permission: vi.fn(async () => "1"),
    });
    mo(tuned.res.models[0], { id: "native-model", defaultServiceTier: "default" });
    mo(tuned.sentParams("thread/start"), { model: "native-model", serviceTier: "ultrafast" });
    mo(tuned.sentParams("turn/start"), { model: "native-model", effort: "high", serviceTier: "ultrafast" });
    const appr = await tuned.rpc(700, "item/commandExecution/requestApproval", {
      threadId: tuned.fake.latestThreadId, command: "node build.js", availableDecisions: decisions,
    });
    eq(appr.result, { decision: decisions[1] });
    const asked = await tuned.rpc(701, "item/tool/requestUserInput", {
      threadId: tuned.fake.latestThreadId,
      questions: [{ id: "q1", header: "Target", question: "Pick?", options: [{ label: "A" }, { label: "B" }] }],
    });
    eq(asked.result, { answers: { q1: { answers: ["B"] } } });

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
      readOnly: true, developerInstructions: "Specialist.\nWorkspace Mode: staged clone",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44444/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
    });
    const imgPath = j(f.inputsDir, "01-screen.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    fs.writeFileSync(imgPath, pngBytes);
    f.ctx.attachments = [{ id: "img-1", name: "screen.png", mimeType: "image/png", path: imgPath, size: pngBytes.length, sha256: sha(pngBytes) }];

    const res = await connectCodex(f.ctx);
    registerCleanup(() => res.driver.close());
    const starts = f.sent("thread/start");
    expect(starts).toHaveLength(2);
    const [cfg0, cfg1] = starts.map((s) => s.params?.config as Record<string, unknown>);
    eq([cfg0?.mcp_optional_startup_grace_ms, cfg1?.mcp_optional_startup_grace_ms, cfg1?.mcp_servers],
      [10_000, undefined, undefined]);
    eq(cfg1?.["mcp_servers.kulo-task"], { enabled: true, url: "http://127.0.0.1:44444/mcp", http_headers: { Authorization: "Bearer tok" } });

    const turn = f.sentParams("turn/start");
    eq(turn?.sandboxPolicy, { type: "readOnly" });
    const inputs = turn?.input as Array<Record<string, unknown>>;
    expect(inputs[0]?.text).toContain("<kulo_instructions>");
    eq(inputs[1], { type: "localImage", path: fs.realpathSync(imgPath) });

    eq((await f.rpc(901, "item/fileChange/requestApproval", { threadId: "thread-opt-1", availableDecisions: ["accept", "decline"] })).result, { decision: "decline" });
    eq((await f.rpc(902, "item/permissions/requestApproval", { threadId: "thread-opt-1", permissions: { fileSystem: { write: [f.cwd] } } })).result, { permissions: {}, scope: "turn" });
    expect(f.ctx.permission).not.toHaveBeenCalled();

    const f2 = await runDrv("codex", {}, {
      sessionId: "thread-opt-1", developerInstructions: "Specialist",
      prompt: "[Follow-up on Ticket T-1]\nCheck edge cases",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44445/mcp" }],
    });
    expect((f2.sentParams("thread/resume")?.config as Record<string, unknown>)["mcp_servers.kulo-task"]).toBeDefined();
    expect((f2.sentParams("turn/start")?.input as Array<{ text: string }>)[0]?.text).not.toContain("<kulo_instructions>");
  });

  it("configures Claude Code native options, thinking/service tiers & readOnly guards", async () => {
    const f = makeDriver(CC, {}, { permission: vi.fn(async () => "allow-suggested") });
    const base = nativeClaudeOptions(f.ctx);
    for (const k of ["tools", "disallowedTools", "hooks", "sandbox", "permissionMode", "strictMcpConfig", "mcpServers", "effort", "thinking"]) {
      expect(base).not.toHaveProperty(k);
    }
    eq(base.settingSources, ["user", "project", "local"]);
    const sugg = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
    eq(
      await base.canUseTool!("Bash", { command: "native build" }, { toolUseID: "p-1", suggestions: sugg as never, signal: new AbortController().signal }),
      { behavior: "allow", updatedInput: { command: "native build" }, updatedPermissions: sugg },
    );

    eq(claudeThinkingOptions("high"), { effort: "high" });
    eq(claudeThinkingOptions("none"), { thinking: { type: "disabled" } });
    expect(() => claudeThinkingOptions("minimal")).toThrow("not supported");
    eq(claudeServiceTierOptions("fast"), { settings: { fastMode: true } });
    eq(claudeServiceTierOptions("default"), { settings: { fastMode: false } });
    expect(() => claudeServiceTierOptions("unknown")).toThrow("not supported");
    eq(nativeClaudeOptions({ ...f.ctx, serviceTier: "fast" }).settings, { fastMode: true });

    const ro = nativeClaudeOptions({
      ...f.ctx, readOnly: true, workspaceMode: "read_only", developerInstructions: "Audit.",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44446/mcp" }], permission: vi.fn(async () => "allow"),
    });
    eq(ro.systemPrompt, { type: "preset", preset: "claude_code", append: "Audit.", snapshot: true });
    eq([Object.keys(ro.mcpServers ?? {}), ro.disallowedTools], [["kulo-task"], ["Edit", "Write", "MultiEdit", "NotebookEdit"]]);
    mo(await ro.canUseTool!("Edit", { file_path: "a.ts" }, { toolUseID: "t1", signal: new AbortController().signal }), { behavior: "deny" });
  });

  it("handles ACP fs/terminal, auto-mkdir, staged/readOnly guards & per-model efforts", async () => {
    const f = await runDrv("dsh", {}, { thinkingLevel: "high" }, true);
    mo(f.fake.latestPipe?.options, { args: ["--profile", "acp"], isolated: false });
    eq(f.sentParams("initialize")?.clientCapabilities, { fs: { readTextFile: true, writeTextFile: true }, terminal: true });
    const [file, sid] = [j(f.root, "outside.txt"), f.fake.latestSessionId];
    mo(await f.rpc(701, "fs/write_text_file", { sessionId: sid, path: file, content: "a\nb" }), { result: {} });
    mo(await f.rpc(702, "fs/read_text_file", { sessionId: sid, path: file, line: 2, limit: 1 }), { result: { content: "b" } });
    const tid = ((await f.rpc(703, "terminal/create", { sessionId: sid, command: EXE, args: ["-e", "process.stdout.write('native-result')"] })).result as { terminalId: string }).terminalId;
    mo(await f.rpc(704, "terminal/wait_for_exit", { sessionId: sid, terminalId: tid }), { result: { exitCode: 0 } });
    mo(await f.rpc(705, "terminal/output", { sessionId: sid, terminalId: tid }), { result: { output: "native-result", truncated: false } });
    eq(await f.res.driver.cleanup!(), true);

    const staged = makeDriver(AGY, {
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
    staged.ctx.scratchNotesDir = j(staged.root, "notes");
    fs.mkdirSync(staged.ctx.scratchNotesDir);
    const sRes = await connectAcp(staged.ctx, false);
    registerCleanup(() => sRes.driver.close());
    eq(sRes.models, [
      { id: "g4-c", name: "G4 C", efforts: ["low", "high"], effortCapability: "supported", isDefault: true },
      { id: "g3-f", name: "G3 F", effortCapability: "unsupported" },
    ]);
    await waitFor(() => (staged.ctx.activity as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect(staged.ctx.activity).toHaveBeenCalledWith("Thinking...");

    const gitHook = j(staged.cwd, ".git/hooks/pre-commit");
    fs.mkdirSync(path.dirname(gitHook), { recursive: true });
    const devFile = j(staged.cwd, "devices.json");
    fs.writeFileSync(devFile, "{}");
    for (const [id, m, p] of [
      [801, "fs/write_text_file", { path: j(staged.root, "outside-staged.txt"), content: "no" }],
      [802, "fs/write_text_file", { path: gitHook, content: "#!/bin/sh\n" }],
      [804, "fs/read_text_file", { path: devFile }],
    ] as const) expect((await staged.rpc(id, m, { sessionId: "acp-s1", ...p })).error).toBeDefined();
    const nested = j(staged.cwd, "sub", "dir", "ok.txt");
    mo(await staged.rpc(803, "fs/write_text_file", { sessionId: "acp-s1", path: nested, content: "staged ok" }), { result: {} });
    eq(fs.readFileSync(nested, "utf8"), "staged ok");

    const ro = makeDriver("dsh", {}, { workspaceMode: "read_only", readOnly: true });
    ro.ctx.scratchNotesDir = j(ro.root, "notes");
    fs.mkdirSync(ro.ctx.scratchNotesDir);
    const roRes = await connectAcp(ro.ctx, true);
    registerCleanup(() => roRes.driver.close());
    expect((await ro.rpc(805, "terminal/create", { sessionId: ro.fake.latestSessionId, command: EXE, args: ["-v"] })).error).toBeDefined();
    const escTarget = j(ro.root, "escaped.txt");
    const escLink = j(ro.ctx.scratchNotesDir, "link.txt");
    fs.symlinkSync(escTarget, escLink);
    expect((await ro.rpc(806, "fs/write_text_file", { sessionId: ro.fake.latestSessionId, path: escLink, content: "x" })).error).toBeDefined();
    eq(fs.existsSync(escTarget), false);
  });

  it("supports Grok, OpenCode, Kiro ACP flavor semantics & safe multimodal image caps", async () => {
    eq(parseGrokModelsOutput("You are not authenticated.\n  * grok-4.6 (default)\n  - grok-4.5\n"), {
      authenticated: false,
      models: [{ id: "grok-4.6", name: "Grok 4.6", isDefault: true }, { id: "grok-4.5", name: "Grok 4.5" }],
    });
    eq(parseGrokModelsOutput("You are logged in as a@b.com\n").authenticated, true);
    stubEnv({ XAI_API_KEY: "" });
    eq(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 0, output: "You are not authenticated." })), false);
    eq(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 1, output: "You are logged in" })), null);
    stubEnv({ XAI_API_KEY: "xai-key" });
    const runner = vi.fn();
    eq(await detectGrokAuthenticated("/g", "/bin", runner), true);
    expect(runner).not.toHaveBeenCalled();

    eq(sortEffortTokens(["xhigh", "high", "medium", "low"]), ["low", "medium", "high", "xhigh"]);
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
    eq(extractModelsFromAcpInitialize(grokInit), {
      currentModelId: "grok-4.6",
      models: [
        { id: "grok-4.6", name: "Grok 4.6", efforts: ["low", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "grok-fast", name: "Grok Fast", effortCapability: "unsupported" },
      ],
    });

    const gProbe = await runDrv("grok", { handlers: { initialize: () => grokInit } }, {}, true);
    eq([gProbe.fake.latestPipe?.options.args, gProbe.hasMethod("session/new"), gProbe.res.models[0]?.id],
      [["agent", "stdio"], false, "grok-4.6"]);

    const gRun = await runDrv("grok", {
      handlers: {
        initialize: () => grokInit,
        "session/new": () => ({ sessionId: "grok-s1" }),
        "session/prompt": (msg, pipe) => {
          const meta = (msg.params?._meta ?? {}) as Record<string, unknown>;
          pipe.emit({ method: "x.ai/session/prompt_complete", params: { sessionId: "grok-s1", promptId: meta.promptId, stopReason: "end_turn" } });
          return undefined;
        },
      },
    }, { readOnly: true, thinkingLevel: "xhigh" }, false);
    eq(gRun.fake.latestPipe?.options.args, ["--permission-mode", "default", "agent", "stdio"]);
    eq(gRun.sentParams("session/set_model"), { sessionId: "grok-s1", modelId: "grok-4.6", _meta: { reasoningEffort: "xhigh" } });
    await waitFor(() => (gRun.ctx.complete as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(gRun.ctx.complete).toHaveBeenCalledWith("completed");

    const gCancel = await runDrv("grok", { autoFinish: false, handlers: { initialize: () => grokInit, "session/new": () => ({ sessionId: "grok-s1" }) } }, {}, false);
    await gCancel.res.driver.cancel();
    eq(gCancel.sentParams("session/cancel"), { sessionId: "grok-s1", _meta: { cancelTrigger: "ctrl_c" } });

    const oc = await runDrv("opencode", {
      handlers: {
        "session/new": (_m, pipe) => {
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
    }, {}, true);
    eq([oc.fake.latestPipe?.options.args, oc.res.models], [["acp"],
      [{ id: "gpt-5.4", name: "GPT-5.4", effortCapability: "unknown", isDefault: true }]]);

    const kiro = await runDrv("kiro", {
      configOptions: [
        { id: "model", category: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
        { id: "effortLevel", category: "thinking", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      ],
      onTurn: (t) => {
        t.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        t.emitUpdate({ sessionUpdate: "usage_update", used: 100, size: 1000 });
        t.finish();
      },
    }, { thinkingLevel: "high" }, false);
    eq(kiro.fake.latestPipe?.options.args, ["acp", "--agent-engine=v3", "--auth-method=cli"]);
    eq(kiro.fake.seenConfigChanges[0], { sessionId: kiro.fake.latestSessionId, configId: "effortLevel", value: "high" });
    await waitFor(() => (kiro.ctx.activity as ReturnType<typeof vi.fn>).mock.calls.length > 0);

    const mm = makeDriver("dsh", {
      httpMcp: false, image: true, capabilities: { sessionCapabilities: { systemPrompt: true } },
      onTurn: (turn) => turn.finish("max_tokens"),
    }, { developerInstructions: "Sys", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44447/mcp" }] });
    const mkImg = (dir: string, name: string, bytes: Buffer) => {
      const p = j(dir, name);
      fs.writeFileSync(p, bytes);
      return { p, bytes, hash: sha(bytes) };
    };
    const outImg = mkImg(mm.root, "secret.png", Buffer.alloc(64, 1));
    const linkImg = j(mm.inputsDir, "01-link.png");
    fs.symlinkSync(outImg.p, linkImg);
    const g1 = mkImg(mm.inputsDir, "02-good1.png", Buffer.alloc(2.5 * 1024 * 1024, 2));
    const g2 = mkImg(mm.inputsDir, "03-good2.png", Buffer.alloc(2.5 * 1024 * 1024, 3));

    const skipped: string[] = [];
    const safe = resolveSafeExternalImages({
      attachments: [
        { name: "link.png", mimeType: "image/png", path: linkImg },
        { name: "out.png", mimeType: "image/png", path: outImg.p },
        { name: "bad.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length, sha256: "0".repeat(64) },
        { name: "good1.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length, sha256: g1.hash },
        { name: "good2.png", mimeType: "image/png", path: g2.p, size: g2.bytes.length, sha256: g2.hash },
      ],
      expectedInputsDir: mm.inputsDir, maxCount: 4, maxFileBytes: 3 * 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024,
      readBytes: true, onSkip: (r) => skipped.push(r),
    });
    eq(safe.map((s) => s.name), ["good1.png"]);
    for (const tok of ["symlinks", "outside authorized", "digest mismatch", "byte budget"]) {
      expect(skipped.some((s) => s.includes(tok)), tok).toBe(true);
    }
    mm.ctx.attachments = [
      { name: "good1.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length },
      { name: "good2.png", mimeType: "image/png", path: g2.p, size: g2.bytes.length },
    ];
    const mmRes = await connectAcp(mm.ctx);
    registerCleanup(() => mmRes.driver.close());
    await waitFor(() => (mm.ctx.complete as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(mm.ctx.complete).toHaveBeenCalledWith("completed", expect.stringContaining("max_tokens"));
    eq(mm.sentParams("session/new")?.systemPrompt, { mode: "append", text: "Sys" });
    const blocks = mm.fake.seenPromptBlocks[0] ?? [];
    expect(String(blocks[0]?.text)).toContain("HTTP MCP tools are unavailable");
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(1);
  });

  it("enforces executable/symlink denylists, PATH/env/path isolation, ACP registry & auth probes", async () => {
    for (const bad of ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/env", "/usr/bin/sudo", "/usr/bin/osascript"]) {
      eq(isBlockedCustomAcpExecutableName(bad), true);
    }
    for (const ok of ["/opt/homebrew/bin/kimi-code", "/usr/local/bin/node22", "/usr/local/bin/npx", "/Users/t/.local/bin/uvx"]) {
      eq(isBlockedCustomAcpExecutableName(ok), false);
    }
    const dir = useTempDir();
    const disguised = j(dir, "safe-agent");
    fs.symlinkSync("/bin/sh", disguised);
    expect(() => resolveExternalExecutable("acp", disguised)).toThrow(/generic shell/i);
    const legit = makeExecutable(dir, "my-acp-cli", "#!/bin/sh\necho ok\n");
    eq(resolveExternalExecutable("acp", legit), legit);

    const sdkBin = makeExecutable(dir, "@anthropic-ai/claude-agent-sdk/cli.js", "#!/usr/bin/env node\n");
    const cLink = j(dir, "claude");
    fs.symlinkSync(sdkBin, cLink);
    expect(() => resolveExternalExecutable(CC, cLink)).toThrow(/Bundled Claude SDK/i);
    eq([isBundledClaudeSdkExecutable("/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"), isBundledClaudeSdkExecutable("/Users/dev/.local/bin/claude")],
      [true, false]);

    eq(validateCustomAcpArgs(["acp", "--verbose"]), { ok: true, value: ["acp", "--verbose"] });
    eq([validateCustomAcpArgs(["acp\nbad"]).ok, validateCustomAcpArgs(Array.from({ length: 17 }, (_, i) => `--a${i}`)).ok],
      [false, false]);

    eq(parseLoginShellPathOutput("B\n__KULO_PATH_START__:/opt/homebrew/bin:rel::/usr/local/bin:/bad\x00p:/opt/homebrew/bin__KULO_PATH_END__"), ["/opt/homebrew/bin", "/usr/local/bin"]);
    const aug = augmentedNativePath("/usr/bin:/bin::./evil", ["/custom/bin"]).split(path.delimiter);
    eq([aug[0], aug.includes("./evil")], ["/custom/bin", false]);

    stubEnv({ KULO_AUTH_TOKEN: "kulo-priv", KULO_ENV_PEER_CONFIG: "priv", ANTHROPIC_API_KEY: "nat", HTTPS_PROXY: "http://p.invalid" });
    const env = nativeAgentEnvironment();
    eq([env.KULO_AUTH_TOKEN, env.KULO_ENV_PEER_CONFIG, env.ANTHROPIC_API_KEY, env.HTTPS_PROXY],
      [undefined, undefined, "nat", "http://p.invalid"]);

    const prot = defaultProtectedPaths("/tmp/fh");
    for (const sub of [".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".gemini", ".antigravity", ".dsh"])
      expect(prot).toContain(j("/tmp/fh", sub));
    const home = os.homedir();
    for (const [rel, wr, exp] of [
      [".gemini/config/skills/oauth-setup/SKILL.md", false, false],
      [".gemini/config/skills/oauth-setup/SKILL.md", true, true],
      [".gemini/config/skills/auth.json", false, true],
      [".gemini/config/skills/state.sqlite", false, true],
      [".grok/skills/demo/SKILL.md", false, true],
      [".gemini/oauth_creds.json", false, true],
    ] as const) eq(isProtectedAcpPath(j(home, rel), wr, AGY), exp);
    eq([isSensitiveCredentialFilename("/tmp/skills/oauth-setup/SKILL.md"), isSensitiveCredentialFilename("/tmp/skills/.env.local")],
      [false, true]);

    const parsed = parseAcpRegistryPayload({
      agents: [
        { id: "grok-build", name: "Grok", version: "1.0", distribution: { npx: { package: "@xai/grok", args: ["agent"] } } },
        { id: "kimi-code", name: "Kimi", version: "2.7", distribution: { npx: { package: "@moon/kimi", args: ["acp"] } } },
        { id: "muse-code", name: "Muse", version: "1.4", distribution: { binary: { "darwin-aarch64": { cmd: "./muse", args: ["acp"] } } } },
        { id: "bad-shell", name: "Bad", version: "1.0", distribution: { binary: { "darwin-aarch64": { cmd: "/bin/bash", args: ["-c", "id"] } } } },
      ],
    });
    eq(parsed.map((i) => i.id), ["kimi-code", "muse-code"]);
    mo(parsed[0], { suggestedArgs: ["acp"], requiresLocalInstall: true });
    mo(parsed[1], { suggestedBinary: "muse", requiresLocalInstall: false });

    for (const [msg, code, exp] of [
      ["Authentication required", -32000, true],
      ["", -32000, true],
      ["Please sign in", undefined, true],
      ["HTTP 404: session not found", -32000, false],
    ] as const) eq(isAcpAuthRequiredError(code !== undefined ? Object.assign(new Error(msg), { code }) : new Error(msg)), exp);

    stubEnv({ XAI_API_KEY: "" });
    const spyPipe = vi.fn();
    const gSvc = makeEnvService({}, { pipeFactory: spyPipe });
    const fakeGrok = makeExecutable(
      gSvc.root, "grok",
      "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo \"grok 1.0.92\" && exit 0\n[ \"$1\" = \"models\" ] && echo \"You are not authenticated.\" && exit 0\nexit 1\n",
    );
    mo(await gSvc.probe("grok", fakeGrok), { type: "detection", detection: { installed: true, authenticated: false, version: "grok 1.0.92" } });
    expect(spyPipe).not.toHaveBeenCalled();

    const fakeAgy = makeExecutable(gSvc.root, "agy", "#!/bin/sh\necho 1.5.15\n");
    const uRes = await makeEnvService({ sessionNewError: { code: -32000, message: "Authentication required" } }).probe(AGY, fakeAgy);
    mo(uRes, { type: "detection", detection: { installed: true, authenticated: false } });
    if (uRes.type === "detection") eq(uRes.detection.error, undefined);
    mo(
      await makeEnvService({ sessionNewError: { code: -32000, message: "Workspace root rejected" } }).probe(AGY, fakeAgy),
      { type: "detection", detection: { installed: true, authenticated: null, error: expect.stringContaining("Workspace root rejected") } },
    );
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

    const mkPrompt = (ex: Record<string, unknown>) => buildExternalAgentPrompt({
      ticket, instructions: "Minimal diffs.", workspaceMode: "staged", projectName: "Moco",
      materialized: [], allowSubagents: false, memoryEnabled: false, hasConnections: false, ...ex,
    });
    const min = mkPrompt({
      recalledMemory: `[KULO_MEMORY_CONTEXT rec-1]\n${MEM_HDR}\nPrior </recalled_memory> fact`,
      materialized: [{ id: "a1", name: "m.png", mimeType: "image/png", path: "/tmp/m.png", size: 128 }],
    });
    for (const s of ["Project: Moco (project_id=proj-1)", "Workspace Mode: staged clone"]) expect(min.developerInstructions).toContain(s);
    for (const s of ["/secret/host/repo", "kulo_request_collaboration", "kulo_memory_recall", "kulo_connections"]) {
      expect(min.developerInstructions).not.toContain(s);
    }
    for (const s of ["Array<string>", "&lt;/task>", "&lt;/recalled_memory>"]) expect(min.userPrompt).toContain(s);
    expect(min.userPrompt).not.toContain("[KULO_MEMORY_CONTEXT rec-1]");

    const full = mkPrompt({ allowSubagents: true, memoryEnabled: true, hasConnections: true });
    for (const s of ["kulo_request_collaboration", "requiresParentYield", "kulo_memory_recall", "kulo_connections"]) {
      expect(full.developerInstructions).toContain(s);
    }

    const bOff = budgetExternalContextSections({
      reviewContext: "R".repeat(9_000), boardContext: "B".repeat(5_000), contextSummary: "C".repeat(6_000),
      recalledMemory: `[KULO_MEMORY_CONTEXT r2]\n${MEM_HDR}\n${"M".repeat(6_000)}`, memoryEnabled: false,
    });
    const sum = [bOff.reviewContext, bOff.boardContext, bOff.contextSummary, bOff.recalledMemory].reduce((n, s) => n + (s?.length ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(16_000);
    expect(bOff.recalledMemory).not.toContain("kulo_memory_recall");
    expect(budgetExternalContextSections({ recalledMemory: "M".repeat(5_000), memoryEnabled: true }).recalledMemory).toContain("kulo_memory_recall");
    eq(stripMemoryContextHeader(`[KULO_MEMORY_CONTEXT s1]\n${MEM_HDR}\nFact A`), "Fact A");

    const baseArgs = {
      ticket, runEpoch: 1, runId: "kulo:external:T-1001:1", isResumingNativeSession: false, projectName: "Moco",
      materialized: [{ id: "img-1", name: "a.png", mimeType: "image/png", path: "/tmp/a.png", size: 100 }],
      hasConnections: false, memoryEnabled: false,
    };
    const legacy = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents"] });
    eq(Object.hasOwn(legacy, "developerInstructions"), false);
    expect(legacy.prompt).toContain("Workspace Mode: staged clone");
    const modern = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents", "external-agent-structured-dispatch"] });
    expect(modern.developerInstructions).toContain("Workspace Mode: staged clone");
    expect(modern.attachments).toHaveLength(1);
    eq(isExternalAgentRequest(modern), true);
    for (const bad of [
      { ...modern, developerInstructions: "x".repeat(24_001) },
      { ...modern, mcpServers: [{ name: "x", url: "http://evil" }] },
      { ...modern, cwd: "relative" },
      { ...modern, env: { TOKEN: "inline" } },
      { ...modern, thinkingLevel: 1 },
    ]) eq(isExternalAgentRequest(bad), false);
  });

  it.each(["codex", CC, AGY, "dsh"] as const)(
    "persists missing %s executable as failed receipt without replay when restored",
    async (kind) => {
      const factory = vi.fn();
      const s = makeEnvService({}, { pipeFactory: factory });
      const executable = j(s.root, "missing-bin");
      const req = runReq(s.cwd, { binding: { kind, envId: "local", executable } });
      const res = await s.service.request(req);
      mo(res, { type: "run", run: { id: req.requestId, kind, state: "failed", quiescent: true } });
      if (res.type === "run") expect(res.run.error).toMatch(/executable was not found.*No task was submitted/s);
      await s.service.close();
      writeFile(executable, "#!/bin/sh\nexit 0\n", 0o700);
      const reopened = s.mkSvc({ pipeFactory: factory });
      eq(await reopened.request(req), res);
      await expect(reopened.request({ ...req, prompt: "Changed" })).rejects.toThrow("reused with a different task");
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")("rejects non-executable native client", async () => {
    const factory = vi.fn();
    const s = makeEnvService({}, { pipeFactory: factory });
    const executable = j(s.root, "non-exec");
    writeFile(executable, "nope", 0o600);
    mo(await s.run({ binding: { kind: AGY, envId: "local", executable } }), {
      type: "run", run: { state: "failed", quiescent: true, error: expect.stringContaining("is not executable") },
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it("handles Codex dedup, uncertain restart, redaction, approvals & optional MCP bridge", async () => {
    stubEnv({ KULO_AUTH_TOKEN: "synthetic-private-management-value" });
    const calls: unknown[] = [];
    const s = makeEnvService({}, { toolHandler: async (inv) => (calls.push(inv), { reported: true }) });
    const req = runReq(s.cwd, { readOnly: false, allowSubagents: true });
    await s.service.request(req);
    await waitFor(() => s.fake.sent.some((m) => m.method === "turn/start"));
    await s.service.request(req);
    expect(s.fake.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
    await expect(s.service.request({ ...req, prompt: "Other" })).rejects.toThrow("reused with a different task");

    const cfg = s.fake.sent.find((m) => m.method === "thread/start")?.params?.config as Record<string, { url: string; http_headers: Record<string, string> }>;
    const srv = cfg["mcp_servers.kulo-task"]!;
    const auth = srv.http_headers.Authorization ?? srv.http_headers.authorization ?? "";
    const list = await callMcpJsonRpc(srv.url, auth, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(((list.body.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)).toContain("kulo_request_collaboration");
    await callMcpJsonRpc(srv.url, auth, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "kulo_task_report", arguments: { state: "progress", summary: "ok" } } });
    mo(calls, [{ taskId: "T-1", envId: "local", name: "kulo_task_report" }]);

    s.fake.emit({
      method: "item/agentMessage/delta",
      params: { threadId: s.fake.latestThreadId, delta: "api_key=sk-live-secret-1234567890 synthetic-private-management-value" },
    });
    const receipts = fs.readdirSync(s.service.rootDir).filter((n) => n.endsWith(".json")).map((n) => fs.readFileSync(j(s.service.rootDir, n), "utf8")).join("");
    for (const txt of [(await s.insp()).text, receipts]) {
      expect(txt).not.toContain("sk-live-secret");
      expect(txt).not.toContain("synthetic-private-management-value");
    }

    const nativeDecision = { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } };
    s.fake.emit({ id: 77, method: "item/commandExecution/requestApproval", params: { threadId: s.fake.latestThreadId, availableDecisions: ["decline", nativeDecision] } });
    await waitFor(async () => (await s.insp()).permissions.length === 1);
    const perm = (await s.insp()).permissions[0]!;
    await expect(s.service.request({ operation: "respond", runId: R1, permissionId: perm.id, choiceId: "bad" })).rejects.toThrow("no longer active");
    await s.service.request({ operation: "respond", runId: R1, permissionId: perm.id, choiceId: perm.choices[1]!.id });
    await waitFor(() => s.fake.sent.some((m) => m.id === 77 && !!m.result));
    eq(s.fake.sent.find((m) => m.id === 77)?.result, { decision: nativeDecision });

    const restarted = s.mkSvc({
      pipeFactory: () => {
        throw new Error("No replay");
      },
    });
    eq((await s.insp(R1, restarted)).state, "uncertain");

    s.fake.completeCodexTurn();
    await waitFor(async () => (await s.insp()).quiescent === true);
    await s.run({ runEpoch: 2, requestId: R2, sessionId: s.fake.latestThreadId });
    await waitFor(() => s.fake.sent.some((m) => m.method === "thread/resume"));
  });

  it.each([true, false])("uses ACP resume=%s without mixing replayed history", async (resume) => {
    const s = makeEnvService({
      resume,
      replayOnResume: [
        { method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD" } } } },
        { id: "load-perm", method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "old", title: "Old" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } },
      ],
    });
    const binding = { kind: "dsh" as const, envId: "local", executable: EXE };
    await s.run({ binding, modelId: '["deepseek","deepseek-chat"]', thinkingLevel: "high" });
    await waitFor(() => s.fake.sent.some((m) => m.method === "session/prompt"));
    expect(s.fake.seenConfigChanges).toEqual(expect.arrayContaining([
      { sessionId: "acp-sess-1", configId: "model", value: '["deepseek","deepseek-chat"]' },
      { sessionId: "acp-sess-1", configId: "reasoning_effort", value: "high" },
    ]));
    s.fake.emitFinish("end_turn");
    await waitFor(async () => (await s.insp()).quiescent === true);

    await s.run({ binding, runEpoch: 2, requestId: R2, sessionId: "acp-sess-1" });
    await waitFor(() => s.fake.sent.filter((m) => m.method === "session/prompt").length === 2);
    eq(s.fake.sent.some((m) => m.method === (resume ? "session/resume" : "session/load")), true);
    eq((await s.insp(R2)).text, "");
    eq(s.fake.sent.find((m) => m.id === "load-perm")?.result, { outcome: { outcome: "cancelled" } });
    s.fake.emitText("CURRENT TURN");
    eq((await s.insp(R2)).text, "CURRENT TURN");
    await s.service.request({ operation: "cancel", runId: R2 });
    eq((await s.insp(R2)).state, "cancelled");
  });

  it("enforces grants, concurrent read_only runs, setup cleanup, protected parent & probe isolation", async () => {
    const s = makeEnvService({ httpMcp: false });
    const project = j(s.root, "project");
    writeFile(j(project, "index.ts"), "export const x = 1;\n");
    const grant = s.registry.authorize({ projectId: "P-1", path: project, operationId: "g-1" });

    await expect(s.run({ projectId: "P-1", directoryId: grant.directoryId, grantRevision: 99 }, project)).rejects.toThrow();
    await expect(s.run({ sessionId: "unowned" })).rejects.toThrow("does not belong");
    await expect(s.run({}, s.registry.privateDirectory)).rejects.toThrow("protected");
    const esc = j(s.cwd, "escape");
    fs.symlinkSync(useTempDir(), esc, process.platform === "win32" ? "junction" : "dir");
    await expect(s.run({}, esc)).rejects.toThrow("requires a current project");

    const agyBind = { kind: AGY, envId: "local", executable: EXE };
    const roPatch = { binding: agyBind, workspaceMode: "read_only" as const, projectId: "P-1", directoryId: grant.directoryId, grantRevision: grant.revision };
    const r1 = await s.run({ ...roPatch, taskId: "T-RO-1", requestId: "kulo:external:T-RO-1:1" }, project);
    const r2 = await s.run({ ...roPatch, taskId: "T-RO-2", requestId: "kulo:external:T-RO-2:1" }, project);
    eq(r1.type === "run" && r2.type === "run" && r1.run.stagedCwd !== r2.run.stagedCwd, true);
    for (const runId of ["kulo:external:T-RO-1:1", "kulo:external:T-RO-2:1"]) await s.service.request({ operation: "close", runId });

    const setupDir = j(s.root, "table", "agent-setup-test");
    await s.run({ binding: agyBind, taskId: "agent-setup-test", requestId: "agent-setup-test:verify", readOnly: false }, setupDir);
    eq(fs.existsSync(setupDir), true);
    await s.service.request({ operation: "close", runId: "agent-setup-test:verify", discardStaged: true });
    eq(fs.existsSync(setupDir), false);

    for (const kind of ["codex", "dsh", AGY] as const) {
      const pRes = await s.probe(kind);
      mo(pRes, { type: "detection", detection: { installed: true } });
      if (pRes.type === "detection") eq(pRes.detection.error, undefined);
    }
    eq(s.fake.sent.some((m) => m.method === "permissionProfile/list"), false);

    const stateDir = useTempDir();
    const wsRoot = j(stateDir, "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });
    const parentReg = new ProjectDirectoryRegistry({
      deviceId: "local", filePath: j(wsRoot, ".kulo-env", "grants.json"), scratchRoot: j(wsRoot, "scratch"),
      getProtectedPaths: () => [stateDir],
    });
    const parentSvc = new ExternalAgentService({ envId: "local", rootDir: wsRoot, projectRegistry: parentReg, pipeFactory: s.fake.pipeFactory });
    registerCleanup(() => parentSvc.close());
    const pProbe = await s.probe(AGY, EXE, parentSvc);
    mo(pProbe, { type: "detection", detection: { installed: true } });
    if (pProbe.type === "detection") eq(pProbe.detection.error, undefined);
    await expect(parentSvc.request(runReq(j(wsRoot, ".kulo-env"), { taskId: "T-B1", requestId: "kulo:external:T-B1:1" }))).rejects.toThrow("protected");
    await expect(parentSvc.request(runReq(j(stateDir, "identity"), { taskId: "T-B2", requestId: "kulo:external:T-B2:1" }))).rejects.toThrow(/requires a current project|protected/);
  });
});
