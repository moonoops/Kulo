import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExternalAgentRequest } from "@kulo/protocol";
import { ExternalAgentService, EXTERNAL_AGENT_NODE_CAPABILITIES } from "../packages/env/src/external-agents.js";
import { resolveSafeExternalImages } from "../packages/env/src/external-agent-validation.js";
import { launchMainBrainAcpTurn, prepareMainBrainAcpLaunchConfig } from "../packages/env/src/main-brain-acp-host.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { callMcpJsonRpc, createFakeAcpPipe, type FakeAcpHarnessOptions, type FakeAcpTurnContext } from "./helpers/acp-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

type Run = Extract<ExternalAgentRequest, { operation: "run" }>;

function fixture(options: FakeAcpHarnessOptions = {}) {
  const root = useTempDir("kulo-p0-grant");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  const registry = new ProjectDirectoryRegistry({
    deviceId: "local", filePath: path.join(root, ".kulo-env/grants.json"), scratchRoot: path.join(root, "scratch"),
  });
  const grant = registry.authorize({ projectId: "alpha", path: cwd, operationId: "grant" });
  const acp = createFakeAcpPipe(options);
  const service = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry, pipeFactory: acp.pipeFactory });
  registerCleanup(() => service.close());
  const request: Run = {
    operation: "run", binding: { kind: "antigravity", envId: "local", executable: process.execPath },
    taskId: "main-brain-conv-1", runEpoch: 1, requestId: "run-1", prompt: "private body", cwd,
    projectId: grant.projectId, directoryId: grant.directoryId, grantRevision: grant.revision,
    readOnly: false, allowSubagents: false, timeoutMs: 5_000,
    mainBrain: { mode: "main_brain", agentName: "kulo-main", conversationId: 1, turnToken: "token", posture: "federated_os",
      staticPrompt: "private instructions", warmSession: true },
  };
  const run = async (changes: Partial<Run> = {}) => {
    const start = await service.request({ ...request, ...changes });
    if (start.type !== "run") throw new Error("Missing run");
    return waitFor(async () => {
      const status = await service.request({ operation: "inspect", runId: start.run.id });
      return status.type === "run" && status.run.quiescent && status.run;
    }, 2_500);
  };
  return { root, cwd, registry, acp, service, request, run };
}

const noGrant = { projectId: undefined, directoryId: undefined, grantRevision: undefined };

