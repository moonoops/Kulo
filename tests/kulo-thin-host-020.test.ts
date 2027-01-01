import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import {
  createRegistry, defineExtension, Harness, MemoryStorage, ROOT_CONVERSATION_ID,
  type ToolExecutionApi, type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { arbitrateCapabilities, LivingSummaryService } from "@kulo/hub";
import {
  EnvManager, ExternalAgentService, isValidExternalStreamDelta,
  launchMainBrainAcpTurn, prepareAgentSkillLaunch, prepareMainBrainAcpLaunchConfig,
  projectKuloSkillsForAgent, resolveMainBrainPosture, resolveWarmAcpArgs,
  WarmSessionPool,
} from "@kulo/env";
import {
  defaultRolePresets,
  type CapabilityArbitrationInput, type ExternalAgentKind, type ExternalAgentStreamDelta,
  type ExternalClientConnection, type TicketRecord, type WorkerReportRecord,
} from "@kulo/protocol";
import { isProtectedAcpPath } from "../packages/env/src/external-agent-drivers.js";
import { isExternalAgentRequest } from "../packages/env/src/external-agent-validation.js";
import { filterNativeAgentEnvironment } from "../packages/env/src/external-agent-env.js";
import { startExternalAgentMcp, startMainBrainMcp } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { ComputerService } from "../packages/hub/src/computer/computer-service.js";
import { ComputerSurfaceRegistry } from "../packages/hub/src/computer/computer-surfaces.js";
import { resolveAgentDispatch } from "../packages/hub/src/agent-routing.js";
import { createHubCapabilityAssembly } from "../packages/hub/src/core/hub-capabilities-wiring.js";
import { createExternalAgentToolHandler } from "../packages/hub/src/external-agent-tools.js";
import { MainBrainAcpRunner } from "../packages/hub/src/main-brain-acp-runner.js";
import { createOrchestratorCodingGuardExtension } from "../packages/hub/src/orchestrator-coding-guard.js";
import { buildExternalAgentRunRequest } from "../packages/hub/src/prompts/external-agent.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings-doc.js";
import { KuloStateDoc, WorkerRelayEntry, type KuloDurableState } from "../packages/hub/src/state.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { callMcpJsonRpc, createFakeAcpPipe } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createEnvWsHost } from "./helpers/net-ws-harness.js";
import { registerDataKey } from "../packages/hub/src/core/protected-sqlite.js";
import { makeExecutable, registerCleanup, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const j = path.join;
const TOOL_SCOPE = { envId: "local", runId: "run-1", taskId: "T-1", runEpoch: 1 } as const;
const BASE_HOST = {
  browserEnabled: true, desktopEnabled: true, androidOnline: true,
  memoryEnabled: true, hasConnections: true, allowCollab: true, hasSkills: true,
} as const;

const makeReg = (root: string, envId = "local") =>
  new ProjectDirectoryRegistry({ deviceId: envId, filePath: j(root, "ctrl", "grants.json"), scratchRoot: j(root, "scratch") });

function makeTicket(overrides: Partial<TicketRecord> = {}): TicketRecord {
  return {
    id: "T-1", commandId: "cmd-1", title: "Verify 0.2.0", goal: "Run checks", scope: "repo", role: "coder",
    status: "running", envId: "local", workspaceDir: "/repo", projectId: "proj-1",
    workerConversationId: 2, originConversationId: 1, originTopicId: "root", runEpoch: 1, createdAt: 1, updatedAt: 1,
    externalExecution: { runId: "run-1", binding: { kind: "codex", envId: "local", verifiedAt: 1 }, allowSubagents: true, children: {} },
    ...overrides,
  };
}

const makeExtClient = (kind: ExternalAgentKind, envId = "local"): ExternalClientConnection => ({
  id: `${kind}:${envId}`, kind, envId, executable: `/usr/local/bin/${kind}`,
  models: [{ id: "m1", name: "M1", isDefault: true }], verifiedAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
});

function mcpClient(url: string, auth: string) {
  let id = 1;
  const rpc = (method: string, params?: unknown) =>
    callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: id++, method, ...(params ? { params } : {}) });
  return {
    rpc,
    list: async () => ((await rpc("tools/list")).body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name),
    call: (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args }),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("Kulo 0.2.0 Thin Host invariants", () => {
  it("1. WarmSessionPool: reuses resident process, keeps warm on cancel, evicts on cancelTimeout/idleTimeout, prewarms, preserves --process-per-session", async () => {
    expect(resolveWarmAcpArgs("antigravity", ["acp", "--process-per-session", "--agent", "kulo-main"], true)).toEqual(["acp", "--process-per-session", "--agent", "kulo-main"]);
    expect(resolveWarmAcpArgs("antigravity", ["acp", "--process-per-session"], false)).toEqual(["acp", "--process-per-session"]);
    expect(resolveWarmAcpArgs("dsh", ["--profile", "acp", "--process-per-session"], true)).toEqual(["--profile", "acp", "--process-per-session"]);

    const cwd = useTempDir("kulo-warm-");
    let ignoreCancel = false;
    const acp = createFakeAcpPipe({
      autoFinish: false,
      handlers: {
        "session/cancel": (msg, pipe) => {
          if (ignoreCancel) return;
          const sid = String(msg.params?.sessionId ?? "");
          const pending = [...acp.sent].reverse().find((m) => m.method === "session/prompt" && m.params?.sessionId === sid);
          if (pending?.id !== undefined) pipe.emit({ jsonrpc: "2.0", id: pending.id, result: { stopReason: "cancelled" } });
        },
      },
    });
    const pool = new WarmSessionPool({ idleTimeoutMs: 45, cancelTimeoutMs: 40 });
    registerCleanup(() => pool.closeAll());

    const key = { kind: "antigravity" as const, posture: "isolated_brain" as const, executable: "/bin/agy", isolationKey: "iso-1" };
    const req = { key, args: ["acp", "--process-per-session"], cwd, readOnly: true, noLocalClient: true, runtimePaths: [] as string[], pipeFactory: acp.pipeFactory };

    expect((await pool.prewarm(req)).reused).toBe(false);
    expect((await pool.prewarm(req)).reused).toBe(true);
    expect(acp.pipes).toHaveLength(1);
    expect(acp.pipes[0]!.options.args).toEqual(["acp", "--process-per-session"]);
    expect(pool.has(key)).toBe(true);

    const runTurn = async (prompt: string, cancelFirst = false) => {
      const lease = await pool.acquireTurn(req, { onRequest: async () => ({}), onNotification: () => {}, onFailed: vi.fn() });
      await lease.beginHandshake();
      const sid = String((await lease.rpc.call("session/new", { cwd, mcpServers: [] })).sessionId);
      lease.bindSession(sid);
      lease.endHandshake();
      const promptP = lease.rpc.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: prompt }] });
      if (cancelFirst) {
        await lease.cancel(sid);
        expect((await promptP).stopReason).toBe("cancelled");
      } else {
        await waitFor(() => acp.seenPrompts.includes(prompt));
        acp.emitFinish("end_turn");
        expect((await promptP).stopReason).toBe("end_turn");
      }
      lease.release();
      return lease;
    };

    expect((await runTurn("turn-one")).reused).toBe(true);
    expect((await runTurn("turn-two", true)).reused).toBe(true);
    expect((await runTurn("turn-three")).reused).toBe(true);
    expect(acp.pipes).toHaveLength(1);
    expect(acp.sent.some((m) => m.method === "session/cancel")).toBe(true);

    await waitFor(() => !pool.has(key), { timeoutMs: 2_000, intervalMs: 10 });
    expect(pool.size).toBe(0);

    ignoreCancel = true;
    const failedHung = vi.fn();
    const hungLease = await pool.acquireTurn(req, { onRequest: async () => ({}), onNotification: () => {}, onFailed: failedHung });
    expect(hungLease.reused).toBe(false);
    expect(acp.pipes).toHaveLength(2);
    await hungLease.beginHandshake();
    const hungSid = String((await hungLease.rpc.call("session/new", { cwd, mcpServers: [] })).sessionId);
    hungLease.bindSession(hungSid);
    hungLease.endHandshake();
    const hungPrompt = hungLease.rpc.call("session/prompt", { sessionId: hungSid, prompt: [{ type: "text", text: "hang" }] }).catch(() => "rejected");
    await hungLease.cancel(hungSid);
    await waitFor(() => !pool.has(key) && failedHung.mock.calls.length === 1, { timeoutMs: 2_000, intervalMs: 10 });
    expect(await hungPrompt).toBe("rejected");
  });

  it("2. Real-time push stream deltas: validates payloads & delivers immediately across ExternalAgentService and EnvManager", async () => {
    const validDelta: ExternalAgentStreamDelta = {
      envId: "remote-1", runId: "run-1", taskId: "task-1", runEpoch: 1, sequence: 1,
      state: "running", textDelta: "hello", event: { sequence: 1, at: Date.now(), type: "message", text: "hello" },
    };
    expect(isValidExternalStreamDelta(validDelta)).toBe(true);
    expect(isValidExternalStreamDelta({ ...validDelta, envId: "../bad" })).toBe(false);
    expect(isValidExternalStreamDelta({ ...validDelta, sequence: -1 })).toBe(false);
    expect(isValidExternalStreamDelta({ ...validDelta, textDelta: "x".repeat(256_001) })).toBe(false);
    expect(isValidExternalStreamDelta({ ...validDelta, error: "e".repeat(4_001) })).toBe(false);
    expect(isValidExternalStreamDelta({ ...validDelta, state: "bogus" })).toBe(false);
    expect(isValidExternalStreamDelta(JSON.parse('{"envId":"a","runId":"r","taskId":"t","runEpoch":1,"sequence":1,"__proto__":{"polluted":true}}'))).toBe(false);
    expect(isValidExternalStreamDelta({ ...validDelta, extraField: "injected" })).toBe(false);

    const root = useTempDir("kulo-delta-");
    const bin = makeExecutable(root, "bin/opencode", "#!/bin/sh\necho ok\n");
    const wsDir = j(root, "workspace", "proj");
    fs.mkdirSync(wsDir, { recursive: true });
    const acp = createFakeAcpPipe({ autoFinish: false });
    const svcDeltas: ExternalAgentStreamDelta[] = [];
    const host = await createEnvWsHost({ "remote-1": "tok-1" }, { capabilities: ["external-agents"] });
    const wsCli = await host.connect("remote-1", "tok-1", ["external-agents"]);

    const svc = new ExternalAgentService({
      envId: "remote-1", rootDir: j(root, "workspace"), projectRegistry: makeReg(root, "remote-1"), pipeFactory: acp.pipeFactory,
      onStreamDelta: (d) => { svcDeltas.push(d); wsCli.send({ type: "env.external_agent_stream_delta", delta: d }); },
    });
    registerCleanup(() => svc.close());
    const mgrDeltas: ExternalAgentStreamDelta[] = [];
    registerCleanup(host.manager.onExternalAgentStreamDelta((d) => mgrDeltas.push(d)));

    const started = await svc.request({
      operation: "run", binding: { kind: "opencode", envId: "remote-1", executable: bin },
      taskId: "T-STREAM", runEpoch: 1, requestId: "run-stream-1", prompt: "stream test", cwd: wsDir,
      readOnly: true, allowSubagents: false, timeoutMs: 10_000,
    });
    expect(started.type).toBe("run");
    await waitFor(() => acp.seenPrompts.length === 1);
    acp.emitThought("thinking-chunk");
    acp.emitText("text-chunk");
    await waitFor(() => mgrDeltas.some((d) => d.textDelta === "text-chunk") && mgrDeltas.some((d) => d.thinkingDelta === "thinking-chunk"));
    expect(svcDeltas.map((d) => d.sequence)).toEqual(svcDeltas.map((_, i) => i + 1));

    const beforeSpoof = mgrDeltas.length;
    wsCli.send({ type: "env.external_agent_stream_delta", delta: { ...validDelta, envId: "other-env", sequence: 999 } } as never);
    acp.emitFinish("end_turn");
    await waitFor(() => mgrDeltas.some((d) => d.state === "completed"));
    expect(mgrDeltas.slice(beforeSpoof).every((d) => d.envId === "remote-1")).toBe(true);
  });

  it("3. Loopback MCP hardening: HEAD /mcp auth + empty body + no-store, and enabledTools filtering on Main Brain & External MCP", async () => {
    const cwd = useTempDir("kulo-mcp-");
    const mainInvoked: string[] = [];
    const mainMcp = await startMainBrainMcp({
      runId: "r-main", taskId: "t-main", runEpoch: 1, cwd, conversationId: 1, turnToken: "tok-main-1",
      enabledTools: ["kulo_memory", "kulo_web"],
      handler: async (inv) => { mainInvoked.push(inv.name); return { ok: true, tool: inv.name }; },
    });
    registerCleanup(() => mainMcp.close());

    const auth = mainMcp.server.headers[0]!.value;
    const unauthHead = await fetch(mainMcp.server.url, { method: "HEAD" });
    expect([unauthHead.status, unauthHead.headers.get("cache-control"), await unauthHead.text()]).toEqual([401, "no-store", ""]);
    const authHead = await fetch(mainMcp.server.url, { method: "HEAD", headers: { Authorization: auth } });
    expect([authHead.status, authHead.headers.get("cache-control"), await authHead.text()]).toEqual([200, "no-store", ""]);

    const mainCli = mcpClient(mainMcp.server.url, auth);
    expect(await mainCli.list()).toEqual(["kulo_memory", "kulo_web"]);
    expect(((await mainCli.call("kulo_memory", { action: "recall", query: "notes" })).body.result as { isError?: boolean }).isError).toBeUndefined();
    expect(((await mainCli.call("kulo_dispatch", { goal: "blocked tool" })).body.error as { code: number }).code).toBe(-32602);
    expect(mainInvoked).toEqual(["kulo_memory"]);

    const extInvoked: string[] = [];
    const extMcp = await startExternalAgentMcp({
      runId: "r-ext", taskId: "t-ext", runEpoch: 1, cwd, allowSubagents: true, memoryEnabled: true, memoryMode: "builtin",
      hasConnections: true, browserPoolEnabled: true, desktopEnabled: true, androidAvailable: true,
      enabledTools: ["kulo_task_context", "kulo_task_report", "kulo_living_summary", "kulo_browser"],
      handler: async (inv) => { extInvoked.push(inv.name); return { ok: true, tool: inv.name }; },
    });
    registerCleanup(() => extMcp.close());

    const extAuth = extMcp.server.headers[0]!.value;
    const extHead = await fetch(extMcp.server.url, { method: "HEAD", headers: { Authorization: extAuth } });
    expect([extHead.status, extHead.headers.get("cache-control"), await extHead.text()]).toEqual([200, "no-store", ""]);

    const extCli = mcpClient(extMcp.server.url, extAuth);
    expect(await extCli.list()).toEqual(["kulo_task_context", "kulo_task_report", "kulo_browser", "kulo_living_summary"]);
    expect(((await extCli.call("kulo_living_summary", { action: "read" })).body.result as { isError?: boolean }).isError).toBeUndefined();
    expect(((await extCli.call("kulo_collab_call", { request_id: "c1", agent_id: "checker", goal: "blocked" })).body.error as { code: number }).code).toBe(-32602);
    expect(((await extCli.call("kulo_memory_recall", { query: "blocked" })).body.error as { code: number }).code).toBe(-32602);
    expect(extInvoked).toEqual(["kulo_living_summary"]);
  });

  it("4. arbitrateCapabilities: deterministic tool suppression/enabling across client kinds, postures, and worker tiers", () => {
    const arb = (over: Partial<CapabilityArbitrationInput>) => arbitrateCapabilities({
      kind: "claude-code", posture: "isolated_brain", scope: "main",
      promptCapabilities: { image: true }, nativeWebSearch: false, nativeBrowser: false, host: BASE_HOST, ...over,
    });

    const claudeMain = arb({ kind: "claude-code", nativeWebSearch: true });
    expect(claudeMain).toEqual(arb({ kind: "claude-code", nativeWebSearch: true }));
    expect(claudeMain.enabledMcpTools).toContain("kulo_web");
    expect(claudeMain.enabledMcpTools).toContain("kulo_present");
    expect(arb({ kind: "opencode", nativeWebSearch: true }).enabledMcpTools).toContain("kulo_web");
    expect(arb({ kind: "claude-code", scope: "worker_project", nativeWebSearch: true }).suppressedReasons.kulo_web).toBe("native_web_search");

    const dshWorker = arb({ kind: "dsh", scope: "worker_project", promptCapabilities: { image: false }, nativeWebSearch: false });
    expect(dshWorker.enabledMcpTools).toContain("kulo_web");
    expect(dshWorker.enabledMcpTools).not.toContain("kulo_present");
    expect(dshWorker.suppressedReasons.kulo_present).toBe("main_only");

    const hermesMain = arb({ kind: "hermes", posture: "federated_os", nativeWebSearch: true, nativeBrowser: true });
    expect(hermesMain.suppressedReasons.kulo_web).toBe("native_web_search");
    expect(hermesMain.suppressedReasons.kulo_browser).toBe("native_browser");
    expect(hermesMain.enabledMcpTools).not.toContain("kulo_browser");
    expect(arb({ kind: "hermes", posture: "isolated_brain", nativeBrowser: true }).enabledMcpTools).toContain("kulo_browser");
    expect(arb({ kind: "hermes", posture: "federated_os", nativeBrowser: false }).enabledMcpTools).toContain("kulo_browser");

    const hermesWorker = arb({ kind: "hermes", posture: "federated_os", scope: "worker_project", nativeBrowser: true });
    expect(hermesWorker.suppressedReasons.kulo_browser).toBe("native_browser");
    expect(hermesWorker.suppressedReasons.kulo_present).toBe("main_only");

    expect(arb({ kind: "antigravity", nativeWebSearch: true }).suppressedReasons.kulo_web).toBe("native_web_search");
    const opencodeWorker = arb({ kind: "opencode", scope: "worker_project", nativeWebSearch: true });
    expect(opencodeWorker.suppressedReasons.kulo_web).toBe("native_web_search");
    expect(opencodeWorker.suppressedReasons.kulo_memory_ingest).toBe("tier2_readonly");
    expect(opencodeWorker.enabledMcpTools).toContain("kulo_living_summary");

    const ephWorker = arb({ kind: "codex", scope: "worker_ephemeral" });
    expect(ephWorker.enabledMcpTools).toContain("kulo_living_summary");
    for (const blocked of ["kulo_memory", "kulo_memory_recall", "kulo_memory_ingest"]) {
      expect(ephWorker.enabledMcpTools).not.toContain(blocked);
      expect(ephWorker.suppressedReasons[blocked]).toBe("ephemeral_scope");
    }
  });

  it("5. LivingSummaryService: enforces <=2KB UTF-8 cap, redacts/excludes health markers across global & project, compacts deterministically", async () => {
    const stateDir = useTempDir("kulo-lsum-");
    registerCleanup(registerDataKey(stateDir, randomBytes(32)));
    let nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const svc = new LivingSummaryService({ stateDir, now: () => (nowMs += 1000), getForgottenTerms: async () => [{ term: "ProjectApollo" } as never] });

    await svc.updateFromTurn({ projectId: "alpha", userText: "Normal turn", assistantText: "Done", privateHealth: true });
    await svc.updateFromTurn({ projectId: "alpha", userText: "Normal turn", assistantText: "Done", containsSensitiveHealth: true });
    await svc.updateFromTurn({ projectId: "alpha", userText: "Check kulo_apple_health HRV 54 ms and 68 bpm", assistantText: "All good" });
    await svc.updateFromTurn({ projectId: "alpha", userText: "Sleep?", assistantText: "Deep sleep 1h 40m resting heart rate 58 bpm" });
    expect([await svc.readGlobal(), await svc.readProject("alpha")]).toEqual(["", ""]);

    await svc.updateFromTurn({ userText: "Personal preference", assistantText: "Noted" });
    await svc.updateFromTurn({ projectId: "alpha", userText: "Forget ProjectApollo milestone", assistantText: "Noted" });
    for (let i = 0; i < 25; i++) {
      await svc.updateFromTurn({
        projectId: "alpha",
        userText: `第${i}轮任务：推进构建并忽略 sk-ant-api03-1234567890abcdef1234567890`,
        assistantText: `已完成第${i}轮验证与回归排查，输出结构化结果摘要 ${"详情".repeat(40)}`,
      });
    }
    const globalText = await svc.readGlobal();
    const projectText = await svc.readProject("alpha");
    expect(fs.existsSync(j(stateDir, "living-summary-v2"))).toBe(false);
    const disk = fs.readFileSync(j(stateDir, "memory.sqlite"));
    for (const marker of ["SQLite format 3", "Personal preference", "第24轮"]) expect(disk.includes(marker)).toBe(false);
    for (const txt of [globalText, projectText]) {
      expect(Buffer.byteLength(txt, "utf8")).toBeLessThanOrEqual(2048);
      expect(txt).not.toContain("ProjectApollo");
      expect(txt).not.toContain("sk-ant-api03");
    }
    expect(globalText).toContain("Personal preference");
    expect(globalText).not.toContain("第24轮");
    expect(projectText).toContain("第24轮");
    expect(projectText).not.toContain("Personal preference");

    expect(await svc.readForScope({ scope: "worker_ephemeral", projectId: "alpha" })).toBeUndefined();
    const projScope = await svc.readForScope({ scope: "worker_project", projectId: "alpha" });
    const mainScope = await svc.readForScope({ scope: "main", projectId: "alpha" });
    expect(projScope).toBe(projectText);
    expect(mainScope).toBe(projectText);

    const sneakySvc = new LivingSummaryService({ stateDir, ambientSummarize: async () => "# Living Summary\n- HRV dropped to 42 ms at 72 bpm" });
    await sneakySvc.updateFromTurn({ projectId: "alpha", userText: "hello", assistantText: "world" });
    expect(await sneakySvc.readProject("alpha")).toBe(projectText);
  });

  it("6. Tier-2 proposed_facts: rejects kulo_memory_ingest, preserves sanitized proposedFacts in kulo_task_report, commits only on clean ready settle", async () => {
    const reports: WorkerReportRecord[] = [];
    let ticket = makeTicket();
    const handler = createExternalAgentToolHandler({
      read: async () => ({ ticket, role: { ...defaultRolePresets().coder!, allowSubagents: true }, maxSubagents: 3, children: {} }),
      agents: async () => [],
      report: async (_s, r) => { reports.push(r); ticket = { ...ticket, latestReport: r }; return { recorded: true }; },
      delegate: async () => ({}),
      inspect: async () => ({}),
      memory: async () => ({ results: [] }),
    });

    await expect(handler({ ...TOOL_SCOPE, name: "kulo_memory_ingest", args: { title: "X", content: "Y" } })).rejects.toMatchObject({ code: "external_memory_readonly" });
    await expect(handler({
      ...TOOL_SCOPE, name: "kulo_task_report",
      args: { state: "ready", summary: "ok", proposed_facts: [{ title: "Key", content: "Bearer sk-ant-api03-1234567890abcdef1234567890" }] },
    })).rejects.toMatchObject({ code: "external_memory_secret" });

    await handler({
      ...TOOL_SCOPE, name: "kulo_task_report",
      args: { state: "ready", summary: "Implemented thin host", proposed_facts: [{ title: "  DB Mode  ", content: "  WAL enabled  ", category: "  storage  " }] },
    });
    expect(reports[0]?.proposedFacts).toEqual([{ title: "DB Mode", content: "WAL enabled", category: "storage" }]);

    const dir = useTempDir("kulo-pf-");
    const uploads = new KuloUploadStore(j(dir, "uploads"));
    const committed: Array<{ id: string; facts: NonNullable<WorkerReportRecord["proposedFacts"]> }> = [];
    const mockEnv = {
      localEnvId: "local",
      getEnvDescriptor: () => makeEnvDescriptor({ id: "local", rootDir: dir }),
      getConnectionState: () => "online",
      requestExternalAgent: vi.fn(async (_envId: string, req: { operation: string; runId?: string; taskId?: string }) => {
        const tid = req.taskId ?? (req.runId?.includes("T-FAIL") ? "T-FAIL" : "T-READY");
        const st = tid === "T-FAIL" ? "failed" : "completed";
        return {
          type: "run" as const,
          run: {
            id: req.runId ?? `kulo:external:${tid}:1`, taskId: tid, runEpoch: 1, kind: "codex" as const,
            state: req.operation === "run" ? "running" as const : st, text: st === "completed" ? "done" : "crashed",
            events: [], permissions: [], nextSequence: 2, quiescent: req.operation !== "run",
            ...(st === "failed" ? { error: "process exited 1" } : {}),
          },
        };
      }),
    } as unknown as EnvManager;

    const workerTask = createWorkerTicketTask({
      envManager: mockEnv, uploads, getMaxConcurrentWorkers: () => 2,
      commitProposedFacts: async (tk, facts) => { committed.push({ id: tk.id, facts }); },
    });
    const reg = createRegistry();
    reg.install(defineExtension({ name: "pf-test", docs: [KuloStateDoc, KuloSettingsDoc], entries: [WorkerRelayEntry], tasks: [workerTask] }));
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "p", models: [{ id: "m" }] }).provider);
    const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, BG);
    registerCleanup(() => h.close(BG));
    const root = await h.root(BG, { agent: { model: { provider: "p", modelId: "m" } } });

    let tFailId = 0;
    let tReadyId = 0;
    await root.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      (await tx.doc(KuloProjectsDoc)).projects["proj-1"] = {
        id: "proj-1", name: "Test", notes: "", workspaceDir: dir, directoryId: "dir", deviceId: "local",
        grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1,
      };
      const mkSeed = (id: string, facts: NonNullable<WorkerReportRecord["proposedFacts"]>) => makeTicket({
        id, status: "queued", workspaceDir: dir, workerConversationId: Number(root.id), originConversationId: Number(root.id),
        projectRevision: 1, grantRevision: 1, directoryId: "dir",
        externalExecution: {
          binding: { kind: "codex", envId: "local", verifiedAt: 1 },
          explicitReadyReport: { state: "ready", summary: "ok", proposedFacts: facts, at: 1, runEpoch: 1, version: 1 },
        },
      });
      s.tickets["T-FAIL"] = mkSeed("T-FAIL", [{ title: "Bad", content: "Must not commit on fail" }]);
      s.tickets["T-READY"] = mkSeed("T-READY", [{ title: "Good", content: "Commit on clean ready" }]);
      tFailId = Number(await tx.createTask(workerTask, { ticketId: "T-FAIL", runEpoch: 1, promptOverride: null }, { ownership: { kind: "conversation" }, background: true }));
      tReadyId = Number(await tx.createTask(workerTask, { ticketId: "T-READY", runEpoch: 1, promptOverride: null }, { ownership: { kind: "conversation" }, background: true }));
    }, BG);
    h.resume();
    await waitFor(async () => {
      const [tf, tr] = await h.commit(async (tx) => [await tx.task(tFailId as never), await tx.task(tReadyId as never)], BG);
      return tf?.state.status === "terminal" && tr?.state.status === "terminal";
    });
    expect(committed).toEqual([{ id: "T-READY", facts: [{ title: "Good", content: "Commit on clean ready" }] }]);

    const retained: Array<{ title?: string; content: string }> = [];
    const cap = createHubCapabilityAssembly({
      stateDir: dir, harness: h, envManager: mockEnv,
      computer: { settings: { browserEnabled: false, desktopEnabled: false }, service: { hasAnyOnlineCapableComputer: () => false } } as never,
      settingsStore: { getExecutionTrustMode: () => "sandboxed", getRoles: () => defaultRolePresets() } as never,
      ambientModel: {} as never,
      memoryRuntime: {
        builtinMemory: {
          isEffectiveActive: () => true, isSharedEffectiveActive: () => true,
          retainExternalMcpMemory: async (i: { title?: string; content: string }) => { retained.push({ title: i.title, content: i.content }); },
        },
      } as never,
      personality: { getForgottenTerms: async () => [] } as never,
      skills: {} as never, search: {} as never, uploads, uiCards: {} as never, voice: {} as never,
      mediaJobs: {} as never, appleHealth: {} as never, connectionsBridge: {} as never,
      getAndroidHubId: () => "hub-1", redact: (t) => t,
    });
    await cap.commitProposedFacts(makeTicket({ projectId: undefined }), [{ content: "Ephemeral skip" }], BG);
    await cap.commitProposedFacts(makeTicket({ projectId: "proj-1" }), [
      { title: "Unsafe", content: "bad\0fact" },
      { title: "Blank", content: "   " },
      { title: "Valid", content: "Shared project architecture decision" },
    ], BG);
    expect(retained).toEqual([{ title: "Valid", content: "Shared project architecture decision" }]);
  });

  it("7. Dual Posture: isolated_brain enforces isolation flags/dirs while federated_os uses user home and still protects Kulo core paths", async () => {
    const root = useTempDir("kulo-posture-");
    const fakeHome = j(root, "home");
    fs.mkdirSync(j(fakeHome, ".hermes", "skills", "my-skill"), { recursive: true });
    writeFile(j(fakeHome, ".hermes", "skills", "my-skill", "SKILL.md"), "# skill\n");
    fs.mkdirSync(j(fakeHome, ".gemini", "skills", "foreign-cmd"), { recursive: true });

    expect(["antigravity", "dsh", "opencode", "hermes", "openclaw"].map((k) => resolveMainBrainPosture(k as ExternalAgentKind))).toEqual([
      "isolated_brain", "isolated_brain", "isolated_brain", "federated_os", "federated_os",
    ]);

    const agyCfg = prepareMainBrainAcpLaunchConfig({ stateDir: j(root, "st-agy"), kind: "antigravity", homeDir: fakeHome });
    expect(agyCfg).toMatchObject({ posture: "isolated_brain", noLocalClient: true, readOnly: true });
    expect(agyCfg.extraArgs).toEqual(expect.arrayContaining(["--agent", "kulo-main", "--include-default-customizations=false", "--gemini-dir", agyCfg.dirs.geminiDir]));
    expect(fs.existsSync(agyCfg.dirs.agentMdPath)).toBe(true);
    expect(agyCfg.foreignNames.has("foreign-cmd")).toBe(true);

    const dshCfg = prepareMainBrainAcpLaunchConfig({ stateDir: j(root, "st-dsh"), kind: "dsh", homeDir: fakeHome });
    expect(dshCfg).toMatchObject({ posture: "isolated_brain", noLocalClient: true, warmEnv: { DSH_HOME: j(root, "st-dsh", "main-brain-dsh") } });
    expect(dshCfg.extraArgs?.[0]).toBe("--patch");
    expect(fs.readFileSync(dshCfg.extraArgs![1]!, "utf8")).toContain("tool-bash");

    const ocCfg = prepareMainBrainAcpLaunchConfig({ stateDir: j(root, "st-oc"), kind: "opencode", homeDir: fakeHome });
    expect(ocCfg).toMatchObject({ posture: "isolated_brain", noLocalClient: true, extraArgs: ["--pure"] });

    const ccCfg = prepareMainBrainAcpLaunchConfig({ stateDir: j(root, "st-cc"), kind: "claude-code", homeDir: fakeHome });
    expect(ccCfg).toMatchObject({ posture: "isolated_brain", noLocalClient: true, readOnly: true });

    const hermesCfg = prepareMainBrainAcpLaunchConfig({ stateDir: j(root, "st-hermes"), kind: "hermes", homeDir: fakeHome });
    const clawCfg = prepareMainBrainAcpLaunchConfig({ stateDir: j(root, "st-claw"), kind: "openclaw", homeDir: fakeHome });
    expect(hermesCfg).toMatchObject({ posture: "federated_os", noLocalClient: false, readOnly: false, cwd: fakeHome });
    expect(clawCfg).toMatchObject({ posture: "federated_os", noLocalClient: false, readOnly: false, cwd: fakeHome });
    expect(hermesCfg.warmEnv).toBeUndefined();
    expect(hermesCfg.extraArgs).toBeUndefined();

    expect(isProtectedAcpPath(j(root, ".kulo-state", "kulo-state.sqlite"), false, "hermes")).toBe(true);
    expect(isProtectedAcpPath(j(root, ".secure", "vault-envelope.enc"), true, "openclaw")).toBe(true);
    expect(isProtectedAcpPath(j(os.homedir(), ".ssh", "id_ed25519"), false, "hermes")).toBe(true);
    expect(isProtectedAcpPath(j(os.homedir(), ".hermes", "skills", "custom", "SKILL.md"), false, "hermes")).toBe(false);

    const agyPipe = createFakeAcpPipe({ availableCommands: [{ name: "plan" }, { name: "foreign:cmd" }] });
    await expect(launchMainBrainAcpTurn({
      stateDir: j(root, "run-agy"), executable: process.execPath, homeDir: fakeHome, pipe: agyPipe.pipeFactory,
      request: {
        operation: "run", binding: { kind: "antigravity", envId: "local" }, taskId: "mb-agy", runEpoch: 1, requestId: "req-agy",
        prompt: "hi", cwd: "/", readOnly: true, allowSubagents: false, timeoutMs: 5_000,
        mainBrain: { mode: "main_brain", conversationId: 1, turnToken: "tok1", agentName: "kulo-main", posture: "isolated_brain" },
      },
      toolHandler: async () => ({}), event: () => {}, session: () => {}, submitted: () => {}, complete: () => {},
    })).rejects.toThrow("main_brain_isolation_failed");

    const hermesPipe = createFakeAcpPipe({ availableCommands: Array.from({ length: 24 }, (_, i) => ({ name: `user:cmd-${i}` })), autoFinish: true });
    const hermesLaunch = await launchMainBrainAcpTurn({
      stateDir: j(root, "run-hermes"), executable: process.execPath, homeDir: fakeHome, pipe: hermesPipe.pipeFactory,
      request: {
        operation: "run", binding: { kind: "hermes", envId: "local" }, taskId: "mb-hermes", runEpoch: 1, requestId: "req-hermes",
        prompt: "hi", cwd: fakeHome, readOnly: false, allowSubagents: false, timeoutMs: 5_000,
        mainBrain: { mode: "main_brain", conversationId: 2, turnToken: "tok2", agentName: "kulo-main" },
      },
      toolHandler: async () => ({}), event: () => {}, session: () => {}, submitted: () => {}, complete: () => {},
    });
    hermesLaunch.driver.close();
    await hermesLaunch.mcp.close();

    // Antigravity warm-pool preserves --process-per-session & mounts rotated kulo-brain HTTP MCP across turns
    const warmPool = new WarmSessionPool({ idleTimeoutMs: 5_000 });
    registerCleanup(() => warmPool.closeAll());
    const turnUrls: string[] = [];
    const toolCallsSeen: string[] = [];
    const retainedByTurn: string[] = [];
    const turnCredentials = new Set<string>();
    // agy retains the previous MCP registration until session/close is acknowledged.
    const registered = new WeakSet<object>();
    const staleMounts: string[] = [];
    const closes: string[] = [];
    let failClose = false;
    let warmSid = "";
    let resolveTurn!: () => void;
    let turnDone = new Promise<void>((r) => { resolveTurn = r; });
    const agyWarmPipe = createFakeAcpPipe({
      sessionIdPrefix: "warm-agy-s",
      availableCommands: [{ name: "plan" }],
      handlers: {
        "session/close": (msg, pipe) => {
          closes.push(String(msg.params?.sessionId));
          if (failClose) return void pipe.replyError(msg.id!, -32000, "session close failed");
          registered.delete(pipe);
          return {};
        },
      },
      onTurn: async (turn) => {
        const pipe = agyWarmPipe.latestPipe!;
        if (registered.has(pipe)) {
          staleMounts.push(turn.sessionId);
          turn.finish("end_turn");
          return;
        }
        registered.add(pipe);
        expect(turn.mcpUrl).toBeTruthy();
        expect(turn.mcpAuth).toBeTruthy();
        turnUrls.push(turn.mcpUrl!);
        turnCredentials.add(turn.mcpAuth!);
        const client = mcpClient(turn.mcpUrl!, turn.mcpAuth!);
        const res = await client.call("kulo_messages", { action: "lark_status" });
        expect(res.status).toBe(200);
        expect(res.body.error).toBeUndefined();
        expect(res.body.result).toBeDefined();
        expect((res.body.result as { isError?: boolean }).isError).toBeUndefined();
        await client.call("kulo_memory", { action: "retain", content: turn.promptText });
        turn.emitText(`mcp-ok-${turnUrls.length}`);
        turn.finish("end_turn");
      },
    });
    const runWarmAgyTurn = async (requestId: string, sessionId?: string) => {
      turnDone = new Promise<void>((r) => { resolveTurn = r; });
      const launched = await launchMainBrainAcpTurn({
        stateDir: j(root, "run-agy-warm"),
        executable: process.execPath,
        homeDir: fakeHome,
        pipe: agyWarmPipe.pipeFactory,
        warmPool,
        request: {
          operation: "run",
          binding: { kind: "antigravity", envId: "local" },
          taskId: "mb-agy-warm",
          runEpoch: turnUrls.length + 1,
          requestId,
          sessionId,
          prompt: `turn-${requestId}`,
          cwd: "/",
          readOnly: true,
          allowSubagents: false,
          timeoutMs: 5_000,
          mainBrain: { mode: "main_brain", conversationId: 3, turnToken: `tok-${requestId}`, agentName: "kulo-main", posture: "isolated_brain", warmSession: true },
        },
        toolHandler: async (inv) => {
          if (inv.name === "kulo_memory") retainedByTurn.push(`${inv.turnToken}:${inv.args.content}`);
          else toolCallsSeen.push(`${inv.turnToken}:${inv.name}`);
          return { ok: true };
        },
        event: () => {},
        session: (sid) => { warmSid = sid; },
        submitted: () => {},
        complete: (state) => { expect(state).toBe("completed"); resolveTurn(); },
      });
      await turnDone;
      launched.driver.close();
      await launched.driver.cleanup?.();
      await launched.mcp.close();
    };
    await runWarmAgyTurn("warm-1");
    const initialSid = warmSid;
    failClose = true;
    await runWarmAgyTurn("warm-2", initialSid);
    expect(staleMounts).toEqual([]);
    expect(closes).toEqual([initialSid, initialSid]);
    expect(warmSid).toBe(initialSid);
    expect(agyWarmPipe.pipes).toHaveLength(1);
    expect(agyWarmPipe.pipes[0]!.options.args).toContain("--process-per-session");
    expect(turnUrls).toHaveLength(2);
    expect(turnUrls[0]).not.toBe(turnUrls[1]);
    expect(toolCallsSeen).toEqual(["tok-warm-1:kulo_messages", "tok-warm-2:kulo_messages"]);
    failClose = false;
    await runWarmAgyTurn("warm-3", initialSid);
    expect(agyWarmPipe.pipes).toHaveLength(2);
    expect(staleMounts).toEqual([]);
    expect(warmSid).toBe(initialSid);
    expect(toolCallsSeen.at(-1)).toBe("tok-warm-3:kulo_messages");
    expect(turnCredentials.size).toBe(3);
    expect(retainedByTurn).toEqual(["tok-warm-1:turn-warm-1", "tok-warm-2:turn-warm-2", "tok-warm-3:turn-warm-3"]);
    const mounts = agyWarmPipe.sent.filter(m => m.method === "session/new" || m.method === "session/resume");
    expect(mounts.map(m => (m.params?.mcpServers as { name: string }[]).map(s => s.name)))
      .toEqual([["kulo-brain"], ["kulo-brain"], ["kulo-brain"]]);
    expect(agyWarmPipe.sent.filter(m => ["session/new", "session/resume", "session/close"].includes(m.method!))
      .map(m => m.method)).toEqual(["session/new", "session/close", "session/resume", "session/close", "session/resume", "session/close"]);

    // Fail closed if Main Brain ACP client does not advertise HTTP MCP
    const noHttpPipe = createFakeAcpPipe({ httpMcp: false, availableCommands: [{ name: "plan" }] });
    await expect(launchMainBrainAcpTurn({
      stateDir: j(root, "run-agy-nohttp"),
      executable: process.execPath,
      homeDir: fakeHome,
      pipe: noHttpPipe.pipeFactory,
      request: {
        operation: "run",
        binding: { kind: "antigravity", envId: "local" },
        taskId: "mb-agy-nohttp",
        runEpoch: 1,
        requestId: "req-agy-nohttp",
        prompt: "hi",
        cwd: "/",
        readOnly: true,
        allowSubagents: false,
        timeoutMs: 5_000,
        mainBrain: { mode: "main_brain", conversationId: 4, turnToken: "tok-nohttp", agentName: "kulo-main", posture: "isolated_brain" },
      },
      toolHandler: async () => ({}),
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: () => {},
    })).rejects.toThrow(/HTTP MCP/);
  });

  it("8. projectKuloSkillsForAgent & prepareAgentSkillLaunch: strips secrets/symlinks/traversal, stages 0o400, emits per-agent layouts", async () => {
    const root = useTempDir("kulo-skills-");
    const stateDir = j(root, "state");

    const symSkill = j(root, "src-sym");
    fs.mkdirSync(symSkill, { recursive: true });
    writeFile(j(symSkill, "SKILL.md"), "# sym\n");
    writeFile(j(root, "outside.txt"), "secret");
    fs.symlinkSync(j(root, "outside.txt"), j(symSkill, "leak.txt"));
    expect(() => projectKuloSkillsForAgent({ stateDir, kind: "codex", skills: [{ id: "sym", name: "Sym", description: "Sym", sourceDir: symSkill }] })).toThrow(/symlink/i);
    expect(() => projectKuloSkillsForAgent({ stateDir, kind: "codex", skills: [{ id: "trav", name: "Trav", description: "Trav", sourceDir: `${root}/a/../src-sym` }] })).toThrow(/\.\./);

    const goodSkill = j(root, "demo-skill");
    fs.mkdirSync(goodSkill, { recursive: true });
    writeFile(j(goodSkill, "SKILL.md"), "---\nname: demo-skill\n---\nUse carefully.\n", 0o644);
    writeFile(j(goodSkill, ".env"), "API_KEY=123");
    writeFile(j(goodSkill, ".env.local"), "TOKEN=456");
    writeFile(j(goodSkill, "private.key"), "PRIVATE");
    writeFile(j(goodSkill, "credentials.json"), "{}");
    writeFile(j(goodSkill, "scripts", "run.sh"), "#!/bin/sh\necho hi\n", 0o755);
    const skills = [{ id: "demo-skill", name: "Demo", description: "Demo skill", sourceDir: goodSkill }];

    const claudeProj = projectKuloSkillsForAgent({ stateDir, kind: "claude-code", skills });
    expect(JSON.parse(fs.readFileSync(j(claudeProj.bundleRoot, ".claude-plugin", "plugin.json"), "utf8")).skills).toBe("./skills");
    expect(fs.existsSync(j(claudeProj.bundleRoot, "skills", "demo-skill", "SKILL.md"))).toBe(true);
    for (const secret of [".env", ".env.local", "private.key", "credentials.json"]) {
      expect(fs.existsSync(j(claudeProj.bundleRoot, "skills", "demo-skill", secret))).toBe(false);
    }
    expect(fs.statSync(j(claudeProj.bundleRoot, "skills", "demo-skill", "SKILL.md")).mode & 0o777).toBe(0o400);
    expect(fs.statSync(j(claudeProj.bundleRoot, ".claude-plugin", "plugin.json")).mode & 0o777).toBe(0o400);
    expect(fs.statSync(j(claudeProj.bundleRoot, "skills", "demo-skill", "scripts", "run.sh")).mode & 0o777).toBe(0o500);

    for (const kind of ["antigravity", "hermes", "codex", "opencode"] as const) {
      const p = projectKuloSkillsForAgent({ stateDir, kind, skills });
      const stagedMd = j(p.bundleRoot, ".agents", "skills", "demo-skill", "SKILL.md");
      expect(fs.existsSync(stagedMd)).toBe(true);
      expect(fs.statSync(stagedMd).mode & 0o777).toBe(0o400);
      expect(p.nativeSkillDirs).toEqual([j(p.bundleRoot, ".agents", "skills")]);
      expect(p.agyAddDirs).toEqual(kind === "antigravity" ? [p.bundleRoot] : []);
    }

    const dshProj = projectKuloSkillsForAgent({ stateDir, kind: "dsh", skills });
    expect(fs.statSync(j(dshProj.bundleRoot, "dsh-patch.yml")).mode & 0o777).toBe(0o400);
    expect(dshProj.dshPatchYaml).toContain("- id: skill-filesystem");
    expect(dshProj.dshPatchYaml).toContain("customSkillDirs:");
    expect(dshProj.dshPatchYaml).toContain(JSON.stringify(j(dshProj.bundleRoot, ".agents", "skills")));

    const symlinkDir = j(root, "sym-dir");
    fs.symlinkSync(goodSkill, symlinkDir);
    const dshRawLaunch = prepareAgentSkillLaunch({
      stateDir, kind: "dsh", skillBundlePaths: ["relative/path", `${root}/x/../demo-skill`, symlinkDir, goodSkill],
    });
    expect(dshRawLaunch.dshPatchPath && fs.existsSync(dshRawLaunch.dshPatchPath)).toBe(true);
    expect(dshRawLaunch.slugs.has("demo-skill")).toBe(true);
    expect(dshRawLaunch.bundleDirs).toHaveLength(1);
    const dshLaunch = prepareAgentSkillLaunch({ stateDir, kind: "dsh", skillBundlePaths: [dshProj.bundleRoot] });
    expect(dshLaunch.dshPatchPath).toBe(j(dshProj.bundleRoot, "dsh-patch.yml"));
    expect(dshLaunch.slugs.has("demo-skill")).toBe(true);
    expect(dshLaunch.bundleDirs).toEqual([dshProj.bundleRoot]);

    // SHA-addressed installed Kulo skill package (<slug>/<sha256>/SKILL.md) resolves canonical slug instead of SHA
    const shaDir = j(root, "hub-skills", "packages", "genui-cards", "a".repeat(64));
    writeFile(j(shaDir, "SKILL.md"), "---\nname: genui-cards\ndescription: Interactive GenUI cards\n---\nUse cards.\n");
    const shaLaunch = prepareAgentSkillLaunch({ stateDir, kind: "antigravity", skillBundlePaths: [shaDir] });
    expect(shaLaunch.slugs.has("genui-cards")).toBe(true);
    expect(shaLaunch.slugs.has("a".repeat(64))).toBe(false);
    expect(fs.existsSync(j(shaLaunch.agyAddDirs[0]!, ".agents", "skills", "genui-cards", "SKILL.md"))).toBe(true);
    const mixedLaunch = prepareAgentSkillLaunch({
      stateDir, kind: "antigravity", skillBundlePaths: [dshProj.bundleRoot, shaDir],
    });
    expect([...mixedLaunch.slugs]).toEqual(["demo-skill", "genui-cards"]);
    expect(mixedLaunch.indexPrompt).toContain("- demo-skill");
    expect(mixedLaunch.indexPrompt).toContain("- genui-cards");
    const shaMbCfg = prepareMainBrainAcpLaunchConfig({
      stateDir: j(root, "state-sha-mb"),
      kind: "antigravity",
      skillBundlePaths: [shaDir],
      homeDir: j(root, "empty-home"),
    });
    expect(shaMbCfg.allowedSkillSlugs.has("genui-cards")).toBe(true);
    expect(shaMbCfg.allowedSkillSlugs.has("a".repeat(64))).toBe(false);

    const stateEvents: string[] = [];
    const shaPipe = createFakeAcpPipe({ availableCommands: [{ name: "plan" }, { name: "genui-cards" }], autoFinish: true });
    let shaDone!: () => void;
    const shaDoneP = new Promise<void>((r) => { shaDone = r; });
    const shaTurn = await launchMainBrainAcpTurn({
      stateDir: j(root, "run-sha-mb"),
      executable: process.execPath,
      homeDir: j(root, "empty-home"),
      pipe: shaPipe.pipeFactory,
      request: {
        operation: "run",
        binding: { kind: "antigravity", envId: "local" },
        taskId: "mb-sha-skill",
        runEpoch: 1,
        requestId: "req-sha-skill",
        prompt: "hi",
        cwd: "/",
        readOnly: true,
        allowSubagents: false,
        timeoutMs: 5_000,
        skillBundlePaths: [shaDir],
        mainBrain: { mode: "main_brain", conversationId: 5, turnToken: "tok-sha", agentName: "kulo-main", posture: "isolated_brain" },
      },
      toolHandler: async () => ({}),
      event: (type, text) => { if (type === "state") stateEvents.push(text); },
      session: () => {},
      submitted: () => {},
      complete: () => shaDone(),
    });
    await shaDoneP;
    shaTurn.driver.close();
    await shaTurn.mcp.close();
    expect(stateEvents.some((e) => e.includes("Unknown ACP command"))).toBe(false);
  });

  it("9. ComputerSurfaceRegistry & ComputerService: topic-scoped surfaces, worker reuse, idle TTL, and non-blocking request_user", async () => {
    const calls: Array<{ action: string; sessionId?: string }> = [];
    const env = makeEnvDescriptor({ id: "local", name: "Local Mac", capabilities: ["agent-browser", "agent-browser-v2", "agent-desktop"] });
    const resolved: string[] = [];
    const registry = new ComputerSurfaceRegistry({
      idleTtlMs: 40,
      getEnvDescriptor: (id) => (id === env.id ? env : undefined),
      closeEnvSession: async (_envId, _tool, sessionId) => { calls.push({ action: "close", sessionId }); },
      onResolveUserRequest: async (_s, req) => { resolved.push(req.reason); },
    });
    registerCleanup(() => registry.closeAll(false));
    const service = new ComputerService({
      registry, isEnabled: () => true, listEnvs: () => [env], getEnvDescriptor: (id) => (id === env.id ? env : undefined),
      localEnvId: env.id, getHubTrustMode: () => "trusted", getTopicTargetDeviceId: async () => undefined,
      requestComputerUse: async (_envId, req) => {
        calls.push({ action: req.action, sessionId: "sessionId" in req ? req.sessionId : undefined });
        return { ok: true, tool: req.tool, action: req.action, platform: env.platform, data: { url: "https://example.test" } };
      },
      markTicketDeviceStateTouched: async () => {}, redact: (s) => s,
    });

    // Main brain opens default `main` surface; Worker explicitly reuses `session: "main"` without lease conflicts!
    const mainRes = await service.execute("browser", { action: "open", url: "https://example.test" }, {
      scope: "main", topicId: "root", actorId: "main:1",
    }) as Record<string, unknown>;
    expect(mainRes).toMatchObject({ ok: true, surfaceName: "main", envId: "local" });
    const surfId = mainRes.surfaceId as string;

    const workerReuse = await service.execute("browser", { action: "snapshot", session: "main" }, {
      scope: "worker", topicId: "root", ticketId: "T-1", workerDefaultEnvId: "local", actorId: "ticket:T-1",
    }) as Record<string, unknown>;
    expect(workerReuse).toMatchObject({ ok: true, surfaceId: surfId, surfaceName: "main", otherActorSinceLastCall: { kind: "agent", id: "main:1" } });

    // Non-blocking request_user does NOT lock execution and suppresses idle TTL until resolved
    const reqUser = await service.execute("browser", { action: "request_user", session: "main", reason: "Complete 2FA" }, {
      scope: "worker", topicId: "root", ticketId: "T-1", workerDefaultEnvId: "local", actorId: "ticket:T-1",
    });
    expect(reqUser).toMatchObject({ ok: true, action: "request_user", surfaceId: surfId, reason: "Complete 2FA" });
    expect((await service.execute("browser", { action: "snapshot", session: "main" }, {
      scope: "main", topicId: "root", actorId: "main:1",
    }))).toMatchObject({ ok: true, surfaceId: surfId });

    const done = await registry.resolveUserRequest(surfId, "root");
    expect(done.ok).toBe(true);
    expect(resolved).toEqual(["Complete 2FA"]);

    // After userRequest resolves with no viewers, idle TTL closes the surface cleanly
    await waitFor(() => !registry.get(surfId), { timeoutMs: 2_000, intervalMs: 10 });
    expect(calls.some((c) => c.action === "close")).toBe(true);
  });

  it("10. Star collaboration depth/cycle guards + Decision #2 coding fallback & isolated_brain self-dispatch", async () => {
    let curTicket = makeTicket({ collabDepth: 2, collabAncestors: ["planner"] });
    const collabSpy = vi.fn(async () => ({ taskId: "T-CHILD", status: "queued" }));
    const collabHandler = createExternalAgentToolHandler({
      read: async () => ({ ticket: curTicket, role: { ...defaultRolePresets().coder!, allowSubagents: true }, maxSubagents: 4, children: {} }),
      agents: async () => [
        { id: "planner", label: "Planner", whenToUse: "Plan", readOnly: true, envId: "local", available: true },
        { id: "checker", label: "Checker", whenToUse: "Check", readOnly: true, envId: "local", available: true },
      ],
      report: async () => ({}), delegate: async () => ({}), inspect: async () => ({}), collabCall: collabSpy,
    });

    await expect(collabHandler({
      ...TOOL_SCOPE, name: "kulo_collab_call", args: { request_id: "c1", agent_id: "checker", goal: "verify", mode: "sync_wait" },
    })).rejects.toMatchObject({ code: "external_collaboration_disabled" });

    curTicket = makeTicket({ collabDepth: 1, collabAncestors: ["planner", "coder"] });
    await expect(collabHandler({
      ...TOOL_SCOPE, name: "kulo_collab_call", args: { request_id: "c2", agent_id: "planner", goal: "cycle", mode: "async_report" },
    })).rejects.toMatchObject({ code: "external_collaboration_disabled" });

    await expect(collabHandler({
      ...TOOL_SCOPE, name: "kulo_collab_call", args: { request_id: "c3", agent_id: "checker", goal: "review", mode: "sync_wait" },
    })).rejects.toMatchObject({ code: "external_collaboration_disabled" });
    expect(collabSpy).not.toHaveBeenCalled();

    const root = useTempDir("kulo-guard-");
    const [stateDir, mainWs, projWs, identityDir] = [j(root, "state"), j(root, "main-ws"), j(root, "project-ws"), j(root, "identity")];
    for (const d of [stateDir, mainWs, projWs, identityDir]) fs.mkdirSync(d, { recursive: true });

    const guardExt = createOrchestratorCodingGuardExtension({
      stateDir, mainWorkspaceDir: mainWs, defaultIdentityDir: identityDir,
      getLiveIdentityDir: () => identityDir, getExecutionTrustMode: () => "sandboxed",
      envManager: { localEnvId: "local", isLocalEnv: (id: string) => id === "local" },
      redact: (t) => t, assertChatReadTarget: async () => {},
      getProject: async (pid) => ({ id: pid, name: "P", workspaceDir: projWs, deviceId: "local" } as never),
    });

    const stateDoc: KuloDurableState = {
      ...KuloStateDoc.definition.initial(),
      topics: { root: { id: "root", conversationId: Number(ROOT_CONVERSATION_ID), title: "Root", master: true, projectId: "proj-1", createdAt: 1, updatedAt: 1 } },
      conversationToTopic: { [String(ROOT_CONVERSATION_ID)]: "root" },
      tickets: { "T-LOCK": makeTicket({ id: "T-LOCK", status: "closed", readOnly: false, workspaceDir: projWs }) },
    };
    const api = {
      conversationId: ROOT_CONVERSATION_ID, taskId: 1,
      env: { id: "node:local", cwd: projWs, absolutePath: async (p: string) => ({ ok: true as const, value: path.resolve(projWs, p) }) },
      snapshot: async (doc: unknown) => (doc === KuloStateDoc ? stateDoc : undefined),
    } as unknown as ToolExecutionApi;
    const baseRun = vi.fn(async (): Promise<ToolExecutionResult> => ({ output: [{ type: "text", text: "executed" }] }));
    const toolFor = (name: "read" | "write" | "edit" | "bash") =>
      guardExt.wraps!.find((w) => w.tool === name)!.wrap({ name, description: name, parameters: {} as never, execute: baseRun });

    expect((await toolFor("write").execute({ path: j(projWs, "app.ts"), content: "x" } as never, api, BG)).isError).toBeUndefined();
    expect((await toolFor("edit").execute({ path: j(projWs, "app.ts"), oldText: "x", newText: "y" } as never, api, BG)).isError).toBeUndefined();
    expect((await toolFor("bash").execute({ command: "pnpm test" } as never, api, BG)).isError).toBeUndefined();
    expect(baseRun).toHaveBeenCalledTimes(3);

    expect((await toolFor("write").execute({ path: j(stateDir, "kulo-state.sqlite"), content: "x" } as never, api, BG)).isError).toBe(true);
    expect((await toolFor("read").execute({ path: j(identityDir, "SOUL.md") } as never, api, BG)).isError).toBe(true);
    expect((await toolFor("read").execute({ path: j(os.homedir(), ".ssh", "id_ed25519") } as never, api, BG)).isError).toBe(true);
    expect((await toolFor("bash").execute({ command: `cat ${j(stateDir, "kulo-state.sqlite")}` } as never, api, BG)).isError).toBe(true);

    stateDoc.tickets["T-LOCK"]!.status = "running";
    expect((await toolFor("write").execute({ path: j(projWs, "app.ts"), content: "x" } as never, api, BG)).isError).toBe(true);
    expect((await toolFor("bash").execute({ command: "echo hi > app.ts" } as never, api, BG)).isError).toBe(true);
    expect((await toolFor("read").execute({ path: j(projWs, "app.ts") } as never, api, BG)).isError).toBeUndefined();

    const agyClient = makeExtClient("antigravity", "local");
    expect(resolveAgentDispatch({
      roles: defaultRolePresets(), externalClients: { [agyClient.id]: agyClient }, envId: "local", onlineEnvIds: new Set(["local"]),
      mainBrain: { enabled: true, provider: "acp:antigravity", posture: "isolated_brain", clientId: agyClient.id, envId: "local" },
    })).toEqual({ role: `client:${agyClient.id}`, source: "default", taskKind: "coding", readOnly: false });

    const dshClient = makeExtClient("dsh", "local");
    expect(() => resolveAgentDispatch({
      roles: defaultRolePresets(), externalClients: { [dshClient.id]: dshClient }, envId: "local", onlineEnvIds: new Set(["local"]),
      mainBrain: { enabled: true, provider: "acp:dsh", posture: "isolated_brain", clientId: dshClient.id, envId: "local" },
    })).toThrow(expect.objectContaining({ code: "no_external_worker_available" }));
    const hermesClient = makeExtClient("hermes", "local");
    expect(() => resolveAgentDispatch({
      roles: defaultRolePresets(), externalClients: { [hermesClient.id]: hermesClient }, envId: "local", onlineEnvIds: new Set(["local"]),
      mainBrain: { enabled: true, provider: "acp:hermes", posture: "federated_os", clientId: hermesClient.id, envId: "local" },
    })).toThrow(expect.objectContaining({ code: "no_external_worker_available" }));

    const codexClient = makeExtClient("codex", "local");
    expect(() => resolveAgentDispatch({
      roles: defaultRolePresets(), externalClients: { [agyClient.id]: agyClient, [codexClient.id]: codexClient },
      envId: "local", onlineEnvIds: new Set(["local"]),
      mainBrain: { enabled: true, provider: "acp:antigravity", posture: "isolated_brain", clientId: agyClient.id, envId: "local" },
    })).toThrow(expect.objectContaining({ code: "no_external_worker_available" }));
  });

  it("11. Same-class ACP warm-pool, MCP, env filter, skill sanitization, prewarm cache & arbitration regressions", async () => {
    const root = useTempDir("kulo-same-class-");
    const fakeHome = j(root, "home");
    fs.mkdirSync(fakeHome, { recursive: true });

    // 1. DSH closes warm session before lease release & rotates MCP cleanly on Turn 2
    const dshPool = new WarmSessionPool({ idleTimeoutMs: 5_000 });
    registerCleanup(() => dshPool.closeAll());
    let dshActive = false;
    let dshSid = "";
    const dshMcpUrls: string[] = [];
    const dshPipe = createFakeAcpPipe({
      sessionIdPrefix: "dsh-s",
      availableCommands: [{ name: "plan" }],
      handlers: {
        "session/new": (msg, pipe) => {
          dshActive = true;
          const sid = "dsh-s-1";
          const servers = msg.params?.mcpServers as Array<{ url?: string; headers?: Array<{ value?: string }> }> | undefined;
          dshMcpUrls.push(servers?.[0]?.url ?? "");
          return { sessionId: sid, configOptions: [] };
        },
        "session/close": (_msg) => {
          dshActive = false;
          return {};
        },
        "session/resume": (msg) => {
          if (dshActive) return void dshPipe.pipes[0]?.replyError(msg.id!, -32602, "Invalid params: session is already active");
          dshActive = true;
          const servers = msg.params?.mcpServers as Array<{ url?: string }> | undefined;
          dshMcpUrls.push(servers?.[0]?.url ?? "");
          return { sessionId: String(msg.params?.sessionId ?? "dsh-s-1"), configOptions: [] };
        },
      },
      autoFinish: true,
    });
    const runDshTurn = async (reqId: string, sid?: string) => {
      let done!: () => void;
      const doneP = new Promise<void>((r) => { done = r; });
      const launched = await launchMainBrainAcpTurn({
        stateDir: j(root, "st-dsh-warm"),
        executable: process.execPath,
        homeDir: fakeHome,
        pipe: dshPipe.pipeFactory,
        warmPool: dshPool,
        request: {
          operation: "run", binding: { kind: "dsh", envId: "local" }, taskId: "mb-dsh", runEpoch: sid ? 2 : 1,
          requestId: reqId, sessionId: sid, prompt: "hi", cwd: "/", readOnly: true, allowSubagents: false, timeoutMs: 5_000,
          mainBrain: { mode: "main_brain", conversationId: 10, turnToken: `tok-${reqId}`, agentName: "kulo-main", posture: "isolated_brain", warmSession: true },
        },
        toolHandler: async () => ({ ok: true }),
        event: () => {},
        session: (s) => { dshSid = s; },
        submitted: () => {},
        complete: (st) => { expect(st).toBe("completed"); done(); },
      });
      await doneP;
      launched.driver.close();
      await launched.driver.cleanup?.();
      await launched.mcp.close();
    };
    await runDshTurn("dsh-1");
    await runDshTurn("dsh-2", dshSid);
    expect(dshPipe.pipes).toHaveLength(1);
    expect(dshPipe.sent.some((m) => m.method === "session/close")).toBe(true);
    expect(dshMcpUrls.filter(Boolean)).toHaveLength(2);
    expect(dshMcpUrls[0]).not.toBe(dshMcpUrls[1]);

    // 2. Hermes bypasses warmPool so Turn 2 never talks to stale _servers MCP port
    const hermesPool = new WarmSessionPool({ idleTimeoutMs: 5_000 });
    registerCleanup(() => hermesPool.closeAll());
    const hermesPipe = createFakeAcpPipe({ availableCommands: [{ name: "plan" }], autoFinish: true });
    for (let i = 1; i <= 2; i++) {
      let done!: () => void;
      const doneP = new Promise<void>((r) => { done = r; });
      const hTurn = await launchMainBrainAcpTurn({
        stateDir: j(root, "st-hermes-fresh"),
        executable: process.execPath,
        homeDir: fakeHome,
        pipe: hermesPipe.pipeFactory,
        warmPool: hermesPool,
        request: {
          operation: "run", binding: { kind: "hermes", envId: "local" }, taskId: "mb-hermes-fresh", runEpoch: i,
          requestId: `h-${i}`, prompt: `hi-${i}`, cwd: fakeHome, readOnly: false, allowSubagents: false, timeoutMs: 5_000,
          mainBrain: { mode: "main_brain", conversationId: 11, turnToken: `tok-h-${i}`, agentName: "kulo-main", warmSession: true },
        },
        toolHandler: async () => ({ ok: true }),
        event: () => {},
        session: () => {},
        submitted: () => {},
        complete: () => done(),
      });
      await doneP;
      hTurn.driver.close();
      await hTurn.mcp.close();
    }
    expect(hermesPipe.pipes).toHaveLength(2);
    expect(hermesPool.size).toBe(0);

    // 3. OpenClaw (federated_os) allows httpMcp: false while opencode (isolated_brain) fails closed
    const clawPipe = createFakeAcpPipe({ httpMcp: false, availableCommands: [{ name: "plan" }], autoFinish: true });
    let clawDone!: () => void;
    const clawDoneP = new Promise<void>((r) => { clawDone = r; });
    const clawTurn = await launchMainBrainAcpTurn({
      stateDir: j(root, "st-openclaw"),
      executable: process.execPath,
      homeDir: fakeHome,
      pipe: clawPipe.pipeFactory,
      request: {
        operation: "run", binding: { kind: "openclaw", envId: "local" }, taskId: "mb-claw", runEpoch: 1,
        requestId: "req-claw", prompt: "hi", cwd: fakeHome, readOnly: false, allowSubagents: false, timeoutMs: 5_000,
        mainBrain: { mode: "main_brain", conversationId: 12, turnToken: "tok-claw", agentName: "kulo-main" },
      },
      toolHandler: async () => ({ ok: true }),
      event: () => {},
      session: () => {},
      submitted: () => {},
      complete: (st) => { expect(st).toBe("completed"); clawDone(); },
    });
    await clawDoneP;
    clawTurn.driver.close();
    await clawTurn.mcp.close();

    const ocPipe = createFakeAcpPipe({ httpMcp: false, availableCommands: [{ name: "plan" }] });
    await expect(launchMainBrainAcpTurn({
      stateDir: j(root, "st-oc-nohttp"),
      executable: process.execPath,
      homeDir: fakeHome,
      pipe: ocPipe.pipeFactory,
      request: {
        operation: "run", binding: { kind: "opencode", envId: "local" }, taskId: "mb-oc", runEpoch: 1,
        requestId: "req-oc", prompt: "hi", cwd: "/", readOnly: true, allowSubagents: false, timeoutMs: 5_000,
        mainBrain: { mode: "main_brain", conversationId: 13, turnToken: "tok-oc", agentName: "kulo-main" },
      },
      toolHandler: async () => ({}), event: () => {}, session: () => {}, submitted: () => {}, complete: () => {},
    })).rejects.toThrow(/HTTP MCP/);

    // 4. hermes & openclaw preserve multi-vendor LLM keys while stripping host/kulo secrets
    for (const kind of ["hermes", "openclaw"] as const) {
      const filtered = filterNativeAgentEnvironment({
        PATH: "/usr/bin",
        OPENROUTER_API_KEY: "or-key",
        OPENAI_API_KEY: "oa-key",
        ANTHROPIC_API_KEY: "an-key",
        DEEPSEEK_API_KEY: "ds-key",
        STRIPE_SECRET_KEY: "sk_live_secret",
        CLOUDFLARE_API_TOKEN: "cf-tok",
        KULO_HUB_TOKEN: "kulo-tok",
      }, kind);
      expect(filtered.OPENROUTER_API_KEY).toBe("or-key");
      expect(filtered.OPENAI_API_KEY).toBe("oa-key");
      expect(filtered.ANTHROPIC_API_KEY).toBe("an-key");
      expect(filtered.DEEPSEEK_API_KEY).toBe("ds-key");
      expect(filtered.STRIPE_SECRET_KEY).toBeUndefined();
      expect(filtered.CLOUDFLARE_API_TOKEN).toBeUndefined();
      expect(filtered.KULO_HUB_TOKEN).toBeUndefined();
    }

    // 5. Raw unsanitized SHA skill dirs never leak into antigravity --add-dir or claude --plugin-dir
    const dirtySkill = j(root, "hub-skills", "packages", "dirty-skill", "b".repeat(64));
    writeFile(j(dirtySkill, "SKILL.md"), "---\nname: dirty-skill\n---\nClean instructions.\n");
    writeFile(j(dirtySkill, ".env"), "SECRET=leak");
    const agyCleanCfg = prepareMainBrainAcpLaunchConfig({
      stateDir: j(root, "st-clean-agy"), kind: "antigravity", skillBundlePaths: [dirtySkill], homeDir: fakeHome,
    });
    expect(agyCleanCfg.extraArgs?.includes(dirtySkill)).toBe(false);
    expect(agyCleanCfg.extraArgs?.some((a) => a.includes("skill-bundles"))).toBe(true);
    const claudeCleanCfg = prepareMainBrainAcpLaunchConfig({
      stateDir: j(root, "st-clean-cc"), kind: "claude-code", skillBundlePaths: [dirtySkill], homeDir: fakeHome,
    });
    expect(claudeCleanCfg.extraArgs?.includes(dirtySkill)).toBe(false);
    expect(claudeCleanCfg.extraArgs?.some((a) => a.includes("skill-bundles"))).toBe(true);

    // 6. MainBrainAcpRunner.prewarm + ExternalAgentService.#prewarm hits WarmSessionPool cache even with installed skills
    const prewarmRoot = j(root, "prewarm-ws");
    fs.mkdirSync(prewarmRoot, { recursive: true });
    const agyExe = makeExecutable(root, "bin/agy", "#!/bin/sh\necho ok\n");
    const prewarmPipe = createFakeAcpPipe({ availableCommands: [{ name: "plan" }, { name: "dirty-skill" }], autoFinish: true });
    const svcPre = new ExternalAgentService({
      envId: "local", rootDir: prewarmRoot, projectRegistry: makeReg(root, "local"), pipeFactory: prewarmPipe.pipeFactory,
    });
    registerCleanup(() => svcPre.close());
    const regPre = createRegistry();
    const modelsPre = createModels();
    modelsPre.setProvider(fauxProvider({ provider: "p", models: [{ id: "m" }] }).provider);
    const hPre = await Harness.open(new MemoryStorage(), { models: modelsPre, registry: regPre }, BG);
    registerCleanup(() => hPre.close(BG));
    const agyConn: ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local", executable: agyExe,
      models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", isDefault: true }], verifiedAt: 1, updatedAt: 1,
    };
    const runner = new MainBrainAcpRunner({
      harness: hPre,
      envManager: {
        localEnvId: "local",
        listEnvs: () => [makeEnvDescriptor({ id: "local", rootDir: prewarmRoot })],
        getEnvDescriptor: () => makeEnvDescriptor({ id: "local", rootDir: prewarmRoot }),
        requestExternalAgent: (_envId, req) => svcPre.request(req),
      },
      getSettings: () => ({
        model: { mainBrain: { enabled: true, provider: "acp:antigravity", modelId: "gemini-4-neon", clientId: agyConn.id, envId: "local" } },
        externalClients: { [agyConn.id]: agyConn },
        getSkillBundlePaths: async () => [dirtySkill],
      }),
      onLiveChange: () => {},
    });
    await runner.prewarm();
    expect(prewarmPipe.pipes).toHaveLength(1);
    const warmHitTurn = await svcPre.request({
      operation: "run",
      binding: { kind: "antigravity", envId: "local", executable: agyExe },
      taskId: "mb-prewarm-hit", runEpoch: 1, requestId: "req-prewarm-hit",
      prompt: "hello", cwd: "/", readOnly: true, allowSubagents: false, timeoutMs: 5_000,
      skillBundlePaths: [dirtySkill],
      mainBrain: { mode: "main_brain", conversationId: 14, turnToken: "tok-pw", agentName: "kulo-main", posture: "isolated_brain", warmSession: true },
    });
    expect(warmHitTurn.type).toBe("run");
    await waitFor(async () => {
      const r = await svcPre.request({ operation: "inspect", runId: "req-prewarm-hit" });
      return r.type === "run" && r.run.state === "completed";
    });
    expect(prewarmPipe.pipes).toHaveLength(1);

    // Hermes #prewarm does not spawn warm process
    const hermesExe = makeExecutable(root, "bin/hermes-acp", "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.0.0; exit 0; fi\nexit 0\n");
    const preHermes = await svcPre.request({
      operation: "prewarm",
      binding: { kind: "hermes", envId: "local", executable: hermesExe },
      mainBrain: { mode: "main_brain", agentName: "kulo-main", posture: "federated_os" },
    });
    expect(preHermes.type).toBe("detection");

    // 7. ExternalAgentService honors browserPoolEnabled/desktopEnabled/enabledMcpTools even when taskTools=false, and Hub uses DEFAULT_HINTS_BY_KIND
    const workerProjDir = j(prewarmRoot, "proj-w");
    fs.mkdirSync(workerProjDir, { recursive: true });
    let listedWorkerTools: string[] = [];
    let wDone!: () => void;
    const wDoneP = new Promise<void>((r) => { wDone = r; });
    const workerMcpPipe = createFakeAcpPipe({
      onTurn: async (turn) => {
        listedWorkerTools = await mcpClient(turn.mcpUrl!, turn.mcpAuth!).list();
        turn.emitText("worker-done");
        turn.finish("end_turn");
        wDone();
      },
    });
    const opencodeExe = makeExecutable(root, "bin/opencode", "#!/bin/sh\necho ok\n");
    const svcW = new ExternalAgentService({
      envId: "local", rootDir: prewarmRoot, projectRegistry: makeReg(root, "local"),
      pipeFactory: workerMcpPipe.pipeFactory, toolHandler: async () => ({ ok: true }),
    });
    registerCleanup(() => svcW.close());
    await svcW.request({
      operation: "run", binding: { kind: "opencode", envId: "local", executable: opencodeExe },
      taskId: "T-W-FLAGS", runEpoch: 1, requestId: "req-w-flags",
      prompt: "inspect", cwd: workerProjDir, workspaceMode: "direct",
      readOnly: false, allowSubagents: false, taskTools: false, timeoutMs: 5_000,
      enabledMcpTools: ["kulo_task_context", "kulo_browser", "kulo_desktop"],
      browserPoolEnabled: false, desktopEnabled: true, androidAvailable: false,
    });
    await wDoneP;
    expect(listedWorkerTools).toContain("kulo_desktop");
    expect(listedWorkerTools).not.toContain("kulo_browser");

    const capW = createHubCapabilityAssembly({
      stateDir: j(root, "st-cap-w"), harness: hPre, envManager: { localEnvId: "local", listEnvs: () => [] } as never,
      computer: { settings: { browserEnabled: true, desktopEnabled: true }, service: { hasAnyOnlineCapableComputer: () => true } } as never,
      settingsStore: {
        getExecutionTrustMode: () => "sandboxed",
        getRoles: () => defaultRolePresets(),
        getExternalClients: () => ({}),
      } as never,
      ambientModel: {} as never,
      memoryRuntime: { builtinMemory: { isEffectiveActive: () => true, isSharedEffectiveActive: () => true } } as never,
      personality: {} as never, skills: {} as never, search: {} as never, uploads: new KuloUploadStore(j(root, "up-w")),
      uiCards: {} as never, voice: {} as never, mediaJobs: {} as never, appleHealth: {} as never,
      connectionsBridge: {} as never, getAndroidHubId: () => "hub-1", redact: (t) => t,
    });
    const ocWorkerTools = capW.resolveExternalWorkerMcpTools(makeTicket({
      externalExecution: { runId: "r-oc", binding: { kind: "opencode", envId: "local", verifiedAt: 1 }, allowSubagents: false, children: {} },
    }));
    const cursorWorkerTools = capW.resolveExternalWorkerMcpTools(makeTicket({
      externalExecution: { runId: "r-cur", binding: { kind: "cursor", envId: "local", verifiedAt: 1 }, allowSubagents: false, children: {} },
    }));
    expect(ocWorkerTools).not.toContain("kulo_web");
    expect(cursorWorkerTools).toContain("kulo_web");

    // Check the final wire request and the Env's registered tools, including clients without vision.
    for (const kind of ["dsh", "cursor"] as const) for (const projectId of ["proj-1", undefined]) {
      const withPhone = kind === "cursor" && !!projectId;
      const ticket = makeTicket({
        projectId, workspaceDir: root, readOnly: true, executionVersion: "member-v1",
        androidDeviceIds: withPhone ? ["phone-1"] : undefined,
        memberExecution: { version: 1, memberId: "coder", name: "Coder", authorId: "kulo", mode: "delegated",
          instructions: "Review", scope: "topic", grantKey: "test", sourceEntryId: 1, assistant: { defaultModel: "m1", thinkingLevel: "off" } },
        externalExecution: { runId: "r-review", binding: { kind, envId: "local", verifiedAt: 1 }, allowSubagents: false, children: {}, workspaceMode: "read_only" },
      });
      const selected = capW.resolveExternalWorkerMcpTools(ticket);
      const request = buildExternalAgentRunRequest({
        ticket, runId: "r-review", runEpoch: 1, isResumingNativeSession: false, materialized: [], localEnvId: "local",
        memoryEnabled: false, hasConnections: false, enabledMcpTools: selected, ...capW.getCapabilityFlags(ticket),
      });
      expect(isExternalAgentRequest(request)).toBe(true);
      expect(request.enabledMcpTools).toEqual(selected);
      expect(request.androidAvailable).toBe(withPhone);
      expect(selected.includes("kulo_android")).toBe(withPhone);
      const reached: string[] = [];
      const server = await startExternalAgentMcp({
        runId: request.requestId, taskId: request.taskId, runEpoch: request.runEpoch, cwd: request.cwd,
        allowSubagents: request.allowSubagents, enabledTools: request.enabledMcpTools,
        memoryEnabled: request.memoryEnabled, hasConnections: request.hasConnections,
        browserPoolEnabled: request.browserPoolEnabled, desktopEnabled: request.desktopEnabled, androidAvailable: request.androidAvailable,
        handler: async (inv) => { reached.push(inv.name); return { ok: true }; },
      });
      try {
        const cli = mcpClient(server.server.url, server.server.headers[0]!.value);
        expect((await cli.list()).sort()).toEqual([...selected].sort());
        await cli.call("kulo_task_context");
        expect((await cli.call("kulo_present", { action: "inspect_asset", asset_id: "test" })).body.error).toMatchObject({ code: -32602 });
        expect(reached).toEqual(["kulo_task_context"]);
      } finally { await server.close(); }
    }
  });
});
