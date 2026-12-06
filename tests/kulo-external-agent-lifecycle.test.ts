import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  EXTERNAL_AGENT_NODE_CAPABILITIES, EnvManager, ExternalAgentService,
  ProjectDirectoryRegistry, type ExternalAgentToolHandler,
} from "@kulo/env";
import type {
  ExternalAgentRequest, ExternalAgentResponse, ExternalAgentRun,
  HindsightMemoryConfig, RolePreset, TicketRecord,
} from "@kulo/protocol";
import { startExternalAgentMcp } from "../packages/env/src/external-agent-mcp.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import type { ConnectionExecutionBackend } from "../packages/hub/src/connection-execution.js";
import {
  createExternalAgentToolHandler, externalAgentCollaborationFingerprint,
  type ExternalAgentToolCall, type ExternalAgentToolHost, type ExternalAgentToolSnapshot,
} from "../packages/hub/src/external-agent-tools.js";
import { MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import { reconcileConsumedResumeState } from "../packages/hub/src/prompts/external-agent.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { callMcpJsonRpc, createFakeAcpPipe } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const ROUTER_MEM = "router-mem-token-0000000000000001";
const WORKER_MEM = "worker-mem-token-0000000000000001";

afterEach(() => {
  vi.restoreAllMocks();
});

function runResp(
  ticket: TicketRecord,
  state: ExternalAgentRun["state"] = "cancelled",
  quiescent = true,
): ExternalAgentResponse {
  return {
    type: "run",
    run: {
      id: ticket.externalExecution!.runId!, taskId: ticket.id, runEpoch: ticket.runEpoch,
      kind: "codex", state, text: "", events: [], permissions: [], nextSequence: 1, quiescent,
    },
  };
}

function captureToolHandler() {
  let installed: ExternalAgentToolHandler | undefined;
  const orig = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) installed = h;
    orig.call(this, h);
  });
  return () => installed!;
}

async function lifecycleHub() {
  const f = await createHubFixture({ prefix: "kulo-ext-lc-", fallback: "Synthetic response" });
  const add = async (id: string, patch: Partial<TicketRecord> = {}) => {
    const conv = await f.hub.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "test-model" }, tools: [] } },
      ctx,
    );
    const now = Date.now();
    const ticket: TicketRecord = {
      id, commandId: `dispatch:${id}`, title: id, goal: "Lifecycle task", scope: "test",
      role: "coder", status: "running", envId: "device-test", workspaceDir: path.join(f.dir, "ws"),
      workerConversationId: Number(conv.id), runEpoch: 4, createdAt: now, updatedAt: now, startedRunningAt: now,
      externalExecution: { binding: { kind: "codex", envId: "device-test" }, runId: `run:${id}:4`, sessionId: `native:${id}` },
      ...patch,
    };
    await f.hub.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc);
      state.tickets[id] = ticket;
      if (ticket.status === "running") state.slots.holders.push(id);
    }, ctx);
    return ticket;
  };
  const readTicket = async (id: string) => (await f.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
  return { ...f, add, readTicket };
}

