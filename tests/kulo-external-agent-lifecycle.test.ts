import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager } from "@kulo/env";
import { EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService, type ExternalAgentToolHandler } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import type { KuloHub } from "@kulo/hub";
import type { ExternalAgentRequest, ExternalAgentResponse, ExternalAgentRun, RolePreset, TicketRecord } from "@kulo/protocol";
import { startExternalAgentMcp } from "../packages/env/src/loopback-mcp-server.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import {
  createExternalAgentToolHandler, externalAgentCollaborationFingerprint as collabFp,
} from "../packages/hub/src/external-agent-tools.js";
import { MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import { reconcileConsumedResumeState } from "../packages/hub/src/prompts/external-agent.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { callMcpJsonRpc, createFakeAcpPipe, makeCodexRole } from "./helpers/acp-harness.js";
import {
  createTestVault, makeConnection,
  makeEnvDescriptor, makeHindsightConfig,
  makeRolePreset,
} from "./helpers/domain-fixtures.js";
import { createHubFixture, seedKuloTicket, waitForTicketStatus } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import {
  createDeferred, createGate,
  makeExecutable, registerCleanup,
  useTempDir, waitFor,
  writeTree,
} from "./helpers/temp-env.js";

const j = path.join;
const [R_MEM, W_MEM] = ["router-mem-token-0000000000000001", "worker-mem-token-0000000000000001"];
const [CTX, REP, COL] = ["kulo_task_context", "kulo_task_report", "kulo_request_collaboration"];
const [EXP, DEN, TS] = ["external_task_scope_expired", "external_collaboration_target_denied", 1_700_000_000_000] as const;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const has = (a: unknown, b: string) => expect(a).toContain(b);
const no = (a: unknown, b: string) => expect(a).not.toContain(b);
const rej = (p: Promise<unknown>, code: string) => expect(p).rejects.toMatchObject({ code });

afterEach(() => vi.restoreAllMocks());

const mkRun = (o: Partial<ExternalAgentRun> & Pick<ExternalAgentRun, "id" | "taskId" | "runEpoch">): ExternalAgentRun => ({
  kind: "codex", state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false, ...o,
});
const runResp = (t: TicketRecord, state: ExternalAgentRun["state"] = "cancelled", quiescent = true): ExternalAgentResponse => ({
  type: "run",
  run: mkRun({ id: t.externalExecution!.runId!, taskId: t.id, runEpoch: t.runEpoch, state, quiescent }),
});

function captureToolHandler() {
  let fn: ExternalAgentToolHandler | undefined;
  const orig = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) fn = h;
    orig.call(this, h);
  });
  return () => fn!;
}

function mcpClient(url: string, auth: string) {
  let seq = 1;
  const rpc = (method: string, params?: unknown): Promise<{ status: number; body: any }> =>
    callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: seq++, method, ...(params ? { params } : {}) });
  const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
  const list = async (): Promise<string[]> => ((await rpc("tools/list")).body.result.tools as any[]).map((t) => t.name);
  const txt = async (name: string, args: unknown = {}): Promise<string> => (await call(name, args)).body.result?.content?.[0]?.text ?? "";
  return { rpc, call, list, txt };
}

function bindExtSvc(
  hub: KuloHub, root: string,
  pipeFactory: NonNullable<ConstructorParameters<typeof ExternalAgentService>[0]["pipeFactory"]>,
  opts: { toolHandler?: ExternalAgentToolHandler; grant?: { id: string; projectId: string; path: string } } = {},
) {
  const ws = j(root, "workspace");
  const reg = new ProjectDirectoryRegistry({ deviceId: "local", filePath: j(root, "ctrl", "grants.json"), scratchRoot: j(ws, "scratch") });
  if (opts.grant) reg.authorize({ ...opts.grant, operationId: "g-1" });
  const svc = new ExternalAgentService({ envId: "local", rootDir: ws, projectRegistry: reg, pipeFactory, ...opts });
  registerCleanup(() => svc.close());
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation((_id, req) => svc.request(req));
}

