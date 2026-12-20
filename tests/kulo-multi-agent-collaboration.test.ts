import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import {
  AssistantEntry, Harness, MemoryStorage, ROOT_CONVERSATION_ID, ToolResultEntry, UserEntry, createRegistry,
  defineExtension, type Extension,
} from "@earendil-works/pi-durable";
import {
  decodeSequencedStreamChunk, defaultRolePresets, encodeSequencedStreamChunk, inspectSensitiveText,
  type EnvToHubControlMessage, type HubToEnvControlMessage,
  type ProjectRecord, type RolePreset, type SubagentRecord, type TicketRecord,
} from "@kulo/protocol";
import { KuloEnvAgent, type KuloEnvAgentOptions } from "../packages/env/src/agent.js";
import { AgentTransportDialer, type AgentTransportTarget } from "../packages/env/src/agent-transport.js";
import { arbitrateCapabilities } from "../packages/hub/src/capability-arbitrator.js";
import { createExternalAgentToolHandler } from "../packages/hub/src/external-agent-tools.js";
import { KuloStateDoc, type KuloDurableState } from "../packages/hub/src/state.js";
import {
  aggregateTicketSubagentSummaries, buildTicketSubagentViews,
  extractCurrentTurnAssistantText, pruneClosedSubagentsInTx, settlePendingSubagentsInTx,
} from "../packages/hub/src/ticket-subagent-compat.js";
import {
  buildRecentWorkSnapshot, canAccessTaskBoard, formatTaskBoardWorkerContext, workerBoardContext, readTaskBoard,
  resolveBoardCallerScope, resolveReplyTaskAnchor, searchTaskBoards, writeTaskBoardInTx,
} from "../packages/hub/src/task-boards.js";
import { collectReviewPackAssets, validateReviewTargetTicket } from "../packages/hub/src/ticket-inspection.js";
import { createMemoryLifecycleExtension, MemoryContextEntry, MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import { KuloProjectsDoc, type KuloProjectsState } from "../packages/hub/src/projects.js";
import {
  buildExternalAgentPrompt, formatExternalAgentHandoffPrompt, formatWorkerInitialPrompt,
} from "../packages/hub/src/prompts/external-agent.js";
import type { SettingsAssistantState } from "../packages/hub/src/settings-doc.js";
import { resolveSurfaceTools, type ToolSurfaceRuntimeState } from "../packages/hub/src/tool-surface.js";
import { createComputerUseTools, type ComputerUseScope } from "../packages/hub/src/tools-computer-use.js";
import { createConnectionTools, type ConnectionToolController } from "../packages/hub/src/tools-connections.js";
import { makeHindsightConfig, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture, createScriptedModels, textTurn } from "./helpers/hub-harness.js";
import { defaultMockRolesAndClients, installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { createDeferred, registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const { plainDial, pinnedDial } = vi.hoisted(() => ({ plainDial: vi.fn(), pinnedDial: vi.fn() }));
vi.mock("ws", async (o) => ({
  ...await o<typeof import("ws")>(),
  default: Object.assign(function (u: string) { return plainDial(u); }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 }),
}));
vi.mock("../packages/env/src/pinned-tls.js", async (o) => ({ ...await o<typeof import("../packages/env/src/pinned-tls.js")>(), createPinnedWebSocket: pinnedDial }));
vi.mock("../packages/env/src/device-info.js", () => ({ collectDeviceSystemInfo: () => undefined }));
vi.mock("../packages/env/src/device-network.js", async (o) => ({ ...await o<typeof import("../packages/env/src/device-network.js")>(), collectDevicePublicIps: () => [] }));
vi.mock("../packages/env/src/trusted-execution.js", async (o) => ({ ...await o<typeof import("../packages/env/src/trusted-execution.js")>(), primeLoginShellPath: async () => {} }));
vi.mock("../packages/env/src/agent-stream-spawn.js", async (o) => ({
  ...await o<typeof import("../packages/env/src/agent-stream-spawn.js")>(),
  prepareAgentDaemonSpawn: (_m: unknown, deps: { rootDir: string }) => ({
    command: [
      process.execPath, "-e",
      'process.on("SIGTERM",()=>process.stdout.write("shutting down",()=>process.exit(0)));'
      + 'process.stdin.on("data",d=>process.stdout.write(process.pid+"|"+d))',
    ],
    cwd: deps.rootDir, env: {},
  }),
}));

const R1 = "wss://relay.example.test/ws/env";
const R2 = "wss://direct.example.test/ws/env";
const RL = "ws://127.0.0.1/ws/env";
const PIN1 = "a".repeat(64);
const PIN2 = "b".repeat(64);
const T1: AgentTransportTarget = { wsUrl: R1, spkiSHA256: PIN1 };
const T2: AgentTransportTarget = { wsUrl: R2, spkiSHA256: PIN2 };
const ENV_ID = "env-one";
const RK = "memory-router-test-00000000000000001";
const WK = "memory-worker-test-00000000000000001";
const T42 = "T-0042";
const S42 = "T-0042:S-01";
const KH = "kulo_computer_handoff";
const KR = "kulo_connection_request";
const KB = "kulo_browser";
const KA = "kulo_host_action";
const CLUSTER = { version: 1 as const, hubId: "hub", primaryNodeId: "p", preferredPrimaryNodeId: "p", epoch: 1, updatedAt: 1, hubs: [] };
type HubReg = Extract<HubToEnvControlMessage, { type: "hub.registered" }>;
type EnvReg = Extract<EnvToHubControlMessage, { type: "env.register" }>;

class MemSock extends EventEmitter {
  readonly OPEN = 1;
  readyState = 0;
  autoClose = true;
  sent: Array<string | Buffer> = [];
  requestedClose?: number;
  terminated = false;
  constructor(readonly url: string) { super(); }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  send(d: string | Buffer) { this.sent.push(d); }
  ping() { this.emit("pong"); }
  receive(m: HubToEnvControlMessage) { this.emit("message", Buffer.from(JSON.stringify(m)), false); }
  ack(f: Partial<HubReg> = {}) { this.receive({ type: "hub.registered", envId: ENV_ID, hubInstanceId: "process-one", streamResumeSupported: true, ...f }); }
  sendChunk(seq: number, text: string) { this.emit("message", encodeSequencedStreamChunk(7, seq, Buffer.from(text)), true); }
  chunks() { return this.sent.filter((x): x is Buffer => Buffer.isBuffer(x)).map(decodeSequencedStreamChunk); }
  reg() { return JSON.parse(this.sent.find((x): x is string => typeof x === "string")!) as EnvReg; }
  close(code: number) {
    this.requestedClose = code;
    this.readyState = 2;
    if (this.autoClose) queueMicrotask(() => this.finishClose(code));
  }
  finishClose(code: number) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.alloc(0));
  }
  terminate() {
    this.terminated = true;
    this.finishClose(1006);
  }
}