describe("External agent ticket lifecycle & resume reconciliation", () => {
  it("reconciles consumed resume state without wiping in-flight steers", () => {
    const live = { resumePrompt: "first\n\nsecond", resumeAttachmentIds: ["a1", "a2"] as string[] | undefined };
    reconcileConsumedResumeState(live, undefined, []);
    expect(live).toEqual({ resumePrompt: "first\n\nsecond", resumeAttachmentIds: ["a1", "a2"] });
    reconcileConsumedResumeState(live, "first", ["a1"]);
    expect(live).toEqual({ resumePrompt: "second", resumeAttachmentIds: ["a2"] });
    reconcileConsumedResumeState(live, "second", ["a2"]);
    expect(live).toEqual({ resumePrompt: undefined, resumeAttachmentIds: undefined });
  });

  it.each([false, true])("queues steer without replacing native run (waiting=%s)", async (waiting) => {
    const f = await lifecycleHub();
    const t = await f.add("ext-steer", waiting ? { waiting: { reason: "user", since: Date.now() } } : {});
    const native = vi.spyOn(f.hub.envManager, "requestExternalAgent");
    await expect(f.hub.steerTicket({ ticketId: t.id, text: "Bad", attachments: [{} as never] }))
      .rejects.toMatchObject({ code: "external_agent_attachments_unsupported" });
    await f.hub.steerTicket({ ticketId: t.id, text: "Inspect regression", commandId: "steer:1" });
    const cur = await f.readTicket(t.id);
    expect(cur).toMatchObject({ status: "running", runEpoch: 4, wakePending: true, externalExecution: t.externalExecution });
    expect(cur.resumePrompt).toContain("Inspect regression");
    expect(f.scripted?.calls).toHaveLength(0);
    expect(native).not.toHaveBeenCalled();
  });

  it("stops owned runs/children, retains cleanupPending, and survives restart/disconnect", async () => {
    const f = await lifecycleHub();
    const t = await f.add("ext-stop");
    const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async () => runResp(t));
    const legacy = vi.spyOn(f.hub.envManager, "releaseWorkerExecutionEnv");
    await f.hub.stopTicket(t.id, "User stopped");
    expect(native.mock.calls.map(([, r]) => r)).toEqual([
      { operation: "cancel", runId: t.externalExecution!.runId },
      { operation: "close", runId: t.externalExecution!.runId },
    ]);
    expect(legacy).not.toHaveBeenCalled();
    expect(await f.readTicket(t.id)).toMatchObject({ status: "stopped", runEpoch: 5, cleanupPending: false });

    for (const state of ["uncertain", "cancelled"] as const) {
      const u = await f.add(`ext-${state}`);
      native.mockImplementation(async () => runResp(u, state, false));
      await f.hub.stopTicket(u.id, "Stop");
      expect(await f.readTicket(u.id)).toMatchObject({ status: "stopped", cleanupPending: true });
    }

    for (const quiescent of [true, false]) {
      const p = await f.add(`p-${quiescent}`);
      const c = await f.add(`c-${quiescent}`, { parentTicketId: p.id });
      const seq: string[] = [];
      native.mockImplementation(async (_env, req) => {
        const target = "runId" in req && req.runId === c.externalExecution!.runId ? c : p;
        seq.push(`${target.id}:${req.operation}`);
        return runResp(target, "cancelled", target === p || quiescent);
      });
      await f.hub.stopTicket(p.id, "Stop tree");
      expect((await f.readTicket(c.id)).status).toBe("stopped");
      expect((await f.readTicket(p.id)).cleanupPending).toBe(!quiescent);
      expect(seq).toEqual([`${c.id}:cancel`, `${c.id}:close`, `${p.id}:cancel`, `${p.id}:close`]);
    }

    const live = await f.add("ext-live");
    native.mockClear();
    const changed = new Promise<void>((r) => {
      const unsub = f.hub.subscribe({
        onTickets: () => {
          unsub();
          r();
        },
      });
    });
    f.hub.envManager.setDeviceDisplayName("device-test", "Disconnected");
    await changed;
    expect(await f.readTicket(live.id)).toMatchObject({ status: "running", runEpoch: 4 });
    expect(native).not.toHaveBeenCalled();

    await f.hub.close();
    const reopened = await openTestHub({
      models: f.models,
      config: {
        stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot,
        enableLocalEnv: false, watchdogMinutes: 0, memory: { enabled: false },
        model: { baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", defaultProvider: "openai", defaultModel: "test-model", thinkingLevel: "off", apiKey: "" },
      },
    });
    registerCleanup(() => reopened.close());
    const after = (await reopened.harness.snapshot(KuloStateDoc, ctx))!.tickets[live.id]!;
    expect(after).toMatchObject({ status: "running", runEpoch: 4 });
    expect(after.cleanupPending).not.toBe(true);
  });
});