const tkt = async (hub: KuloHub, id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[id]!;
const ready = (hub: KuloHub, id: string, runEpoch?: number) =>
  waitForTicketStatus(hub, id, "ready", runEpoch ? { runEpoch } : {});

async function lifecycleHub() {
  const f = await createHubFixture({ fallback: "ok" });
  const add = async (id: string, patch: Partial<TicketRecord> = {}) => {
    const ext = { binding: { kind: "codex" as const, envId: "dev" }, runId: `run:${id}:4`, sessionId: `nat:${id}` };
    await seedKuloTicket(f.hub, "dev", id, {
      status: "running", workspaceDir: j(f.dir, "ws"), runEpoch: 4, startedRunningAt: Date.now(), externalExecution: ext, ...patch,
    });
    await f.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      if (s.tickets[id]?.status === "running") s.slots.holders.push(id);
    }, ctx);
    return tkt(f.hub, id);
  };
  return { ...f, add, read: (id: string) => tkt(f.hub, id) };
}

describe("External agent ticket lifecycle & resume reconciliation", () => {
  it("reconciles consumed resume state without wiping in-flight steers", () => {
    const live = { resumePrompt: "first\n\nsecond", resumeAttachmentIds: ["a1", "a2"] as string[] | undefined };
    for (const [p, ids, ep, eids] of [
      [undefined, [], "first\n\nsecond", ["a1", "a2"]],
      ["first", ["a1"], "second", ["a2"]],
      ["second", ["a2"], undefined, undefined],
    ] as const) {
      reconcileConsumedResumeState(live, p, [...ids]);
      eq(live, { resumePrompt: ep, resumeAttachmentIds: eids ? [...eids] : undefined });
    }
  });

  it.each([false, true])("queues steer without replacing native run (waiting=%s)", async (waiting) => {
    const f = await lifecycleHub();
    const { hub } = f;
    const t = await f.add("steer", waiting ? { waiting: { reason: "user", since: Date.now() } } : {});
    const native = vi.spyOn(hub.envManager, "requestExternalAgent");
    await rej(hub.steerTicket({ ticketId: t.id, text: "x", attachments: [{} as never] }), "external_agent_attachments_unsupported");
    await hub.steerTicket({ ticketId: t.id, text: "Inspect", commandId: "st:1" });
    const cur = await f.read(t.id);
    mo(cur, { status: "running", runEpoch: 4, wakePending: true, externalExecution: t.externalExecution });
    has(cur.resumePrompt, "Inspect");
    eq([f.scripted?.calls.length, native.mock.calls.length], [0, 0]);
  });

  it("stops owned runs/children, retains cleanupPending, and survives restart/disconnect", async () => {
    const f = await lifecycleHub();
    const { hub } = f;
    const t = await f.add("stop");
    const native = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async () => runResp(t));
    const legacy = vi.spyOn(hub.envManager, "releaseWorkerExecutionEnv");
    await hub.stopTicket(t.id, "stop");
    const runId = t.externalExecution!.runId;
    eq(native.mock.calls.map(([, r]) => r), [{ operation: "cancel", runId }, { operation: "close", runId }]);
    expect(legacy).not.toHaveBeenCalled();
    mo(await f.read(t.id), { status: "stopped", runEpoch: 5, cleanupPending: false });
    for (const st of ["uncertain", "cancelled"] as const) {
      const u = await f.add(st);
      native.mockImplementation(async () => runResp(u, st, false));
      await hub.stopTicket(u.id, "stop");
      mo(await f.read(u.id), { status: "stopped", cleanupPending: true });
    }
    for (const q of [true, false]) {
      const p = await f.add(`p-${q}`);
      const c = await f.add(`c-${q}`, { parentTicketId: p.id });
      const seq: string[] = [];
      native.mockImplementation(async (_e, req) => {
        const tgt = "runId" in req && req.runId === c.externalExecution!.runId ? c : p;
        seq.push(`${tgt.id}:${req.operation}`);
        return runResp(tgt, "cancelled", tgt === p || q);
      });
      await hub.stopTicket(p.id, "stop");
      eq([(await f.read(c.id)).status, (await f.read(p.id)).cleanupPending], ["stopped", !q]);
      eq(seq, [`${c.id}:cancel`, `${c.id}:close`, `${p.id}:cancel`, `${p.id}:close`]);
    }
    const live = await f.add("live");
    native.mockClear();
    const changed = createDeferred();
    const unsub = hub.subscribe({ onTickets: () => (unsub(), changed.resolve()) });
    hub.envManager.setDeviceDisplayName("dev", "Off");
    await changed.promise;
    mo(await f.read(live.id), { status: "running", runEpoch: 4 });
    expect(native).not.toHaveBeenCalled();
    await hub.close();
    const r = await createHubFixture({
      models: f.models,
      config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot },
    });
    const after = await tkt(r.hub, live.id);
    mo(after, { status: "running", runEpoch: 4 });
    expect(after.cleanupPending).not.toBe(true);
  });
});