describe("Env project main-brain scope", () => {
  it("does not silently downgrade an unsupported device-only request", async () => {
    const { acp, request, service } = fixture();
    for (const field of ["dataPolicy", "data_policy"]) {
      await expect(service.request({ ...request, [field]: "device_only" })).rejects.toThrow("Invalid external agent request");
    }
    expect(acp.pipes).toHaveLength(0);
  });

  it("only uses home for the non-project default, including during launch preparation", async () => {
    const { root, cwd, acp, run } = fixture();
    const prep = { stateDir: root, kind: "antigravity" as const, posture: "federated_os" as const, homeDir: root };
    expect(prepareMainBrainAcpLaunchConfig({ ...prep, cwd: "/" }).cwd).toBe(root);
    expect(() => prepareMainBrainAcpLaunchConfig({ ...prep, cwd: path.join(cwd, "missing") })).toThrow();
    expect((await run({ ...noGrant, cwd: "/" })).state).toBe("completed");
    expect(acp.pipes[0]?.options.cwd).toBe(os.homedir());
  });

  it.each([
    ["no grant", noGrant],
    ["missing project", { projectId: undefined }],
    ["missing identity", { directoryId: undefined }],
    ["missing revision", { grantRevision: undefined }],
    ["wrong identity", { directoryId: "stale" }],
    ["stale revision", { grantRevision: 2 }],
    ["wrong project", { projectId: "beta" }],
    ["root sentinel", { cwd: "/" }],
    ["read-only flag", { readOnly: true }],
    ["read-only mode", { workspaceMode: "read_only" }],
  ] satisfies Array<[string, Partial<Run>]>)("rejects %s before opening a pipe", async (_, changes) => {
    const { acp, run } = fixture();
    expect((await run(changes)).state).toBe("failed");
    expect(acp.pipes).toHaveLength(0);
  });

  it("rejects staging before accepting a main-brain run or opening a pipe", async () => {
    const { acp, request, service } = fixture();
    await expect(service.request({ ...request, workspaceMode: "staged" })).rejects.toThrow("Staged workspace requires a project and supported ticket execution");
    await expect(service.request({ operation: "inspect", runId: request.requestId })).rejects.toThrow("Run not found");
    expect(acp.pipes).toHaveLength(0);
  });

  it("does not reinterpret a project grant as an isolated session", async () => {
    const { acp, run, request } = fixture();
    expect((await run({ mainBrain: { ...request.mainBrain!, posture: "isolated_brain" } })).state).toBe("failed");
    expect(acp.pipes).toHaveLength(0);
  });

  it.each(["missing", "replaced", "redirected", "child", "revoked"] as const)(
    "blocks a %s workspace before looking up skills, even if the path exists", async (mode) => {
      const { root, cwd, registry, acp, run } = fixture();
      const bundle = path.join(root, "sensitive-skill");
      let requested = cwd;
      if (mode === "revoked") registry.revoke("alpha");
      else if (mode === "child") {
        requested = path.join(cwd, "child");
        fs.mkdirSync(requested);
      } else {
        fs.renameSync(cwd, path.join(root, "old"));
        if (mode === "replaced") fs.mkdirSync(cwd);
        if (mode === "redirected") fs.symlinkSync(root, cwd, "dir");
      }
      const stat = vi.spyOn(fs, "lstatSync");
      try {
        const result = await run({ cwd: requested, skillBundlePaths: [bundle] });
        expect(result.state).toBe("failed");
        expect(stat.mock.calls.some(([p]) => p === bundle)).toBe(false);
        expect(acp.pipes).toHaveLength(0);
        if (mode === "missing") expect(fs.existsSync(cwd)).toBe(false);
      } finally { stat.mockRestore(); }
    },
  );

  it("rechecks the grant after initialize, before session/new carries instructions", async () => {
    const { registry, acp, run } = fixture({ handlers: {
      initialize: () => {
        registry.revoke("alpha");
        return { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } };
      },
    } });
    expect((await run()).state).toBe("failed");
    expect(acp.sent.map((msg) => msg.method)).not.toContain("session/new");
    expect(acp.seenPrompts).toHaveLength(0);
  });

  it("rechecks after session/new before reading attachments or sending a prompt", async () => {
    const { registry, acp, run } = fixture({ handlers: {
      "session/new": () => {
        registry.revoke("alpha");
        return { sessionId: "new" };
      },
    } });
    expect((await run()).state).toBe("failed");
    expect(acp.seenPrompts).toHaveLength(0);
  });

  it("refuses bare project prewarming and skill projection across registered projects", async () => {
    const { root, cwd, service, request, registry, acp, run } = fixture();
    await expect(service.request({
      operation: "prewarm", binding: request.binding, cwd, mainBrain: { mode: "main_brain", agentName: "kulo-main", posture: "federated_os" },
    })).rejects.toThrow(/project/i);
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    registry.authorize({ projectId: "beta", path: other, operationId: "grant-beta" });
    expect((await run({ skillBundlePaths: [path.join(other, "skill")] })).state).toBe("failed");
    expect(acp.pipes).toHaveLength(0);
  });

  it("permits an unbound Env root containing a project, but never enters the revoked project itself", async () => {
    const { root, registry, run, acp } = fixture();
    registry.revoke("alpha");
    expect((await run(noGrant)).state).toBe("failed");
    expect((await run({ ...noGrant, cwd: root, runEpoch: 2, requestId: "root-run" })).state).toBe("completed");
    expect(acp.pipes.map((p) => p.options.cwd)).toEqual([root]);
  });

  it("checks active filesystem, terminal, MCP and steering operations while cancellation stays available", async () => {
    let active: FakeAcpTurnContext | undefined;
    const { root, cwd, registry, service, request, acp } = fixture({ onTurn: (turn) => { active = turn; } });
    const handle = vi.fn(async () => ({ ok: true }));
    service.setMainBrainToolHandler(handle);
    await service.request(request);
    const turn = await waitFor(() => active, 2_000);
    const rpc = (id: string, method: string, params: Record<string, unknown>) => {
      acp.emit({ jsonrpc: "2.0", id, method, params: { sessionId: turn.sessionId, ...params } });
      return waitFor(() => acp.sent.find((msg) => msg.id === id), 2_000);
    };
    const callTool = () => callMcpJsonRpc(turn.mcpUrl!, turn.mcpAuth!, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kulo_tasks", arguments: { action: "status" } },
    });
    const file = path.join(cwd, "inside.txt");
    const outside = path.join(root, "outside.txt");
    fs.writeFileSync(file, "ok");
    fs.writeFileSync(outside, "unrelated");
    fs.symlinkSync(outside, path.join(cwd, "link"));
    expect((await rpc("read", "fs/read_text_file", { path: file })).result).toMatchObject({ content: "ok" });
    expect((await rpc("cross", "fs/read_text_file", { path: path.join(cwd, "link") })).error).toBeDefined();
    expect((await rpc("terminal", "terminal/create", { cwd: root, command: "missing-test-command" })).error).toBeDefined();
    await callTool();
    expect(handle).toHaveBeenCalledTimes(1);
    registry.revoke("alpha");
    expect((await rpc("read-after", "fs/read_text_file", { path: file })).error).toBeDefined();
    expect((await rpc("write-after", "fs/write_text_file", { path: file, content: "forbidden" })).error).toBeDefined();
    expect(fs.readFileSync(file, "utf8")).toBe("ok");
    await callTool();
    expect(handle).toHaveBeenCalledTimes(1);
    await expect(service.request({ operation: "steer", runId: request.requestId, prompt: "blocked" })).rejects.toThrow(/revoked/);
    expect(acp.seenPrompts).toHaveLength(1);
    const stopped = await service.request({ operation: "cancel", runId: request.requestId });
    expect(stopped).toMatchObject({ type: "run", run: { state: "cancelled" } });
  });

  it.each(["initialize", "thread/start"])("does not submit Codex worker input after revocation in %s", async (method) => {
    const { registry, run, acp } = fixture({ handlers: {
      [method]: () => {
        registry.revoke("alpha");
        return { thread: { id: "thread" } };
      },
    } });
    const result = await run({
      taskId: "worker", mainBrain: undefined, binding: { kind: "codex", envId: "local", executable: process.execPath },
      workspaceMode: "direct",
    });
    expect(result).toMatchObject({ state: "failed", error: expect.stringMatching(/revoked/) });
    const sent = acp.sent.map((m) => m.method);
    expect(sent).toContain(method);
    expect(sent).not.toContain(method === "initialize" ? "thread/start" : "turn/start");
  });

  it("checks Claude again after SDK initialization and before resolving attachment bytes", async () => {
    const { root, registry, request, acp } = fixture();
    const submitted = vi.fn(), close = vi.fn();
    const inputsDir = path.join(root, "inputs");
    const image = path.join(inputsDir, "source.png");
    fs.mkdirSync(inputsDir);
    fs.writeFileSync(image, "test");
    const read = vi.spyOn(fs, "openSync");
    try {
      await expect(launchMainBrainAcpTurn({
        stateDir: root, projectRegistry: registry, inputsDir, executable: process.execPath,
        request: { ...request, binding: { ...request.binding, kind: "claude-code" },
          attachments: [{ name: "source.png", mimeType: "image/png", path: image }] },
        pipe: acp.pipeFactory, toolHandler: async () => ({}), event: vi.fn(), session: vi.fn(), submitted, complete: vi.fn(),
        claudeQueryFn: (() => ({
          initializationResult: async () => { registry.revoke("alpha"); return {}; },
          supportedModels: async () => [], close,
        })) as never,
      })).rejects.toThrow(/revoked/);
      expect(submitted).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(read.mock.calls.some(([p]) => p === image)).toBe(false);
    } finally { read.mockRestore(); }
  });

  it.each(["task", "inputs"])("does not follow a replaced %s folder into another project's attachments", (name) => {
    const { root, registry } = fixture();
    const other = path.join(root, "other");
    fs.mkdirSync(other);
    registry.authorize({ projectId: "beta", path: other, operationId: "grant-beta" });
    const task = path.join(registry.scratchRoot, "task");
    const inputs = path.join(task, "inputs");
    const image = path.join(inputs, "secret.png");
    fs.mkdirSync(inputs, { recursive: true });
    fs.writeFileSync(image, "allowed");
    const read = () => resolveSafeExternalImages({
      attachments: [{ name: "secret.png", mimeType: "image/png", path: image }],
      expectedInputsDir: inputs, maxCount: 1, maxFileBytes: 100, maxTotalBytes: 100, readBytes: true,
    });
    expect(read()).toHaveLength(1);
    const replace = name === "task" ? task : inputs;
    fs.renameSync(replace, path.join(root, "before"));
    fs.symlinkSync(other, replace, "dir");
    if (name === "task") fs.mkdirSync(path.join(other, "inputs"));
    fs.writeFileSync(image, "forbidden");
    expect(read()).toHaveLength(0);
  });

  it("resumes a proven native session only under the same grant and never shares a project process", async () => {
    const { registry, cwd, acp, run } = fixture();
    const first = await run();
    expect(first.state).toBe("completed");
    expect(first.sessionId).toBeTruthy();
    const next = { sessionId: first.sessionId, requestId: "run-2", runEpoch: 2 };
    expect((await run(next)).state).toBe("completed");
    expect(acp.pipes.map((p) => p.options.cwd)).toEqual([cwd, cwd]);
    expect(acp.sent.map((msg) => msg.method)).toContain("session/resume");
    const third = { ...next, requestId: "run-3", runEpoch: 3 };
    registry.authorize({ projectId: "alpha", path: cwd, revision: 2, operationId: "grant-again" });
    await expect(run({ ...third, grantRevision: 2 })).rejects.toThrow(/Native session/);
    await expect(run({ ...third, ...noGrant, cwd: "/" })).rejects.toThrow(/Native session/);
    expect(acp.pipes).toHaveLength(2);
    expect(EXTERNAL_AGENT_NODE_CAPABILITIES).toContain("external-project-brain-v1");
  });
});