describe("Task-scoped external agent tools & loopback MCP transport", () => {
  const scope = { envId: "local", runId: "run-1", taskId: "T-0001", runEpoch: 1 };
  const baseRole = makeRolePreset({ id: "ext-coder", label: "Codex", allowSubagents: true });

  function makeToolFixture() {
    const snap: ExternalAgentToolSnapshot = {
      ticket: {
        id: scope.taskId, commandId: "d-1", title: "Feature", goal: "Add bounded feature", scope: "src",
        role: baseRole.id, status: "running", envId: "local", workspaceDir: "/project", workerConversationId: 12,
        runEpoch: 1, createdAt: 1, updatedAt: 1, originConversationId: 99,
        externalExecution: { binding: { kind: "codex", envId: "local" }, runId: scope.runId },
      },
      role: { ...baseRole },
      maxSubagents: 2,
      children: {},
    };
    const host: ExternalAgentToolHost = {
      read: vi.fn(async () => structuredClone(snap)),
      agents: vi.fn(async () => [
        { id: "checker", label: "Checker", whenToUse: "Review", readOnly: true },
        { id: "coder", label: "Coder", whenToUse: "Write", readOnly: false },
        { id: "remote", label: "Remote", whenToUse: "Remote", readOnly: true, envId: "server" },
      ]),
      report: vi.fn(async (_s, report) => ({ recorded: true, state: report.state })),
      delegate: vi.fn(async (_s, req) => {
        snap.children[req.requestId] = { taskId: "T-0002", fingerprint: req.fingerprint };
        return { taskId: "T-0002", state: "queued" };
      }),
      inspect: vi.fn(async (_s, childId) => ({ taskId: childId, state: "completed", summary: "Reviewed" })),
    };
    const invoke = (name: string, args: Record<string, unknown> = {}, extra: Partial<ExternalAgentToolCall> = {}) =>
      createExternalAgentToolHandler(host)({ ...scope, name, args, ...extra });
    return { snap, host, invoke };
  }

  it.each([{ envId: "other" }, { runEpoch: 2 }, { runId: "other-run" }, { taskId: "T-0099" }])(
    "rejects stale or foreign caller %j",
    async (extra) => {
      const { invoke, host } = makeToolFixture();
      await expect(invoke("kulo_task_report", { state: "ready", summary: "done" }, extra))
        .rejects.toMatchObject({ code: "external_task_scope_expired" });
      expect(host.report).not.toHaveBeenCalled();
    },
  );

  it("enforces brief isolation, revocation, readOnly filtering, idempotency, redaction & child guards", async () => {
    const { snap, host, invoke } = makeToolFixture();
    const brief = (await invoke("kulo_task_context")) as Record<string, unknown>;
    expect(brief).toMatchObject({ taskId: "T-0001", workspaceDir: "/project", allowSubagents: true });
    for (const priv of ["originConversationId", "externalExecution", "connectionIds"]) {
      expect(brief).not.toHaveProperty(priv);
    }

    await expect(invoke("kulo_task_exec", { command: "pwd" })).rejects.toMatchObject({ code: "external_task_tool_unknown" });
    await expect(invoke("kulo_task_report", { state: "ready", summary: "Done", task_id: "T-9999" })).rejects.toMatchObject({ code: "invalid_task_tool_arguments" });
    await expect(invoke("kulo_request_collaboration", { request_id: "constructor", agent_id: "checker", goal: "R" })).rejects.toMatchObject({ code: "invalid_task_tool_arguments" });

    await invoke("kulo_task_report", { state: "progress", summary: "password=private-value" });
    expect(JSON.stringify(vi.mocked(host.report).mock.calls)).not.toContain("private-value");
    await expect(invoke("kulo_request_collaboration", { request_id: "r1", agent_id: "checker", goal: "Use password=private-value" }))
      .rejects.toMatchObject({ code: "external_collaboration_secret" });

    snap.ticket.readOnly = true;
    expect(await invoke("kulo_agents")).toEqual({ agents: [{ id: "checker", label: "Checker", whenToUse: "Review", readOnly: true }] });
    for (const id of ["coder", "remote"]) {
      await expect(invoke("kulo_request_collaboration", { request_id: id, agent_id: id, goal: "R" }))
        .rejects.toMatchObject({ code: "external_collaboration_target_denied" });
    }
    snap.ticket.readOnly = false;

    const collab = { request_id: "rev-1", agent_id: "checker", goal: "Review", acceptance: "Regs" };
    expect(await invoke("kulo_request_collaboration", collab)).toEqual({ taskId: "T-0002", state: "queued" });
    snap.maxSubagents = 1;
    expect(await invoke("kulo_request_collaboration", collab)).toEqual({ taskId: "T-0002", state: "completed", summary: "Reviewed" });
    expect(host.delegate).toHaveBeenCalledTimes(1);
    await expect(invoke("kulo_request_collaboration", { ...collab, goal: "Different" })).rejects.toMatchObject({ code: "external_collaboration_request_conflict" });
    await expect(invoke("kulo_request_collaboration", { ...collab, request_id: "rev-2" })).rejects.toMatchObject({ code: "external_collaboration_limit" });

    expect(await invoke("kulo_child_task", { task_id: "T-0002" })).toMatchObject({ summary: "Reviewed" });
    await expect(invoke("kulo_child_task", { task_id: "T-0003" })).rejects.toMatchObject({ code: "external_child_task_forbidden" });

    snap.role!.allowSubagents = false;
    await expect(invoke("kulo_agents")).rejects.toMatchObject({ code: "external_collaboration_disabled" });
    snap.role!.allowSubagents = true;
    snap.ticket.status = "stopped";
    await expect(invoke("kulo_task_context")).rejects.toMatchObject({ code: "external_task_scope_expired" });
    snap.ticket.status = "running";
    snap.ticket.waiting = { reason: "user", since: 1 };
    await expect(invoke("kulo_task_context")).rejects.toMatchObject({ code: "external_task_scope_expired" });
    delete snap.ticket.waiting;
    snap.maxSubagents = 3;

    host.agents = vi.fn(async () => {
      snap.ticket.runEpoch += 1;
      return [{ id: "checker", label: "Checker", whenToUse: "R", readOnly: true }];
    });
    await expect(invoke("kulo_request_collaboration", { request_id: "rev-3", agent_id: "checker", goal: "R" }))
      .rejects.toMatchObject({ code: "external_task_scope_expired" });

    expect(externalAgentCollaborationFingerprint({ agentId: "checker", goal: "Review" })).toBe(
      externalAgentCollaborationFingerprint({ agentId: "checker", goal: "Review", acceptance: undefined }),
    );
    expect(externalAgentCollaborationFingerprint({ agentId: "checker", goal: "Review" })).not.toBe(
      externalAgentCollaborationFingerprint({ agentId: "coder", goal: "Review" }),
    );
  });

  it("secures per-run loopback MCP transport, dynamic instructions & 256 KiB CJK deliverables", async () => {
    let deliverableLen = 0;
    const one = await startExternalAgentMcp({
      ...scope,
      cwd: os.tmpdir(),
      allowSubagents: false,
      memoryEnabled: false,
      hasConnections: false,
      handler: async (inv) => {
        deliverableLen = String(inv.args.deliverable ?? "").length;
        return { recorded: true };
      },
    });
    registerCleanup(() => one.close());
    const two = await startExternalAgentMcp({
      ...scope,
      cwd: "/project",
      allowSubagents: true,
      handler: vi.fn(async () => {
        throw new Error("password=private-value");
      }),
    });
    registerCleanup(() => two.close());

    expect(one.server.url).toBe(`http://127.0.0.1:${one.port}/mcp`);
    const auth1 = one.server.headers[0]!.value;
    const auth2 = two.server.headers[0]!.value;

    const init = await callMcpJsonRpc(one.server.url, auth1, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    const instr = String((init.body.result as { instructions?: string }).instructions ?? "");
    for (const hidden of ["kulo_request_collaboration", "kulo_memory_", "kulo_connections"]) {
      expect(instr).not.toContain(hidden);
    }

    const list1 = await callMcpJsonRpc(one.server.url, auth1, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(((list1.body.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)).toEqual(["kulo_task_context", "kulo_task_report"]);
    const execDenied = await callMcpJsonRpc(two.server.url, auth2, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "kulo_task_exec", arguments: { command: "pwd" } } });
    expect((execDenied.body.error as { code: number }).code).toBe(-32602);

    const bigCjk = "测试报告内容".repeat(4_500);
    const rep = await callMcpJsonRpc(one.server.url, auth1, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "kulo_task_report", arguments: { state: "ready", summary: "完成", deliverable: bigCjk } },
    });
    expect(rep.status).toBe(200);
    expect(deliverableLen).toBe(bigCjk.length);

    expect((await fetch(one.server.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"jsonrpc":"2.0","id":5,"method":"tools/list"}' })).status).toBe(401);
    expect((await callMcpJsonRpc(one.server.url, auth2, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status).toBe(401);
    expect((await fetch(one.server.url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: auth1, Origin: "https://evil.example" }, body: '{"jsonrpc":"2.0","id":5,"method":"tools/list"}' })).status).toBe(403);
    const rebind = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        one.server.url,
        {
          method: "POST",
          headers: { Host: "attacker.example", Authorization: auth1, "Content-Type": "application/json" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.once("error", reject);
      req.end('{"jsonrpc":"2.0","id":5,"method":"tools/list"}');
    });
    expect(rebind).toBe(403);
    expect((await fetch(one.server.url, { method: "POST", headers: { Authorization: auth1, "Content-Type": "application/json" }, body: JSON.stringify({ text: "x".repeat(270_000) }) })).status).toBe(413);
    expect((await fetch(one.server.url, { method: "POST", headers: { Authorization: auth1, "Content-Type": "text/plain" }, body: "{}" })).status).toBe(415);

    const errRes = await callMcpJsonRpc(two.server.url, auth2, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "kulo_task_context", arguments: {} } });
    const errBody = errRes.body.result as { isError: boolean; content: Array<{ text: string }> };
    expect(errBody.isError).toBe(true);
    expect(errBody.content[0]?.text).not.toContain("private-value");

    await one.close();
    await expect(callMcpJsonRpc(one.server.url, auth1, { jsonrpc: "2.0", id: 7, method: "tools/list" })).rejects.toThrow();
    expect((await callMcpJsonRpc(two.server.url, auth2, { jsonrpc: "2.0", id: 7, method: "tools/list" })).status).toBe(200);
  });
});