const socks: MemSock[] = [];
const sockAt = (i: number) => waitFor(() => socks[i]);
const openStream = (s: MemSock) => s.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "f" });
const nCalls = (...fns: Array<{ mock: { calls: unknown[] } }>) => fns.map((f) => f.mock.calls.length);
const waitCalls = (fn: { mock: { calls: unknown[] } }, n: number) => waitFor(() => fn.mock.calls.length === n);
const noHas = (a: unknown, b: unknown) => expect(a).not.toContain(b);
const has = (a: unknown, b: unknown) => expect(a).toContain(b);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const oc = (b: Record<string, unknown>) => expect.objectContaining(b);
const strC = (s: string) => expect.stringContaining(s);
const rejT = (p: Promise<unknown>, re: RegExp | string) => expect(p).rejects.toThrow(re);
const lt = (n: number, max: number) => expect(n).toBeLessThan(max);
const hasN = (f: unknown, n: number) => expect(f).toHaveBeenCalledTimes(n);
const chk = (txt: string, inc: string[], no: string[] = []) => {
  for (const x of inc) has(txt, x);
  for (const x of no) noHas(txt, x);
};

async function openAck(i: number, ack?: Partial<HubReg>) {
  const s = await sockAt(i);
  s.open();
  s.ack(ack);
  return s;
}
function agentFx(opts: Partial<KuloEnvAgentOptions> = {}) {
  socks.length = 0;
  const rootDir = useTempDir("kulo-route-");
  const browser = { rootDir: `${rootDir}/b`, available: false, suspend: vi.fn(async () => {}) };
  const computer = { rootDir: `${rootDir}/c`, capabilities: () => [], suspend: vi.fn(async () => {}) };
  const external = { hasActiveRuns: false, close: vi.fn(async () => {}), setStreamDeltaHandler: vi.fn() };
  const agent = new KuloEnvAgent({
    hubUrl: R1, spkiSHA256: PIN1, envId: ENV_ID, rootDir, heartbeatIdleMs: 0, heartbeatTimeoutMs: 0,
    browserService: browser as never, computerUseService: computer as never, externalAgentService: external as never, ...opts,
  });
  registerCleanup(() => agent.stop());
  return { agent, browser, computer, external };
}
async function startReady(opts: Partial<KuloEnvAgentOptions> = {}, ack?: Partial<HubReg>) {
  const f = agentFx(opts);
  const ready = f.agent.start();
  const s0 = await openAck(0, ack);
  await ready;
  return { ...f, s0 };
}

const mkT = (id = T42, patch: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `cmd-${id}`, title: `任务 ${id}`, goal: `目标 ${id}`, scope: "packages/hub", role: "coder",
  status: "ready", readOnly: false, envId: "local", workspaceDir: "/project", scratchDir: `/tmp/scratch/${id}`,
  workerConversationId: 200, runEpoch: 1, createdAt: 100, updatedAt: 100,
  originTopicId: "root", originConversationId: Number(ROOT_CONVERSATION_ID),
  ...(patch.projectId && { directoryId: patch.projectId, grantRevision: 1, workspaceDir: `/projects/${patch.projectId}` }),
  ...patch,
});
const mkS = (id: string, patch: Partial<SubagentRecord> = {}): SubagentRecord => ({
  id, name: `sub-${id}`, role: "scout", roleLabel: "侦察员", ticketId: "T-0001", parentConversationId: 200,
  conversationId: 300, readOnly: true, runs: 1, createdAt: 100, updatedAt: 100, state: "running", ...patch,
});
const mkP = (id: string): ProjectRecord => ({
  id, name: `项目 ${id}`, deviceId: "local", workspaceDir: `/projects/${id}`,
  directoryId: id, revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1,
});
const mkDiff = (added: string[], modified: string[]) => ({ added, modified, deleted: [] as string[], conflictFiles: [] as string[], unifiedPreview: "" });
const putT = (s: KuloDurableState, id: string, p: Partial<TicketRecord> = {}) => (s.tickets[id] = mkT(id, p));
const putS = (s: KuloDurableState, id: string, p: Partial<SubagentRecord> = {}) => (s.subagents![id] = mkS(id, p));
const wb = (s: KuloDurableState, p: KuloProjectsState | undefined, input: Parameters<typeof writeTaskBoardInTx>[3]) =>
  writeTaskBoardInTx(s, p, undefined, input, (t) => t);