describe("Task-scoped external agent tools & loopback MCP transport", () => {
  const scope = { envId: "local", runId: "run-1", taskId: "T-0001", runEpoch: 1 };
  const baseRole = makeRolePreset({ id: "ext-coder", label: "Codex", allowSubagents: true });

  function makeToolFx() {
    const snap: any = {
      ticket: {
        id: "T-0001", commandId: "d-1", title: "F", goal: "g", scope: "src", role: "ext-coder",
        status: "running", envId: "local", workspaceDir: "/project", workerConversationId: 12,
        runEpoch: 1, createdAt: 1, updatedAt: 1, originConversationId: 99,
        externalExecution: { binding: { kind: "codex", envId: "local" }, runId: "run-1" },
      },
      role: { ...baseRole }, maxSubagents: 2, children: {} as Record<string, unknown>,
    };
    const ag = [
      { id: "checker", label: "C", whenToUse: "R", readOnly: true },
      { id: "coder", label: "W", whenToUse: "W", readOnly: false },
      { id: "remote", label: "S", whenToUse: "S", readOnly: true, envId: "server" },
    ];
    const host = {
      read: vi.fn(async () => structuredClone(snap)),
      agents: vi.fn(async () => ag),
      report: vi.fn(async (_s: unknown, r: { state: string }) => ({ recorded: true, state: r.state })),
      delegate: vi.fn(async (_s: unknown, req: { requestId: string; fingerprint: string }) => {
        snap.children[req.requestId] = { taskId: "T-0002", fingerprint: req.fingerprint };
        return { taskId: "T-0002", state: "queued" };
      }),
      inspect: vi.fn(async (_s: unknown, id: string) => ({ taskId: id, state: "completed", summary: "Reviewed" })),
    };
    const invoke = (name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
      createExternalAgentToolHandler(host as never)({ ...scope, name, args, ...extra });
    return { snap, host, invoke };
  }

  it.each([{ envId: "other" }, { runEpoch: 2 }, { runId: "other-run" }, { taskId: "T-0099" }])(
    "rejects stale or foreign caller %j",
    async (extra) => {
      const { invoke, host } = makeToolFx();
      await rej(invoke(REP, { state: "ready", summary: "done" }, extra), EXP);
      expect(host.report).not.toHaveBeenCalled();
    },
  );

  it("enforces brief isolation, revocation, readOnly, idempotency, redaction & child guards", async () => {
    const { snap, host, invoke } = makeToolFx();
    const col = (request_id: string, agent_id = "checker", goal = "R", ex: Record<string, unknown> = {}) =>
      invoke(COL, { request_id, agent_id, goal, ...ex });
    const brief = (await invoke(CTX)) as Record<string, unknown>;
    mo(brief, { taskId: "T-0001", workspaceDir: "/project", allowSubagents: true });
    for (const k of ["originConversationId", "externalExecution", "connectionIds"])
      expect(brief).not.toHaveProperty(k);
    for (const [p, code] of [
      [invoke("kulo_task_exec", { command: "pwd" }), "external_task_tool_unknown"],
      [invoke(REP, { state: "ready", summary: "Done", task_id: "T-9999" }), "invalid_task_tool_arguments"],
      [col("constructor"), "invalid_task_tool_arguments"],
      [col("r1", "checker", "Use password=private-value"), "external_collaboration_secret"],
    ] as const) await rej(p, code);
    await invoke(REP, { state: "progress", summary: "password=private-value" });
    no(JSON.stringify(host.report.mock.calls), "private-value");
    snap.ticket.readOnly = true;
    eq(await invoke("kulo_agents"), { agents: [{ id: "checker", label: "C", whenToUse: "R", readOnly: true }] });
    for (const id of ["coder", "remote"]) await rej(col(id, id), DEN);
    snap.ticket.readOnly = false;
    eq(await col("rev-1", "checker", "Review", { acceptance: "Regs" }), { taskId: "T-0002", state: "queued" });
    snap.maxSubagents = 1;
    eq(await col("rev-1", "checker", "Review", { acceptance: "Regs" }), { taskId: "T-0002", state: "completed", summary: "Reviewed" });
    expect(host.delegate).toHaveBeenCalledTimes(1);
    await rej(col("rev-1", "checker", "Diff", { acceptance: "Regs" }), "external_collaboration_request_conflict");
    await rej(col("rev-2", "checker", "Review", { acceptance: "Regs" }), "external_collaboration_limit");
    mo(await invoke("kulo_child_task", { task_id: "T-0002" }), { summary: "Reviewed" });
    await rej(invoke("kulo_child_task", { task_id: "T-0003" }), "external_child_task_forbidden");
    for (const [mut, tool, code] of [
      [() => (snap.role.allowSubagents = false), "kulo_agents", "external_collaboration_disabled"],
      [() => ((snap.role.allowSubagents = true), (snap.ticket.status = "stopped")), CTX, EXP],
      [() => ((snap.ticket.status = "running"), (snap.ticket.waiting = { reason: "user", since: 1 })), CTX, EXP],
    ] as const) {
      mut();
      await rej(invoke(tool), code);
    }
    delete snap.ticket.waiting;
    snap.maxSubagents = 3;
    host.agents = vi.fn(async () => ((snap.ticket.runEpoch += 1), [{ id: "checker", label: "C", whenToUse: "R", readOnly: true }]));
    await rej(col("rev-3"), EXP);
    const fp = collabFp({ agentId: "checker", goal: "Review" });
    eq(fp, collabFp({ agentId: "checker", goal: "Review", acceptance: undefined }));
    expect(fp).not.toBe(collabFp({ agentId: "coder", goal: "Review" }));
  });

  it("secures per-run loopback MCP transport, dynamic instructions & 256 KiB CJK deliverables", async () => {
    let delivLen = 0;
    const start = async (o: Omit<Parameters<typeof startExternalAgentMcp>[0], keyof typeof scope>) => {
      const s = await startExternalAgentMcp({ ...scope, ...o });
      registerCleanup(() => s.close());
      return s;
    };
    const one = await start({
      cwd: os.tmpdir(), allowSubagents: false, memoryEnabled: false, hasConnections: false,
      handler: async (inv) => ((delivLen = String(inv.args.deliverable ?? "").length), { recorded: true }),
    });
    const two = await start({
      cwd: "/project", allowSubagents: true,
      handler: async () => {
        throw new Error("password=private-value");
      },
    });
    eq(one.server.url, `http://127.0.0.1:${one.port}/mcp`);
    const [a1, a2] = [one.server.headers[0]!.value, two.server.headers[0]!.value];
    const [m1, m2] = [mcpClient(one.server.url, a1), mcpClient(two.server.url, a2)];
    const instr = String((await m1.rpc("initialize", { protocolVersion: "2025-06-18" })).body.result?.instructions ?? "");
    for (const h of [COL, "kulo_memory_", "kulo_connections"]) no(instr, h);
    eq(await m1.list(), [CTX, REP]);
    eq((await m2.call("kulo_task_exec", { command: "pwd" })).body.error.code, -32602);
    const bigCjk = "测试报告内容".repeat(4_500);
    const rep = await m1.call(REP, { state: "ready", summary: "完成", deliverable: bigCjk });
    eq([rep.status, delivLen], [200, bigCjk.length]);
    const body0 = '{"jsonrpc":"2.0","id":5,"method":"tools/list"}';
    for (const [hdrs, body, status] of [
      [{}, body0, 401],
      [{ Authorization: a2 }, body0, 401],
      [{ Authorization: a1, Origin: "https://evil.example" }, body0, 403],
      [{ Authorization: a1 }, JSON.stringify({ text: "x".repeat(270_000) }), 413],
      [{ Authorization: a1, "Content-Type": "text/plain" }, "{}", 415],
    ] as Array<[Record<string, string>, string, number]>) {
      const headers = { "Content-Type": "application/json", ...hdrs };
      eq((await fetch(one.server.url, { method: "POST", headers, body })).status, status);
    }
    const rebind = await new Promise<number>((res, rejP) => {
      const req = http.request(
        one.server.url,
        { method: "POST", headers: { Host: "attacker.example", Authorization: a1, "Content-Type": "application/json" } },
        (r) => (r.resume(), res(r.statusCode!)),
      );
      req.once("error", rejP).end(body0);
    });
    eq(rebind, 403);
    const errRes = (await m2.call(CTX)).body.result;
    eq(errRes.isError, true);
    no(errRes.content[0]?.text, "private-value");
    await one.close();
    await expect(m1.list()).rejects.toThrow();
    eq((await m2.rpc("tools/list")).status, 200);
  });
});

describe("Default kulo-task MCP, delayed ack race, review-pack isolation & Watchdog", () => {
  it("mounts default kulo-task MCP with shared memory, sealed connections, staging & worklog", async () => {
    const root = useTempDir();
    const [stateDir, projDir] = [j(root, "state"), j(root, "proj-mem")];
    writeTree(projDir, { "index.ts": "export const v = 1;\n" });
    const fakeCodex = makeExecutable(root, "codex", "#!/bin/sh\necho 'codex 0.1.0'\n");
    const docs = [{ document_id: "doc-1", content: "架构约定：所有 API 错误统一返回 ProjectError code。", tags: ["scope:project"] }];
    const [privHits, writes]: [string[], unknown[]] = [[], []];
    const srv = await createMockHttpServer((req) => {
      const a = req.headers.authorization;
      const role = a === `Bearer ${R_MEM}` ? "router" : a === `Bearer ${W_MEM}` ? "worker" : "";
      if (!role) return { status: 401, body: {} };
      const [p, isR] = [req.pathname, role === "router"];
      if (p === "/v1/kulo/access") return {
        policyVersion: 1, role,
        banks: { private: { id: "private-bank", read: isR, write: isR }, shared: { id: "shared-bank", read: true, write: !isR } },
      };
      if (p === "/v1/version") return { version: "1.2.1" };
      if (p.includes("/private-bank/")) return isR ? (privHits.push(p), {}) : { status: 403, body: {} };
      if (p.endsWith("/memories/recall")) {
        return { results: docs.map((d) => ({ id: d.document_id, document_id: d.document_id, text: d.content, tags: d.tags, type: "experience" })) };
      }
      if (p.endsWith("/memories") && req.method === "POST") {
        const b = req.json<{ operation_id?: string; items?: typeof docs }>();
        writes.push(b);
        docs.push(...(b.items ?? []));
        return { status: 202, body: { operation_id: b.operation_id ?? "op-1", async: true, success: true, bank_id: "shared-bank" } };
      }
      return p.includes("/operations/") ? { operation_id: p.split("/").at(-1), status: "completed" } : { status: 404, body: {} };
    });
    const secret = "sk-conn-sealed-secret-9876543210";
    const { vault } = createTestVault({ stateDir, seed: "lc-p3" });
    const execConn = vi.fn(async (_c: unknown, s: Record<string, string>, op: { kind: string }) => ({
      kind: op.kind, status: 200, output: `ok (secret_present=${Boolean(s.apiKey)}, leaked=${secret})`,
    }));
    const connMgr = new KuloConnections({
      stateDir, vault, platform: "darwin",
      executor: { scan: async () => ({ fingerprint: "SHA256:t", lines: [] }), trust: async () => {}, execute: execConn as never },
    });
    const getH = captureToolHandler();
    const { hub } = await createHubFixture({
      fallback: "ok", enableLocalEnv: true, hubInit: { connectionManager: connMgr },
      config: {
        stateDir, localEnvRoot: j(root, "workspace"),
        memory: makeHindsightConfig(srv.url, { routerApiKey: R_MEM, workerApiKey: W_MEM }),
        roles: { "codex-dev": makeCodexRole("codex-dev", fakeCodex, "test-model") },
      },
    });
    const conn = await connMgr.save(makeConnection({ url: "https://staging.example.test", secrets: { apiKey: secret } }));
    const proj = await hub.projects.create({ commandId: "proj-mem", name: "Mem", deviceId: "local", workspaceDir: projDir });
    const out: any = {};
    const fake = createFakeAcpPipe({
      onCodexTurn: async (params, pipe) => {
        out.prompt = ((params.input as any)?.[0]?.text) ?? "";
        const cfg = (fake.sent.find((m) =>
          m.method === "thread/start")?.params?.config as any)["mcp_servers.kulo-task"];
        const m = mcpClient(cfg.url, cfg.http_headers.Authorization ?? cfg.http_headers.authorization ?? "");
        out.tools = await m.list();
        out.privCode = (await m.call("kulo_memory_recall", { query: "secret", bank: "private" })).body.error?.code ?? 0;
        out.rec = await m.txt("kulo_memory_recall", { query: "API 错误约定" });
        await m.call("kulo_memory_ingest", { title: "约定", content: "staged 默认启用" });
        out.cList = await m.txt("kulo_connections");
        out.cUse = await m.txt("kulo_connection_use", { connection_id: conn.id, operation: "http", path: "/v1/health", method: "GET" });
        fs.writeFileSync(j(pipe.options.cwd, "summary.html"), "<h1>OK</h1>\n");
        await m.call(REP, { state: "ready", summary: "ok", deliverable: "summary.html", files: [{ path: "summary.html", name: "summary.html", mime_type: "text/html" }] });
        fake.completeCodexTurn();
      },
    });
    bindExtSvc(hub, root, fake.pipeFactory, { toolHandler: getH(), grant: { id: proj.directoryId, projectId: proj.id, path: projDir } });
    const card = await hub.dispatchTicket({
      commandId: "dispatch-p3", title: "API", goal: "查阅共享记忆", scope: "**",
      role: "codex-dev", projectId: proj.id, connectionIds: [conn.id],
    });
    const done = await ready(hub, card.id);
    for (const t of [CTX, REP, "kulo_memory_recall", "kulo_memory_ingest", "kulo_connections", "kulo_connection_use"])
      has(out.tools, t);
    no(out.tools, COL);
    eq([out.privCode, privHits, execConn.mock.calls.length, done.latestReport?.attachments?.[0]?.name],
      [-32602, [], 1, "summary.html"]);
    for (const [val, sub] of [[out.prompt, "ProjectError code"], [out.rec, "ProjectError code"], [out.cList, conn.id], [out.cUse, "secret_present=true"]] as const)
      has(val, sub);
    for (const txt of [out.cList, out.cUse]) no(txt, secret);
    await waitFor(async () => Object.values((await hub.harness.snapshot(MemoryLifecycleDoc, ctx))?.worklogs ?? {}).some((w) => w.ticketId === card.id) && writes.length >= 2);
  });

  it("preserves in-flight steer & Claude cache instructions, isolates review packs & effectiveReadOnly", async () => {
    const ackGate = createGate();
    let [fin1, fin2, finRo, sId, roId] = [false, false, false, "", ""];
    const getH = captureToolHandler();
    const mkRole = (id: string, kind: "codex" | "claude-code", ex: Partial<RolePreset> = {}): RolePreset => makeRolePreset({
      id, provider: "native", modelId: kind === "codex" ? "gpt-5-codex" : "claude-sonnet",
      external: { kind, envId: "comp-a", verifiedAt: TS }, ...ex,
    });
    const f = await createHubFixture({
      fallback: "OK",
      config: {
        maxConcurrentWorkers: 2,
        roles: {
          "claude-code": mkRole("claude-code", "claude-code"),
          "ro-codex": mkRole("ro-codex", "codex", { readOnly: true, allowSubagents: true }),
          "ro-claude": mkRole("ro-claude", "claude-code", { readOnly: true }),
        },
      },
    });
    const { hub } = f;
    const th = getH();
    const dev = makeEnvDescriptor({
      id: "comp-a", name: "comp-a", kind: "reverse-ws", platform: "linux", arch: "x64",
      rootDir: j(f.dir, "comp-a"), capabilities: ["worker-isolation", ...EXTERNAL_AGENT_NODE_CAPABILITIES],
    });
    fs.mkdirSync(dev.rootDir, { recursive: true });
    const em = hub.envManager;
    const sp = (k: keyof typeof em, fn: any) => vi.spyOn(em, k as never).mockImplementation(fn);
    sp("getEnvDescriptor", (id: string) => (id === dev.id ? dev : undefined));
    sp("listEnvs", () => [structuredClone(dev)]);
    sp("pickDefaultWorkerEnvId", () => dev.id);
    sp("pickDefaultEnvId", () => dev.id);
    sp("createExecutionEnv", (_: string, cwd: string) => new NodeExecutionEnv({ cwd }));
    sp("authorizeProjectDirectory", async (_: string, i: any) => ({
      projectId: i.projectId, workspaceDir: i.path, directoryId: `dir:${i.path}`,
      revision: i.revision ?? 1, scratchRoot: j(f.dir, "ps"), platform: "linux",
    }));
    const runs = new Map<string, ExternalAgentRun>();
    const reqs: Array<Extract<ExternalAgentRequest, { operation: "run" }>> = [];
    sp("requestExternalAgent", async (_: string, req: ExternalAgentRequest) => {
      if (req.operation === "run") {
        reqs.push(req);
        if (req.taskId === sId && req.runEpoch === 1) await ackGate.promise;
        const r = mkRun({
          id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
          sessionId: req.sessionId ?? `s-${req.taskId}`,
          ...(req.workspaceMode === "staged" ? { stagedCwd: j(f.dir, "staged", req.taskId) } : {}),
        });
        runs.set(r.id, r);
        return { type: "run", run: structuredClone(r) };
      }
      const cur = runs.get("runId" in req ? req.runId : "")!;
      if (req.operation === "close") return { type: "run", run: { ...cur, quiescent: true } };
      const pend = (cur.taskId === sId && !(cur.runEpoch === 1 ? fin1 : fin2)) || (cur.taskId === roId && !finRo);
      const next: ExternalAgentRun = pend ? cur : {
        ...cur, state: "completed", text: `Done ${cur.runEpoch}`, quiescent: true, nextSequence: 2,
        events: [{ sequence: 1, at: Date.now(), type: "state", text: "completed" }],
      };
      runs.set(cur.id, next);
      return { type: "run", run: structuredClone(next) };
    });
    const projDir = j(f.dir, "demo");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = await hub.projects.create({ commandId: "p-c", name: "C", deviceId: "comp-a", workspaceDir: projDir });
    const disp = (cmd: string, ex: Partial<Parameters<KuloHub["dispatchTicket"]>[0]>) =>
      hub.dispatchTicket({ commandId: cmd, title: cmd, goal: "g", scope: "src/**", ...ex });
    const up = (name: string, text: string, mimeType = "text/plain") =>
      hub.uploads.saveUpload({ name, mimeType, bytes: Buffer.from(text) });
    const reqOf = (id: string) => reqs.find((r) => r.taskId === id);
    const sCard = await disp("d-steer", { role: "claude-code", projectId: proj.id });
    sId = sCard.id;
    await waitFor(() => reqs.length === 1);
    const extraId = up("extra.txt", "EXTRA_NOTE").id;
    await hub.steerTicket({ commandId: "st-ack", ticketId: sCard.id, text: "INFLIGHT_STEER_SURVIVES", attachments: [{ id: extraId }] });
    ackGate.resolve();
    await waitFor(async () => Boolean((await tkt(hub, sCard.id))?.externalExecution?.stagedCwd));
    const req0 = reqs[0]!;
    const callT = (r: typeof req0, name: string, args: Record<string, unknown> = {}) =>
      th({ envId: "comp-a", runId: r.requestId, taskId: r.taskId, runEpoch: 1, cwd: r.cwd, allowSubagents: r.allowSubagents, name, args });
    const sCtx = (await callT(req0, CTX)) as Record<string, unknown>;
    eq(sCtx.workspaceDir, sCtx.stagedCwd);
    expect(sCtx.workspaceDir).not.toBe(projDir);
    fin1 = true;
    await waitFor(() => reqs.length === 2);
    has(reqs[1]!.prompt, "INFLIGHT_STEER_SURVIVES");
    has(reqs[1]!.prompt, "extra.txt");
    eq(reqs[1]!.developerInstructions, req0.developerInstructions);
    fin2 = true;
    await ready(hub, sCard.id);
    const sum = up("summary.md", "USER_SUMMARY", "text/markdown");
    const revCard = await disp("d-rev", { role: "ro-codex", projectId: proj.id, reviewTicketId: sCard.id, attachmentIds: [sum.id] });
    await ready(hub, revCard.id);
    const revP = reqOf(revCard.id)!.prompt;
    eq(fs.readFileSync(revP.match(/([^\s]+inputs\/01-summary\.md)/)![1]!, "utf8"), "USER_SUMMARY");
    const revFile = revP.match(new RegExp(`([^\\s]+inputs/review-${sCard.id}/[^\\s]+summary\\.md)`))![1]!;
    has(fs.readFileSync(revFile, "utf8"), sCard.id);
    const roCard = await disp("d-ro", { role: "ro-codex", scope: "**" });
    roId = roCard.id;
    const roReq = await waitFor(() => reqOf(roCard.id));
    const agents = ((await callT(roReq, "kulo_agents")) as any).agents.map((a: any) => a.id);
    has(agents, "ro-claude");
    no(agents, "claude-code");
    await rej(callT(roReq, COL, { request_id: "w1", agent_id: "claude-code", goal: "Edit" }), DEN);
    const rep = (await callT(roReq, REP, { state: "ready", summary: "Done" })) as Record<string, unknown>;
    has(String(rep.instruction ?? ""), "End your turn immediately");
    finRo = true;
    await ready(hub, roCard.id);
  });

  it("alerts Watchdog on stalled run (exempting pending permissions) and recovers via interrupt+steer", async () => {
    const root = useTempDir();
    const fakeAgy = makeExecutable(root, "agy", "#!/bin/sh\necho 'agy 1.0.0'\n");
    const agyExt = { kind: "antigravity" as const, envId: "local", executable: fakeAgy, verifiedAt: TS };
    const { hub } = await createHubFixture({
      fallback: "[WATCHDOG_OK]", enableLocalEnv: true,
      hubInit: { watchdogCheckIntervalMs: 40, watchdogStallMsOverride: 140 },
      config: { localEnvRoot: j(root, "workspace"), watchdogMinutes: 1, roles: { "agy-coder": makeRolePreset({ id: "agy-coder", external: agyExt }) } },
    });
    let runs = 0;
    const fake = createFakeAcpPipe({
      sessionIdPrefix: "acp-keep", autoFinish: false,
      onTurn: (turn) => {
        if (++runs === 1) return turn.emitTool("Running slow grep");
        turn.emitText("Recovered in resumed session.");
        turn.finish();
      },
    });
    bindExtSvc(hub, root, fake.pipeFactory);
    const old = Date.now() - 10_000;
    await seedKuloTicket(hub, "local", "T-perm", {
      role: "agy-coder", status: "running", workspaceDir: j(root, "workspace", "table", "T-perm"),
      createdAt: old, updatedAt: old, startedRunningAt: old,
      externalExecution: {
        binding: agyExt, runId: "run-perm-1", lastActivityAt: old,
        pendingPermissions: [{ id: "p-1", title: "Approve?", choices: [{ id: "yes", label: "Yes" }] }],
      },
    });
    const ents = async (kind: string) => (await hub.rootConversation.entries({}, 100, undefined, ctx)).items.filter((e) => e.kind === kind);
    const card = await hub.dispatchTicket({ commandId: "d-st", title: "S", goal: "g", scope: "**", role: "agy-coder" });
    await waitFor(async () => {
      const ids = (await ents("kulo.worker_watchdog")).map((e) => (e.data as any)?.ticketId);
      return ids.includes(card.id) && !ids.includes("T-perm");
    });
    const insp = await hub.inspectWorker(card.id, ctx);
    mo(insp.external, { kind: "antigravity", sessionId: "acp-keep-1" });
    expect(insp.recentEntries.some((e) => e.summary.includes("[tool] Running slow grep"))).toBe(true);
    await hub.steerTicket({ commandId: "st-int", ticketId: card.id, text: "Skip grep.", interrupt: true }, ctx);
    const done = await ready(hub, card.id, 2);
    eq([fake.sent.filter((m) => m.method === "session/new").length, fake.sent.find((m) => m.method === "session/resume")?.params?.sessionId],
      [1, "acp-keep-1"]);
    has(done.latestReport?.deliverable, "Recovered in resumed session.");
    await waitFor(async () => {
      const r = (await ents("kulo.worker_relay")).filter((e) => (e.data as any)?.ticketId === card.id);
      return r.length === 1 && (r[0]!.data as any).state === "ready";
    });
  });
});