describe("Default kulo-task MCP, delayed ack race, review-pack isolation & Watchdog", () => {
  it("mounts default kulo-task MCP with shared memory, sealed connections, artifact staging & worklog", async () => {
    const root = useTempDir("kulo-ext-p3-");
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "proj-mem");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "index.ts"), "export const v = 1;\n");
    const fakeCodex = path.join(root, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex 0.1.0'\n", { mode: 0o755 });

    const sharedDocs = [{ document_id: "doc-1", content: "架构约定：所有 API 错误统一返回 ProjectError code。", tags: ["scope:project"] }];
    const privateHits: string[] = [];
    const sharedWrites: unknown[] = [];
    const hindsightSrv = await createMockHttpServer((req) => {
      const auth = req.headers.authorization?.replace("Bearer ", "");
      const role = auth === ROUTER_MEM ? "router" : auth === WORKER_MEM ? "worker" : "none";
      if (role === "none") return { status: 401, body: {} };
      if (req.pathname === "/v1/kulo/access") {
        return {
          policyVersion: 1, role,
          banks: {
            private: { id: "private-bank", read: role === "router", write: role === "router" },
            shared: { id: "shared-bank", read: true, write: role === "worker" },
          },
        };
      }
      if (req.pathname === "/v1/version") return { version: "1.2.1" };
      if (req.pathname.includes("/private-bank/")) {
        if (role !== "router") return { status: 403, body: { error: "denied" } };
        privateHits.push(req.pathname);
      }
      if (req.pathname.includes("/shared-bank/")) {
        if (req.pathname.endsWith("/memories/recall")) {
          return { results: sharedDocs.map((d) => ({ id: d.document_id, document_id: d.document_id, text: d.content, tags: d.tags, type: "experience" })) };
        }
        if (req.pathname.endsWith("/memories") && req.method === "POST") {
          const body = req.json<{ operation_id?: string; items?: typeof sharedDocs }>();
          sharedWrites.push(body);
          for (const item of body.items ?? []) sharedDocs.push(item);
          return { status: 202, body: { operation_id: body.operation_id ?? "op-1", async: true, success: true, bank_id: "shared-bank" } };
        }
        if (req.pathname.includes("/operations/")) return { operation_id: req.pathname.split("/").at(-1), status: "completed" };
      }
      return { status: 404, body: {} };
    });

    const connSecret = "sk-conn-sealed-secret-9876543210";
    const vault = new LocalConnectionVault({ stateDir, keyStore: { getOrCreateKey: async () => Buffer.alloc(32, 23) } });
    const executeConn = vi.fn<ConnectionExecutionBackend["execute"]>(async (_c, secrets, op) => ({
      kind: op.kind, status: 200, output: `ok (secret_present=${Boolean(secrets.apiKey)}, leaked=${connSecret})`,
    }));
    const connManager = new KuloConnections({
      stateDir, vault, platform: "darwin",
      executor: { scan: vi.fn(async () => ({ fingerprint: "SHA256:t", lines: [] })), trust: vi.fn(async () => {}), execute: executeConn },
    });

    const getHandler = captureToolHandler();
    const memory: HindsightMemoryConfig = {
      enabled: true, endpoint: hindsightSrv.url, endpoints: [], caCertPem: "",
      routerApiKey: ROUTER_MEM, workerApiKey: WORKER_MEM, routerApiKeyEnv: "", workerApiKeyEnv: "",
      authFile: "", autoAttachTopLevelRouters: false, banks: { private: "private-bank", shared: "shared-bank" },
    };
    const f = await createHubFixture({
      prefix: "kulo-p3-hub-", fallback: "Reviewed", enableLocalEnv: true,
      hubInit: { connectionManager: connManager },
      config: {
        stateDir, localEnvRoot: path.join(root, "workspace"), memory,
        roles: {
          "codex-dev": makeRolePreset({
            id: "codex-dev", label: "Codex", modelId: "gpt-5-codex",
            external: { kind: "codex", envId: "local", executable: fakeCodex, verifiedAt: 1_700_000_000_000 },
          }),
        },
      },
    });
    const savedConn = await connManager.save({ name: "Staging API", kind: "api-key", url: "https://staging.example.test", secrets: { apiKey: connSecret } });
    const project = await f.hub.projects.create({ commandId: "proj-mem", name: "Memory Project", deviceId: "local", workspaceDir: projectDir });
    const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(root, "ctrl", "grants.json"), scratchRoot: path.join(root, "workspace", "scratch") });
    registry.authorize({ id: project.directoryId, projectId: project.id, path: projectDir, operationId: "g-1" });

    let mcpToolNames: string[] = [];
    let privCode = 0;
    let recallText = "";
    let connList = "";
    let connUse = "";
    let observedPrompt = "";
    let mcpCfg: { url: string; http_headers: Record<string, string> } | undefined;

    const fake = createFakeAcpPipe({
      codexModels: [{ id: "gpt-5-codex", displayName: "GPT-5 Codex", isDefault: true }],
      handlers: {
        "thread/start": (msg) => {
          mcpCfg = (msg.params?.config as Record<string, { url: string; http_headers: Record<string, string> }> | undefined)?.["mcp_servers.kulo-task"];
          return { thread: { id: "thread-mem-1" } };
        },
      },
      onCodexTurn: async (params, pipe) => {
        observedPrompt = ((params.input as Array<{ text?: string }>)?.[0]?.text) ?? "";
        const auth = mcpCfg!.http_headers.Authorization ?? mcpCfg!.http_headers.authorization ?? "";
        const rpc = (id: number, method: string, p?: unknown) => callMcpJsonRpc(mcpCfg!.url, auth, { jsonrpc: "2.0", id, method, params: p });
        const call = (id: number, name: string, args: unknown) => rpc(id, "tools/call", { name, arguments: args });
        const txt = (res: { body: Record<string, unknown> }) => ((res.body.result as { content?: Array<{ text: string }> })?.content?.[0]?.text) ?? "";

        mcpToolNames = (((await rpc(1, "tools/list")).body.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
        privCode = ((await call(2, "kulo_memory_recall", { query: "secret", bank: "private" })).body.error as { code?: number })?.code ?? 0;
        recallText = txt(await call(3, "kulo_memory_recall", { query: "API 错误约定" }));
        await call(4, "kulo_memory_ingest", { title: "约定", content: "staged 默认启用" });
        connList = txt(await call(5, "kulo_connections", {}));
        connUse = txt(await call(6, "kulo_connection_use", { connection_id: savedConn.id, operation: "http", path: "/v1/health", method: "GET" }));
        fs.writeFileSync(path.join(pipe.options.cwd, "summary.html"), "<!doctype html><html><body><h1>OK</h1></body></html>\n");
        await call(7, "kulo_task_report", { state: "ready", summary: "完成", deliverable: "详见 summary.html", files: [{ path: "summary.html", name: "summary.html", mime_type: "text/html" }] });
        pipe.emit({ method: "turn/completed", params: { threadId: "thread-mem-1", turn: { id: fake.latestTurnId, status: "completed" } } });
      },
    });
    const svc = new ExternalAgentService({ envId: "local", rootDir: path.join(root, "workspace"), projectRegistry: registry, toolHandler: getHandler(), pipeFactory: fake.pipeFactory });
    registerCleanup(() => svc.close());
    vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation((_id, req) => svc.request(req));

    const card = await f.hub.dispatchTicket({
      commandId: "dispatch-p3", title: "检查 API", goal: "查阅共享记忆", scope: "**",
      role: "codex-dev", projectId: project.id, connectionIds: [savedConn.id],
    });
    await waitFor(async () => (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id]?.status === "ready");

    expect(mcpToolNames).toEqual(expect.arrayContaining(["kulo_task_context", "kulo_task_report", "kulo_memory_recall", "kulo_memory_ingest", "kulo_connections", "kulo_connection_use"]));
    expect(mcpToolNames).not.toContain("kulo_request_collaboration");
    expect(observedPrompt).toContain("ProjectError code");
    expect(privCode).toBe(-32602);
    expect(privateHits).toEqual([]);
    expect(recallText).toContain("ProjectError code");
    expect(executeConn).toHaveBeenCalledTimes(1);
    expect(connList).toContain(savedConn.id);
    expect(connList).not.toContain(connSecret);
    expect(connUse).toContain("secret_present=true");
    expect(connUse).not.toContain(connSecret);
    expect((await f.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[card.id]?.latestReport?.attachments?.[0]?.name).toBe("summary.html");
    await waitFor(async () => {
      const mem = await f.hub.harness.snapshot(MemoryLifecycleDoc, ctx);
      return Object.values(mem?.worklogs ?? {}).some((w) => w.ticketId === card.id) && sharedWrites.length >= 2;
    });
  });

  it("preserves in-flight steer & Claude cache instructions, isolates review packs & effectiveReadOnly", async () => {
    let releaseAck!: () => void;
    const ackGate = new Promise<void>((r) => { releaseAck = r; });
    let finish1 = false;
    let finish2 = false;
    let finishRo = false;
    let steerCardId = "";
    let roCardId = "";

    const getHandler = captureToolHandler();
    const roles: Record<string, RolePreset> = {
      "claude-code": makeRolePreset({ id: "claude-code", provider: "native", modelId: "claude-sonnet", external: { kind: "claude-code", envId: "computer-a", verifiedAt: 1_700_000_000_000 } }),
      "ro-codex": makeRolePreset({ id: "ro-codex", readOnly: true, allowSubagents: true, provider: "native", modelId: "gpt-5-codex", external: { kind: "codex", envId: "computer-a", verifiedAt: 1_700_000_000_000 } }),
      "ro-claude": makeRolePreset({ id: "ro-claude", readOnly: true, provider: "native", modelId: "claude-sonnet", external: { kind: "claude-code", envId: "computer-a", verifiedAt: 1_700_000_000_000 } }),
    };
    const f = await createHubFixture({ prefix: "kulo-ext-opt-", fallback: "OK", config: { maxConcurrentWorkers: 2, roles } });
    const toolHandler = getHandler();
    const device = makeEnvDescriptor({ id: "computer-a", name: "computer-a", kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: path.join(f.dir, "computer-a"), capabilities: ["worker-isolation", ...EXTERNAL_AGENT_NODE_CAPABILITIES] });
    fs.mkdirSync(device.rootDir, { recursive: true });
    vi.spyOn(f.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === device.id ? device : undefined));
    vi.spyOn(f.hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(device)]);
    vi.spyOn(f.hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(device.id);
    vi.spyOn(f.hub.envManager, "pickDefaultEnvId").mockReturnValue(device.id);
    vi.spyOn(f.hub.envManager, "createExecutionEnv").mockImplementation((_id, cwd) => new NodeExecutionEnv({ cwd }));
    vi.spyOn(f.hub.envManager, "authorizeProjectDirectory").mockImplementation(async (_id, inp) => ({ projectId: inp.projectId, workspaceDir: inp.path, directoryId: `dir:${inp.path}`, revision: inp.revision ?? 1, scratchRoot: path.join(f.dir, "ps"), platform: "linux" }));

    const runs = new Map<string, ExternalAgentRun>();
    const runRequests: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
    vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req) => {
      if (req.operation === "run") {
        runRequests.push(req);
        if (req.taskId === steerCardId && req.runEpoch === 1) await ackGate;
        const created: ExternalAgentRun = {
          id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
          sessionId: req.sessionId ?? `session-${req.taskId}`, state: "running", text: "", events: [],
          permissions: [], nextSequence: 1, quiescent: false,
          ...(req.workspaceMode === "staged" ? { stagedCwd: path.join(f.dir, "staged", req.taskId) } : {}),
        };
        runs.set(created.id, created);
        return { type: "run", run: structuredClone(created) };
      }
      const cur = runs.get("runId" in req ? req.runId : "")!;
      if (req.operation === "close") return { type: "run", run: { ...cur, quiescent: true } };
      const pending = (cur.taskId === steerCardId && !(cur.runEpoch === 1 ? finish1 : finish2)) || (cur.taskId === roCardId && !finishRo);
      const next: ExternalAgentRun = pending ? cur : { ...cur, state: "completed", text: `Done ${cur.runEpoch}`, quiescent: true, nextSequence: 2, events: [{ sequence: 1, at: Date.now(), type: "state", text: "completed" }] };
      runs.set(cur.id, next);
      return { type: "run", run: structuredClone(next) };
    });

    const projDir = path.join(f.dir, "demo-project");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = await f.hub.projects.create({ commandId: "p-cache", name: "Cache", deviceId: "computer-a", workspaceDir: projDir });
    const steerCard = await f.hub.dispatchTicket({ commandId: "d-steer", title: "Steer", goal: "Init", scope: "src/**", role: "claude-code", projectId: proj.id });
    steerCardId = steerCard.id;
    await waitFor(() => runRequests.length === 1);

    const up = f.hub.uploads.saveUpload({ name: "extra.txt", mimeType: "text/plain", bytes: Buffer.from("EXTRA_NOTE") });
    await f.hub.steerTicket({ commandId: "steer-ack", ticketId: steerCard.id, text: "INFLIGHT_STEER_SURVIVES", attachments: [{ id: up.id }] });
    releaseAck();
    await waitFor(async () => Boolean((await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[steerCard.id]?.externalExecution?.stagedCwd));

    const req0 = runRequests[0]!;
    const callTool = (r: typeof req0, name: string, args: Record<string, unknown> = {}) =>
      toolHandler({ envId: "computer-a", runId: r.requestId, taskId: r.taskId, runEpoch: 1, cwd: r.cwd, allowSubagents: r.allowSubagents, name, args });
    const sCtx = (await callTool(req0, "kulo_task_context")) as Record<string, unknown>;
    expect(sCtx.workspaceDir).toBe(sCtx.stagedCwd);
    expect(sCtx.workspaceDir).not.toBe(projDir);

    finish1 = true;
    await waitFor(() => runRequests.length === 2);
    expect(runRequests[1]!.prompt).toContain("INFLIGHT_STEER_SURVIVES");
    expect(runRequests[1]!.prompt).toContain("extra.txt");
    expect(runRequests[1]!.developerInstructions).toBe(req0.developerInstructions);
    finish2 = true;
    await waitFor(async () => (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[steerCard.id]?.status === "ready");

    const userSum = f.hub.uploads.saveUpload({ name: "summary.md", mimeType: "text/markdown", bytes: Buffer.from("USER_SUMMARY") });
    const revCard = await f.hub.dispatchTicket({ commandId: "d-rev", title: "Review", goal: "Audit", scope: "src/**", role: "ro-codex", projectId: proj.id, reviewTicketId: steerCard.id, attachmentIds: [userSum.id] });
    await waitFor(async () => (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[revCard.id]?.status === "ready");
    const revReq = runRequests.find((r) => r.taskId === revCard.id)!;
    const uMatch = revReq.prompt.match(/([^\s]+inputs\/01-summary\.md)/);
    const rMatch = revReq.prompt.match(new RegExp(`([^\\s]+inputs/review-${steerCard.id}/[^\\s]+summary\\.md)`));
    expect(fs.readFileSync(uMatch![1]!, "utf8")).toBe("USER_SUMMARY");
    expect(fs.readFileSync(rMatch![1]!, "utf8")).toContain(steerCard.id);

    const roCard = await f.hub.dispatchTicket({ commandId: "d-ro", title: "RO", goal: "Inspect", scope: "**", role: "ro-codex" });
    roCardId = roCard.id;
    const roReq = await waitFor(() => runRequests.find((r) => r.taskId === roCard.id));
    const agents = (await callTool(roReq, "kulo_agents")) as { agents: Array<{ id: string }> };
    expect(agents.agents.map((a) => a.id)).toContain("ro-claude");
    expect(agents.agents.map((a) => a.id)).not.toContain("claude-code");
    await expect(callTool(roReq, "kulo_request_collaboration", { request_id: "w1", agent_id: "claude-code", goal: "Edit" }))
      .rejects.toMatchObject({ code: "external_collaboration_target_denied" });
    const rep = (await callTool(roReq, "kulo_task_report", { state: "ready", summary: "Done" })) as Record<string, unknown>;
    expect(String(rep.instruction ?? "")).toContain("End your turn immediately");
    finishRo = true;
    await waitFor(async () => (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[roCard.id]?.status === "ready");
  });

  it("alerts Watchdog on stalled run (exempting pending permissions) and recovers via interrupt+steer", async () => {
    const root = useTempDir("kulo-ext-wd-");
    const fakeAgy = path.join(root, "agy");
    fs.writeFileSync(fakeAgy, "#!/bin/sh\necho 'agy 1.0.0'\n", { mode: 0o755 });

    const f = await createHubFixture({
      prefix: "kulo-wd-hub-", fallback: "[WATCHDOG_OK]", enableLocalEnv: true,
      hubInit: { watchdogCheckIntervalMs: 40, watchdogStallMsOverride: 140 },
      config: {
        localEnvRoot: path.join(root, "workspace"), watchdogMinutes: 1,
        roles: {
          "agy-coder": makeRolePreset({
            id: "agy-coder", label: "Antigravity",
            external: { kind: "antigravity", envId: "local", executable: fakeAgy, verifiedAt: 1_700_000_000_000 },
          }),
        },
      },
    });
    const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(root, "ctrl", "grants.json"), scratchRoot: path.join(root, "workspace", "scratch") });
    let epochRuns = 0;
    const fake = createFakeAcpPipe({
      sessionIdPrefix: "acp-keep",
      autoFinish: false,
      onTurn: (turn) => {
        epochRuns += 1;
        if (epochRuns === 1) {
          turn.emitTool("Running slow grep");
        } else {
          turn.emitText("Recovered in resumed session.");
          turn.finish();
        }
      },
    });
    const svc = new ExternalAgentService({ envId: "local", rootDir: path.join(root, "workspace"), projectRegistry: registry, pipeFactory: fake.pipeFactory });
    registerCleanup(() => svc.close());
    vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation((_id, req) => svc.request(req));

    const permConv = await f.hub.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "test-model" }, tools: [] } },
      ctx,
    );
    await f.hub.harness.commit(async (tx) => {
      const state = await tx.doc(KuloStateDoc);
      const old = Date.now() - 10_000;
      state.tickets["T-perm"] = {
        id: "T-perm", commandId: "cmd-perm", title: "Wait", goal: "Wait", scope: "**", role: "agy-coder",
        status: "running", envId: "local", workspaceDir: path.join(root, "workspace", "table", "T-perm"),
        workerConversationId: Number(permConv.id), runEpoch: 1, createdAt: old, updatedAt: old, startedRunningAt: old,
        externalExecution: {
          binding: { kind: "antigravity", envId: "local", executable: fakeAgy, verifiedAt: 1_700_000_000_000 },
          runId: "run-perm-1", lastActivityAt: old,
          pendingPermissions: [{ id: "p-1", title: "Approve?", choices: [{ id: "yes", label: "Yes" }] }],
        },
      };
    }, ctx);

    const card = await f.hub.dispatchTicket({ commandId: "d-stalled", title: "Stalled", goal: "Test watchdog", scope: "**", role: "agy-coder" });
    await waitFor(async () => {
      const entries = await f.hub.rootConversation.entries({}, 80, undefined, ctx);
      const wd = entries.items.filter((e) => e.kind === "kulo.worker_watchdog");
      return wd.some((e) => (e.data as { ticketId?: string })?.ticketId === card.id)
        && !wd.some((e) => (e.data as { ticketId?: string })?.ticketId === "T-perm");
    });

    const inspected = await f.hub.inspectWorker(card.id, ctx);
    expect(inspected.external).toMatchObject({ kind: "antigravity", sessionId: "acp-keep-1" });
    expect(inspected.recentEntries.some((e) => e.summary.includes("[tool] Running slow grep"))).toBe(true);

    await f.hub.steerTicket({ commandId: "steer-int", ticketId: card.id, text: "Skip grep.", interrupt: true }, ctx);
    await waitFor(async () => {
      const t = (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[card.id];
      return t?.status === "ready" && t.runEpoch === 2;
    });
    expect(fake.sent.filter((m) => m.method === "session/new")).toHaveLength(1);
    expect(fake.sent.find((m) => m.method === "session/resume")?.params?.sessionId).toBe("acp-keep-1");
    expect((await f.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[card.id]?.latestReport?.deliverable)
      .toContain("Recovered in resumed session.");

    await waitFor(async () => {
      const entries = await f.hub.rootConversation.entries({}, 100, undefined, ctx);
      const relays = entries.items.filter((e) => e.kind === "kulo.worker_relay" && (e.data as { ticketId?: string })?.ticketId === card.id);
      return relays.length === 1 && (relays[0]!.data as { state?: string }).state === "ready";
    });
  });
});