function baseState() {
  const rc = Number(ROOT_CONVERSATION_ID);
  const defs: Array<[string, number, string, string?]> = [
    ["root", rc, "主对话"], ["topic-a", 11, "A"], ["topic-b", 12, "B"], ["topic-p1", 13, "P1", "p1"], ["topic-p2", 14, "P2", "p2"],
  ];
  const topics = Object.fromEntries(defs.map(([id, cid, title, pid]) => [id, { id, conversationId: cid, title, createdAt: 1, updatedAt: 1, ...(id === "root" ? { master: true } : {}), ...(pid ? { projectId: pid } : {}) }]));
  const state: KuloDurableState = {
    nextTicketNumber: 1, tickets: {}, commandIndex: {}, conversationToTicket: {}, subagents: {}, conversationToSubagent: {},
    topics, conversationToTopic: Object.fromEntries(defs.map(([id, cid]) => [String(cid), id])), slots: { holders: [] },
  };
  const projects: KuloProjectsState = { projects: { p1: mkP("p1"), p2: mkP("p2") }, commands: {}, bindings: {}, needsAuthorization: {}, cleanup: {}, errors: {}, cancellations: {} };
  return { state, projects, rc };
}
async function openWorkerHarness(exts: Extension[], ticketId: string, opts: {
  models?: ReturnType<typeof createScriptedModels>["models"]; tools?: ReturnType<typeof resolveSurfaceTools>; patch?: Partial<TicketRecord>;
} = {}) {
  const reg = createRegistry();
  for (const e of exts) reg.install(e);
  const harness = await Harness.open(new MemoryStorage(), { models: opts.models ?? createScriptedModels({ modelId: "m" }).models, registry: reg }, BG);
  registerCleanup(() => harness.close(BG));
  const conv = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "m" }, extensions: exts, ...(opts.tools ? { tools: opts.tools } : {}) } }, BG);
  await harness.commit(async (tx) => {
    const s = await tx.doc(KuloStateDoc);
    putT(s, ticketId, { status: "running", workerConversationId: Number(conv.id), ...opts.patch });
    s.conversationToTicket[String(conv.id)] = ticketId;
  }, BG);
  return { harness, conv };
}

beforeEach(() => {
  const dial = (url: string) => {
    const s = new MemSock(url);
    socks.push(s);
    return s;
  };
  plainDial.mockImplementation(dial);
  pinnedDial.mockImplementation(dial);
});
afterEach(() => {
  socks.length = 0;
  vi.resetAllMocks();
});

describe("multi-agent collaboration, task boards & read-only reviews", () => {
  it("tracks subagents, redacts/prunes summaries, clamps timeouts & drains timed-out writable chains", async () => {
    const { state } = baseState();
    const subs = state.subagents!;
    const agg = () => aggregateTicketSubagentSummaries(state).get("T-0001")!;
    putT(state, "T-0001", { status: "running" });
    const s1 = putS(state, "T-0001:S-01", { state: "queued", lastSummary: `k=SECRET_TOKEN ${"x".repeat(600)}` });
    const s2s = putS(state, "T-0001:S-02", { state: "waiting" });
    const b = agg();
    eq([b.running, b.total], [0, 2]);
    Object.assign(s1, { state: "running", updatedAt: 120 });
    const act = agg();
    eq([act.running, act.revision !== b.revision], [1, true]);
    const views = buildTicketSubagentViews(state, "T-0001", (v) => v.replaceAll("SECRET_TOKEN", "[REDACTED]"));
    eq([views[0]!.lastSummary!.includes("SECRET_TOKEN"), views[0]!.lastSummary!.length <= 400], [false, true]);
    state.tickets["T-0001"]!.status = "ready";
    settlePendingSubagentsInTx(state, "T-0001", 200);
    eq([s2s.state, agg().running], ["stopped", 0]);
    putT(state, "T-OLD", { status: "closed", updatedAt: 10 });
    putT(state, "T-NEW", { status: "closed", updatedAt: 50 });
    putS(state, "T-OLD:S-01", { ticketId: "T-OLD", conversationId: 301, updatedAt: 10, state: "ready" });
    putS(state, "T-NEW:S-01", { ticketId: "T-NEW", conversationId: 302, updatedAt: 50, state: "ready" });
    Object.assign(state.conversationToSubagent!, { 301: "T-OLD:S-01", 302: "T-NEW:S-01" });
    pruneClosedSubagentsInTx(state, 1);
    eq([subs["T-OLD:S-01"], state.conversationToSubagent!["301"], Boolean(subs["T-NEW:S-01"])], [undefined, undefined, true]);
    const asst = (id: number, text: string) => ({ kind: AssistantEntry.kind, id, model: [{ role: "assistant", content: [{ type: "text", text }] }] });
    const prev = [{ kind: UserEntry.kind, id: 4, model: [{ role: "user", content: "r2" }] }, asst(3, "OLD")];
    eq([extractCurrentTurnAssistantText(prev), extractCurrentTurnAssistantText([asst(5, "NEW"), ...prev])], ["", "NEW"]);

    const collabCalls: Array<{ requestId: string; agentId: string; mode?: string }> = [];
    let activeCollabTicket = mkT("T-0001", {
      role: "architect", status: "running", readOnly: false, collabDepth: 1, collabAncestors: ["architect"],
      externalExecution: { binding: { kind: "codex", envId: "local" }, workspaceMode: "staged", promptMode: "staged", allowSubagents: true, status: "running", runId: "run-1", startedAt: 100 },
    });
    const collabHandler = createExternalAgentToolHandler({
      read: async () => ({
        ticket: activeCollabTicket,
        role: makeRolePreset({ id: "architect", label: "Architect", allowSubagents: true }),
        maxSubagents: 4,
        children: {},
        memoryEnabled: false,
      }),
      agents: async () => [
        { id: "architect", label: "Architect", whenToUse: "Design", readOnly: false },
        { id: "scout", label: "Scout", whenToUse: "Inspect", readOnly: true },
      ],
      delegate: async () => ({}),
      collabCall: async (_scope, req) => {
        collabCalls.push({ requestId: req.requestId, agentId: req.agentId, mode: req.mode });
        return { taskId: "T-0002", state: "ready", summary: "ok" };
      },
      inspect: async () => ({}),
      report: async () => ({}),
      redact: (t) => t,
    });
    const callScope = { envId: "local", runId: "run-1", taskId: "T-0001", runEpoch: 1 };
    const okRes = await collabHandler({ ...callScope, name: "kulo_collab_call", args: { request_id: "c-1", agent_id: "scout", goal: "Check auth", mode: "sync_wait" } });
    eq([okRes, collabCalls], [{ taskId: "T-0002", state: "ready", summary: "ok" }, [{ requestId: "c-1", agentId: "scout", mode: "sync" }]]);
    await rejT(
      collabHandler({ ...callScope, name: "kulo_collab_call", args: { request_id: "c-2", agent_id: "architect", goal: "Loop" } }),
      /协作环路|cycle/i,
    );
    activeCollabTicket = mkT("T-0001", { ...activeCollabTicket, collabDepth: 2 });
    await rejT(
      collabHandler({ ...callScope, name: "kulo_collab_call", args: { request_id: "c-3", agent_id: "scout", goal: "Too deep" } }),
      /深度上限|depth/i,
    );
  });

  it("binds independent project boards to the original directory grant across searches, reads and recent work", () => {
    const { state, projects, rc } = baseState();
    const marker = "private-board-text";
    const write = { commandId: "old", conversationId: 13, boardTitle: marker, note: marker, now: 100 };
    const { board } = wb(state, projects, write);
    const p = projects.projects.p1!;
    const worker = putT(state, "T-worker", { projectId: p.id, boardId: board.id, originTopicId: "topic-p1", originConversationId: 13 });
    const context = () => workerBoardContext(state, projects, worker, t => t);
    expect(context()).toBeUndefined();
    state.boards![board.id]!.ticketIds.push(worker.id);
    expect(context()).toContain(marker);
    expect(workerBoardContext(state, projects, { ...worker, projectId: undefined }, t => t)).toBeUndefined();
    p.name = "renamed";
    p.revision++;
    const read = () => readTaskBoard(state, projects, undefined, 13, board.id, t => t);
    expect(read().title).toBe(marker);
    const denied = () => {
      expect(context()).toBeUndefined();
      expect(() => read()).toThrow(/无权访问/);
      expect(searchTaskBoards(state, projects, undefined, rc, marker)).toEqual([]);
      expect(buildRecentWorkSnapshot({ state, projects, conversationId: rc }).content).not.toContain(marker);
      expect(() => wb(state, projects, { ...write, boardId: board.id })).toThrow();
    };
    p.dataPolicy = "device_only";
    denied();
    delete p.dataPolicy;
    p.grantRevision++;
    worker.grantRevision = p.grantRevision;
    denied();
    const replacement = wb(state, projects, { ...write, commandId: "new", boardTitle: "new project", note: "new" }).board;
    expect(readTaskBoard(state, projects, undefined, 13, replacement.id, t => t).title).toBe("new project");
    delete state.boards![replacement.id]!.projectScope;
    expect(searchTaskBoards(state, projects, undefined, 13, "new project")).toEqual([]);
  });

  it("enforces Task Board idempotency, path separation, isolation, recent-work & review", async () => {
    const { state: st, projects: pr, rc } = baseState();
    const w = (commandId: string, conversationId: number, rest: Omit<Parameters<typeof writeTaskBoardInTx>[3], "commandId" | "conversationId">) =>
      wb(st, pr, { commandId, conversationId, ...rest });
    const sb = (cid: number, q: string) => searchTaskBoards(st, pr, undefined, cid, q);
    const t1 = putT(st, "T-0001", {
      projectId: "p1", workspaceStaging: { mode: "staged", stagedCwd: "/tmp/s1", stagedDiff: mkDiff(["src/new.ts"], ["src/a.ts"]) },
    });
    const w1 = w("bw-1", rc, { boardTitle: "架构改造", ticketId: "T-0001", kind: "decision", note: "草稿 ak_1234567890abcdefghijklmnop", now: 1000 });
    eq([w1.deduplicated, w1.board.id, w1.board.projectId, w1.board.entries[0]!.stagedPaths], [false, "B-0001", "p1", ["src/new.ts", "src/a.ts"]]);
    noHas(w1.board.entries[0]!.note, "ak_1234567890");
    eq(w("bw-1", rc, { boardId: "B-0001", note: "dup", now: 1001 }).deduplicated, true);
    t1.workspaceStaging!.appliedAt = 1500;
    w("bw-2", rc, { boardId: "B-0001", ticketId: "T-0001", kind: "correction", note: "已合入最终方案", supersedesSeq: 1, now: 2000 });
    const b1 = st.boards!["B-0001"]!;
    eq([b1.entries[1]!.mergedPaths, b1.entries[1]!.stagedPaths], [["src/new.ts", "src/a.ts"], undefined]);
    const bCtx = formatTaskBoardWorkerContext(b1)!;
    chk(bCtx, ["已合入最终方案"], ["草稿"]);
    const revH = "## Review Target";
    for (const p of [
      formatWorkerInitialPrompt(t1, { boardContext: bCtx, reviewContext: revH }),
      formatExternalAgentHandoffPrompt({ ticket: t1, workspaceMode: "read_only", boardContext: bCtx, reviewContext: revH, materialized: [] }),
    ]) chk(p, ["Verified Task Board Context (B-0001", revH]);

    const bId = w("ba", 11, { boardTitle: "HA 门磁", note: "调研", now: 100 }).board.id;
    eq([sb(12, "门磁").length, sb(rc, "门磁").length], [0, 1]);
    expect(() => readTaskBoard(st, pr, undefined, 12, bId, (t) => t)).toThrow(/无权访问/);
    st.topics!["topic-a"]!.projectId = "p1";
    eq(canAccessTaskBoard(st.boards![bId]!, resolveBoardCallerScope(st, pr, undefined, 11), st, pr), true);
    putT(st, "T-P1", { projectId: "p1", originTopicId: "topic-a", originConversationId: 11 });
    putT(st, "T-P2", { projectId: "p2", originTopicId: "topic-p2", originConversationId: 14 });
    w("lp1", 11, { boardId: bId, ticketId: "T-P1", note: "bind", now: 200 });
    eq(st.boards![bId]!.projectId, "p1");
    expect(() => w("cp2", rc, { boardId: bId, ticketId: "T-P2", note: "x", now: 300 })).toThrow(/不能挂载不同项目/);
    pr.projects.p1!.deletedAt = 400;
    eq(sb(rc, "门磁"), []);
    delete pr.projects.p1!.deletedAt;
    const setDoc: SettingsAssistantState = { conversationId: 999, topics: {} } as never;
    eq(searchTaskBoards(st, pr, setDoc, 999, "门磁"), []);
    noHas(buildRecentWorkSnapshot({ state: st, projects: pr, settings: setDoc, conversationId: 999 }).content, "Active Task Boards");

    const r = baseState();
    putT(r.state, "T-1", { status: "running", title: "工单1" });
    wb(r.state, r.projects, { commandId: "rw", conversationId: r.rc, boardTitle: "HA 告警", ticketId: "T-1", note: "ok", now: 500 });
    const sn1 = buildRecentWorkSnapshot({ state: r.state, projects: r.projects, conversationId: r.rc });
    chk(sn1.content, ["### Active Task Boards", "* B-0001 · HA 告警"]);
    eq(sn1.content.split("\n").filter((l) => l.startsWith("- ")).length, 1);
    r.state.boards!["B-0001"]!.updatedAt = 999_999;
    eq(buildRecentWorkSnapshot({ state: r.state, projects: r.projects, conversationId: r.rc }).revision, sn1.revision);
    const anc = resolveReplyTaskAnchor([
      { kind: UserEntry.kind, id: 10, model: [{ role: "user", content: "派单" }] },
      { kind: ToolResultEntry.kind, id: 11, model: [{ role: "toolResult", toolName: "kulo_dispatch", content: [{ type: "text", text: '{"ticket":{"id":"T-1"}}' }] }] },
      { kind: AssistantEntry.kind, id: 12, model: [{ role: "assistant", content: [{ type: "text", text: "已派" }] }] },
    ] as never, 12, r.state, r.projects, undefined, r.rc);
    eq(anc, '[Linked Task: T-1 | Board: B-0001 "HA 告警"]');

    putT(st, "T-RUN", { status: "running" });
    putT(st, "T-STOP", { status: "stopped" });
    putT(st, "T-RDY", {
      status: "ready", projectId: "p1", latestReport: { state: "ready", summary: "ok SECRET_VAL", at: 200 },
      workspaceStaging: { mode: "staged", stagedCwd: "/tmp/sr", stagedDiff: mkDiff([], ["src/app.ts"]) },
    });
    const valRev = (id: string) => validateReviewTargetTicket(st, pr, undefined, rc, id);
    for (const id of ["T-RUN", "T-STOP"]) expect(() => valRev(id)).toThrow(/只能评审已落定/);
    const pack = await collectReviewPackAssets({
      target: valRev("T-RDY"),
      inspectStagedDiff: async (_i, fp) => ({ ...mkDiff([], ["src/app.ts"]), diff: `--- a/${fp}\n+new SECRET_VAL` }),
      redact: (v) => v.replaceAll("SECRET_VAL", "[REDACTED]"),
    });
    const assetTxt = (n: string) => pack.assets.find((a) => a.name === n)!.bytes.toString("utf8");
    eq(pack.hasFullPatch, true);
    chk(assetTxt("summary.md"), [], ["SECRET_VAL"]);
    chk(assetTxt("changes.patch"), ["+new [REDACTED]"]);

    const { roles: mockRoles, externalClients: mockClients } = defaultMockRolesAndClients({ includeReadOnly: true });
    mockRoles.coder = { ...mockRoles.coder!, dispatchPolicy: undefined };
    mockRoles.scout = { ...mockRoles.scout!, dispatchPolicy: undefined };
    const hf = (await createHubFixture({
      prefix: "kulo-collab-", modelId: "gpt-4o", enableLocalEnv: true, fallback: textTurn("done"),
      config: { roles: mockRoles, externalClients: mockClients },
    })).hub;
    const reviewer = installMockExternalWorker(hf);
    await hf.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.nextTicketNumber = 2;
      putT(s, "T-0001", { status: "ready", connectionIds: ["conn-s"], latestReport: { state: "ready", summary: "done", at: 500 } });
    }, BG);
    const revCard = await hf.dispatchTicket({
      commandId: "rev-1", title: "复核", goal: "核查", scope: "packages/hub", role: "coder", reviewTicketId: "T-0001", originConversationId: rc,
    }, BG);
    const snap = (await hf.harness.snapshot(KuloStateDoc, BG))!;
    const rt = snap.tickets[revCard.id]!;
    eq([rt.readOnly, rt.reviewTicketId, rt.connectionIds, snap.boards![rt.boardId!]!.ticketIds], [true, "T-0001", undefined, ["T-0001", rt.id]]);
    await waitFor(() => [...reviewer.runs.values()].some((run) => run.taskId === rt.id));
    const prom = await hf.harness.commit(async (tx) => wb(await tx.doc(KuloStateDoc), undefined, { commandId: "dbw-1", conversationId: rc, boardId: rt.boardId!, ticketId: rt.id, kind: "verified", note: "复核通过", now: 900 }), BG);
    eq([prom.deduplicated, prom.board.entries[0]!.note], [false, "复核通过"]);
    const topA = await hf.createTopic("独立话题");
    await rejT(hf.closeTicket({ commandId: "cc", ticketId: "T-0001", kind: "obsolete", reason: "x", originConversationId: topA.conversationId }), /不能跨会话关闭/);
  });
});

describe("worker & subagent templates and Hindsight recall timeout", () => {
  it("keeps external prompt guarantees, capability fences, budgets/escapes & redacts cleanly", async () => {
    const roles = defaultRolePresets("en");
    const cuExec = async () => ({ tool: "browser" as const, action: "status", ok: true });
    const cuHandoff = async () => ({ requestId: "r1", expiresAt: Date.now() + 60_000 });
    const workerCaps = arbitrateCapabilities({
      scope: "worker_project",
      host: {
        memoryEnabled: true, allowCollab: true, browserEnabled: true, desktopEnabled: false,
        androidOnline: false, hasSkills: true, hasConnections: true,
      },
      promptCapabilities: { image: true },
    });
    expect(workerCaps.enabledMcpTools).toEqual(expect.arrayContaining([
      "kulo_task_context", "kulo_task_report", "kulo_memory_recall", "kulo_collab_call", "kulo_connections", "kulo_connection_use",
    ]));
    noTools: {
      for (const bad of ["kulo_desktop", "kulo_memory_ingest", "kulo_present", "kulo_dispatch"]) {
        expect(workerCaps.enabledMcpTools).not.toContain(bad);
      }
      break noTools;
    }
    const noCollabCaps = arbitrateCapabilities({
      scope: "worker_ephemeral",
      host: {
        memoryEnabled: false, allowCollab: false, browserEnabled: false, desktopEnabled: false,
        androidOnline: false, hasSkills: false, hasConnections: false,
      },
    });
    eq([noCollabCaps.suppressedReasons.kulo_collab_call, noCollabCaps.suppressedReasons.kulo_connections], ["collab_disabled", "no_connections"]);

    const mockTools = [KB, KH, "kulo_connections", KR].map((name) => ({ name, deferred: true })) as never;
    const baseSurf: Omit<ToolSurfaceRuntimeState, "audience" | "readOnly"> = {
      memoryEnabled: false, sharedMemoryEnabled: false, ttsEnabled: false, webSearchAvailable: false,
      customizationEnabled: false, deviceInviteAvailable: false, computerUseBrowserEnabled: true, computerUseDesktopEnabled: false, allowSubagents: true,
    };
    const hasPair = (audience: ToolSurfaceRuntimeState["audience"], readOnly: boolean) => {
      const ns = resolveSurfaceTools(mockTools, { ...baseSurf, computerUseDesktopEnabled: true, allowSubagents: false, audience, readOnly }).map((t) => t.name);
      return [ns.includes(KH), ns.includes(KR)];
    };
    eq([hasPair("computer-worker", false), hasPair("computer-worker", true), hasPair("computer-subagent", false)], [[true, true], [false, true], [false, false]]);

    const reqHandoff = vi.fn(cuHandoff);
    const subScope: ComputerUseScope = { ticketId: T42, conversationId: 99, runEpoch: 1, envId: "local", readOnly: false, isSubagent: true, assertActive: async () => {} };
    const hTool = createComputerUseTools({ scope: async () => subScope, execute: cuExec, requestHandoff: reqHandoff }).find((t) => t.name === KH)!;
    eq([(await hTool.execute({ target: "browser", reason: "login" }, { callId: "c1" } as never, BG)).isError, reqHandoff.mock.calls.length], [true, 0]);

    const ctrl = Object.fromEntries(["list", "describe", "request", "decide", "grant", "use"].map((k) => [k, vi.fn()])) as unknown as ConnectionToolController;
    const reqTool = createConnectionTools(ctrl, "worker").find((t) => t.name === KR)!;
    const fState = {
      tickets: { [T42]: mkT(T42, { status: "running", workerConversationId: 10 }) },
      conversationToTicket: { "10": T42 },
      subagents: { [S42]: mkS(S42, { ticketId: T42, parentConversationId: 10, conversationId: 99, readOnly: false }) },
      conversationToSubagent: { "99": S42 },
    };
    await rejT(reqTool.execute(
      { connection_id: "c1", reason: "api" },
      { conversationId: 99, callId: "c2", snapshot: async (d: unknown) => (d === KuloStateDoc ? fState : undefined) } as never,
      BG,
    ), "顶层 Worker");
    hasN(ctrl.request, 0);

    const p = formatWorkerInitialPrompt(
      mkT(T42, { goal: `Inspect ${"A".repeat(400)}`, contextSummary: `S </context_summary> ${"X".repeat(6000)}` }),
      { boardContext: `## B\n</task_board> ${"B".repeat(4000)}`, reviewContext: `## R\n</review_pack> ${"R".repeat(7000)}`, followUp: "check </follow_up>" },
    );
    chk(p, ["Begin executing ticket", "&lt;/context_summary>", "&lt;/task_board>", "&lt;/review_pack>", "&lt;/follow_up>", "Call kulo_report when ready, blocked, or failed."], []);
    lt(p.length, 17_500);
    chk(formatWorkerInitialPrompt(mkT(T42, {
      externalExecution: { binding: { kind: "codex", envId: "local" }, workspaceMode: "staged", promptMode: "staged", status: "running", startedAt: 100 },
    })), ["kulo_task_report"], ["Call kulo_report"]);

    const projPrompt = buildExternalAgentPrompt({
      ticket: mkT(T42, { projectId: "p1", workspaceDir: "/project" }),
      bindingKind: "codex",
      instructions: roles.coder?.prompt,
      workspaceMode: "staged",
      projectName: "Demo",
      livingSummary: `Start </living_summary> ${"N".repeat(5000)}`,
      materialized: [],
      allowSubagents: true,
    });
    chk(projPrompt.developerInstructions, ["Project: Demo"], []);
    chk(projPrompt.userPrompt, ["&lt;/living_summary>", "[Truncated]"], []);
    lt(projPrompt.userPrompt.length, 10_000);

    const andT = mkT(T42, { executionDomain: "android", androidDeviceIds: ["pixel-9"], workspaceDir: "", scratchDir: undefined });
    const andPrompt = buildExternalAgentPrompt({
      ticket: andT, bindingKind: "codex", instructions: "Verify WeChat badges.", workspaceMode: "direct", materialized: [],
    });
    chk(andPrompt.developerInstructions, ["Authorized Android Device(s)", "pixel-9", "Verify WeChat badges."], []);
    const roAndPrompt = buildExternalAgentPrompt({
      ticket: { ...andT, readOnly: true }, bindingKind: "codex", instructions: roles.scout?.prompt, workspaceMode: "read_only", materialized: [],
    });
    chk(roAndPrompt.developerInstructions, ["read-only"], ["kulo_collab_call"]);

    const crossDev = buildExternalAgentPrompt({
      ticket: mkT(T42, { senderSource: { deviceId: "mbp", name: "MacBook Pro" }, readOnly: true }),
      bindingKind: "codex", instructions: roles.scout?.prompt, workspaceMode: "read_only",
      materialized: [], localEnvId: "local", memoryEnabled: false, allowSubagents: false,
    });
    chk(crossDev.developerInstructions, ["Cross-Device Guard", "MacBook Pro", "Workspace Mode: read_only"], ["kulo_collab_call", "kulo_memory_recall"]);

    const sensT = mkT(T42, {
      title: "保存检查记录", goal: "检查项目。",
      assignment: "不能通过文件搜索获取其他账号的 SSH 权限；凭据由主模型分配。",
      senderSource: { deviceId: "l1", name: "MacBook" },
    });
    for (const preset of Object.values(roles)) {
      for (const mode of ["staged", "direct", "read_only"] as const) {
        const built = buildExternalAgentPrompt({
          ticket: sensT, bindingKind: "codex", instructions: preset.prompt, workspaceMode: mode,
          materialized: [], allowSubagents: preset.allowSubagents, memoryEnabled: true, hasConnections: true,
        });
        const ins = inspectSensitiveText(built.combinedPrompt);
        eq([ins.secrets, ins.customCredential], [[], undefined]);
      }
    }
  });

  it("persists Hindsight TIMEOUT receipt so same-epoch turns skip and next epoch recalls", async () => {
    let hits = 0;
    let hang = true;
    const srv = await createMockHttpServer(async (req) => {
      const tok = req.headers.authorization?.replace("Bearer ", "");
      const role = tok === RK ? "router" : tok === WK ? "worker" : "anonymous";
      const p = req.pathname;
      if (p === "/v1/kulo/access") {
        return { policyVersion: 1, role, banks: { private: { id: "private-bank", read: role === "router", write: role === "router" }, shared: { id: "shared-bank", read: true, write: role === "worker" } } };
      }
      if (p === "/v1/version") return { version: "1.3.1" };
      if (!p.includes("/shared-bank/") && role !== "router") return { status: 403, body: {} };
      if (p.endsWith("/documents")) return { items: [] };
      if (!p.endsWith("/memories/recall")) return { status: 404 };
      hits += 1;
      if (!hang) return { results: [{ id: "m2", document_id: "d2", text: "recovered memory", tags: ["project:p1"], type: "experience" }] };
      await new Promise<void>((resolve) => {
        const tm = setTimeout(resolve, 2_000);
        req.raw.on("close", () => {
          clearTimeout(tm);
          resolve();
        });
      });
      return { results: [{ id: "m1", text: "late" }] };
    });
    const config = makeHindsightConfig(srv.url, { routerApiKey: RK, workerApiKey: WK });
    const sc = createScriptedModels({ modelId: "m", fallback: [textTurn("t1"), textTurn("t2"), textTurn("e2")] });
    let harness!: Harness;
    const mem = createMemoryLifecycleExtension({ getHarness: () => harness, getMemoryConfig: () => config, recallTimeoutMs: 250 });
    const worker = defineExtension({ name: "test-worker-stub", tools: [] });
    const opened = await openWorkerHarness([worker, mem], "T-TIMEOUT", { models: sc.models, patch: { projectId: "p1", runEpoch: 1 } });
    harness = opened.harness;
    const { conv } = opened;
    const runTurn = async (content: string) => (await conv.submit({ type: "input", content }, BG)).wait(BG);
    const recall = async (ep: number) => (await harness.snapshot(MemoryLifecycleDoc, BG))?.recalls[`worker-start:${conv.id}:T-TIMEOUT:${ep}`];
    const t0 = Date.now();
    await runTurn("turn 1");
    eq([Date.now() - t0 < 2_000, hits], [true, 1]);
    mo(await recall(1), { text: "", error: "TIMEOUT" });
    hang = false;
    await runTurn("turn 2");
    eq([hits, (await conv.entries({}, 50, undefined, BG)).items.some((e) => e.kind === MemoryContextEntry.kind)], [1, false]);
    await harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets["T-TIMEOUT"]!.runEpoch = 2;
    }, BG);
    await runTurn("epoch 2");
    eq(hits, 2);
    has((await recall(2))?.text, "recovered memory");
  });
});

describe("env agent route transport & stream resume", () => {
  it("drains old route, resumes child, replays frames, handles primary switch & Hub restart", async () => {
    const [onHubRegistration, onClusterTopology] = [vi.fn(), vi.fn()];
    let mobilePin: string | undefined = PIN1;
    const hubEndpoints = [{ route: "public" as const, origin: "https://direct.example.test" }];
    const { agent, browser, computer, external, s0 } = await startReady(
      { selectTransport: vi.fn(async () => T1), onHubRegistration, onClusterTopology, mobileSpkiSHA256: PIN2, getMobileSpkiSHA256: () => mobilePin },
      { hubId: "hub", hubSpkiSHA256: PIN1, hubEndpoints, cluster: CLUSTER },
    );
    eq([s0.reg().mobileSpkiSHA256, agent.hasActiveExecution], [PIN1, false]);
    expect(pinnedDial).toHaveBeenCalledWith(R1, oc({ expectedSpkiSHA256: PIN1 }));
    expect(onHubRegistration).toHaveBeenCalledWith({ hubId: "hub", hubSpkiSHA256: PIN1, hubEndpoints });
    expect(onClusterTopology).toHaveBeenCalledWith(CLUSTER);
    external.hasActiveRuns = true;
    eq(agent.hasActiveExecution, true);
    external.hasActiveRuns = false;
    openStream(s0);
    s0.sendChunk(1, "before");
    await waitFor(() => s0.chunks().length === 1);
    const frame = s0.chunks()[0]!;
    const pid = frame.payload.toString().split("|")[0]!;
    eq(frame.payload.toString(), `${pid}|before`);
    s0.autoClose = false;
    mobilePin = undefined;
    agent.reconnectTransport(R2, PIN2);
    eq([s0.requestedClose, socks.length, agent.registered, agent.hasActiveExecution], [1012, 1, false, true]);
    s0.ack({ hubId: "obsolete" });
    s0.receive({ type: "hub.close_stream", streamId: 7 });
    s0.receive({ type: "hub.cluster_topology", topology: { ...CLUSTER, epoch: 2 } });
    eq(nCalls(onHubRegistration, onClusterTopology), [1, 1]);
    s0.finishClose(1012);
    const s1 = await sockAt(1);
    s1.open();
    expect(pinnedDial).toHaveBeenLastCalledWith(R2, oc({ expectedSpkiSHA256: PIN2 }));
    mo(s1.reg(), { hubInstanceId: "process-one", activeStreams: [{ streamId: 7, rxSeq: 1 }] });
    eq("mobileSpkiSHA256" in s1.reg(), false);
    s1.ack({ resumedStreams: [{ streamId: 7, rxSeq: 0 }] });
    eq(s1.chunks(), [frame]);
    s1.sendChunk(1, "dup");
    s1.sendChunk(2, "after");
    await waitFor(() => s1.chunks().length === 2);
    eq(s1.chunks()[1]!.payload.toString(), `${pid}|after`);
    s1.receive({ type: "hub.cluster_topology", topology: { ...CLUSTER, epoch: 2 } });
    expect(onClusterTopology).toHaveBeenLastCalledWith({ ...CLUSTER, epoch: 2 });
    eq(nCalls(browser.suspend, computer.suspend, external.close), [0, 0, 0]);

    const f2 = await startReady();
    f2.s0.autoClose = false;
    f2.agent.reconnectTransport(R2, PIN2);
    f2.agent.reconnectTransport(RL);
    const f2s = await sockAt(1);
    eq([f2.s0.terminated, f2s.url, socks.length], [true, RL, 2]);

    const f3 = await startReady();
    openStream(f3.s0);
    f3.agent.switchHub(R1, PIN1);
    eq(f3.s0.requestedClose, undefined);
    f3.agent.switchHub(R1, PIN1, true);
    const sw = await sockAt(1);
    sw.open();
    eq([f3.s0.requestedClose, f3.agent.hasActiveExecution, "hubInstanceId" in sw.reg(), ...nCalls(f3.browser.suspend, f3.computer.suspend)], [1000, false, false, 1, 1]);

    const f4 = await startReady();
    openStream(f4.s0);
    f4.s0.sendChunk(1, "run");
    await waitFor(() => f4.s0.chunks().length === 1);
    f4.agent.reconnectTransport(R2, PIN1);
    const rep = await openAck(1, { hubInstanceId: "restarted" });
    await waitFor(() => !f4.agent.hasActiveExecution);
    eq([rep.chunks().length, ...nCalls(f4.browser.suspend)], [0, 1]);
  });

  it("handles route selection abort/wake, upgrade errors, obsolete callbacks & dialer cleanup", async () => {
    const onFail = vi.fn();
    const selD = createDeferred<AgentTransportTarget>();
    const sel = vi.fn<(s: AbortSignal) => Promise<AgentTransportTarget>>()
      .mockRejectedValueOnce(new Error("all failed")).mockResolvedValueOnce(T2).mockImplementationOnce(() => selD.promise);
    const { agent: a1 } = agentFx({ selectTransport: sel, onTransportFailure: onFail, mobileSpkiSHA256: PIN1 });
    const r1 = a1.start();
    await waitCalls(sel, 1);
    eq([socks.length, onFail.mock.calls.length], [0, 0]);
    a1.probeConnection();
    const s0 = await openAck(0);
    await r1;
    s0.finishClose(1006);
    eq([onFail.mock.calls.length, onFail.mock.calls[0]], [1, [R2]]);
    a1.probeConnection();
    await waitCalls(sel, 3);
    a1.reconnectTransport(RL);
    const s1 = await sockAt(1);
    eq(sel.mock.calls[2]![0].aborted, true);
    selD.resolve(T1);
    await Promise.resolve();
    s1.open();
    eq([plainDial.mock.calls.at(-1)?.[0], s1.reg().hubInstanceId, socks.length], [RL, "process-one", 2]);

    const onFail2 = vi.fn();
    const { agent: a2 } = agentFx({ onTransportFailure: onFail2 });
    const r2 = a2.start();
    const den = await sockAt(0);
    den.emit("error", new Error("502"));
    den.finishClose(1006);
    eq([onFail2.mock.calls.length, onFail2.mock.calls[0]], [1, [R1]]);
    a2.reconnectTransport(R2, PIN2);
    const sup = await sockAt(1);
    a2.reconnectTransport(RL);
    eq(sup.terminated, true);
    const cur = await openAck(2);
    await r2;
    cur.autoClose = false;
    const stopP = a2.stop();
    cur.finishClose(1006);
    await stopP;
    hasN(onFail2, 1);

    const stopD = createDeferred<AgentTransportTarget>();
    const selStop = vi.fn(() => stopD.promise);
    const { agent: a3 } = agentFx({ selectTransport: selStop });
    const r3 = a3.start().catch((e: Error) => e);
    await waitCalls(selStop, 1);
    await a3.stop();
    eq(selStop.mock.calls[0]![0].aborted, true);
    stopD.resolve(T2);
    expect(await r3).toBeInstanceOf(Error);
    a3.probeConnection();
    eq(socks, []);

    const failD = createDeferred<AgentTransportTarget>();
    const selW = vi.fn<(s: AbortSignal) => Promise<AgentTransportTarget>>().mockImplementationOnce(() => failD.promise).mockResolvedValueOnce(T2);
    const { agent: a4 } = agentFx({ selectTransport: selW, reconnect: false });
    const r4 = a4.start();
    await waitCalls(selW, 1);
    failD.reject(new Error("net changed"));
    a4.probeConnection();
    const sw = await openAck(0);
    await r4;
    eq([selW.mock.calls[0]![0].aborted, sw.url, socks.length], [true, R2, 1]);

    socks.length = 0;
    const dialer = new AgentTransportDialer(T2);
    const oldS = new MemSock(R1);
    oldS.open();
    oldS.autoClose = false;
    const err = new Error("cleanup failed");
    dialer.retire(oldS as unknown as WebSocket, true, Promise.reject(err));
    const [conn, failCb] = [vi.fn(), vi.fn()];
    const att = dialer.dial(T2, 500, conn, failCb);
    await new Promise<void>((r) => setImmediate(r));
    hasN(failCb, 0);
    oldS.finishClose(1000);
    await att;
    eq([failCb.mock.calls, conn.mock.calls.length, socks.length], [[[err]], 0, 0]);

    const [onTopo, onReg] = [vi.fn(), vi.fn()];
    const { agent: a5 } = agentFx({ onHubRegistration: onReg, onClusterTopology: onTopo });
    onReg.mockImplementationOnce(() => a5.reconnectTransport(R2, PIN2));
    let fin = false;
    const r5 = a5.start().then(() => void (fin = true));
    await openAck(0, { hubId: "same", cluster: { ...CLUSTER, hubId: "same", updatedAt: 0 } });
    const p1 = await sockAt(1);
    eq([fin, onTopo.mock.calls.length], [false, 0]);
    p1.open();
    p1.ack();
    await r5;
    eq(fin, true);
  });
});
