import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import {
  AssistantEntry, Harness, MemoryStorage, ROOT_CONVERSATION_ID, ToolResultEntry, UserEntry, createRegistry,
} from "@earendil-works/pi-durable";
import {
  decodeSequencedStreamChunk, defaultRolePresets, encodeSequencedStreamChunk, inspectSensitiveText,
  type EnvToHubControlMessage, type HindsightMemoryConfig, type HubToEnvControlMessage,
  type ProjectRecord, type RolePreset, type SubagentRecord, type TicketRecord,
} from "@kulo/protocol";
import { KuloEnvAgent, type KuloEnvAgentOptions } from "../packages/env/src/agent.js";
import { AgentTransportDialer, type AgentTransportTarget } from "../packages/env/src/agent-transport.js";
import {
  KuloStateDoc, KuloSubagentRunner, aggregateTicketSubagentSummaries, buildRecentWorkSnapshot,
  buildTicketSubagentViews, canAccessTaskBoard, clampSubagentTimeoutSeconds, collectReviewPackAssets,
  extractCurrentTurnAssistantText, formatTaskBoardWorkerContext, pruneClosedSubagentsInTx,
  readTaskBoard, resolveBoardCallerScope, resolveReplyTaskAnchor, searchTaskBoards,
  settlePendingSubagentsInTx, validateReviewTargetTicket, writeTaskBoardInTx, type KuloDurableState,
} from "../packages/hub/src/index.js";
import { createMemoryLifecycleExtension, MemoryContextEntry, MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import { KuloProjectsDoc, type KuloProjectsState } from "../packages/hub/src/projects.js";
import {
  composeSubagentInstructions, composeWorkerInstructions, createWorkerSections,
  formatExternalAgentHandoffPrompt, formatWorkerInitialPrompt,
} from "../packages/hub/src/prompts/worker.js";
import type { SettingsAssistantState } from "../packages/hub/src/settings-doc.js";
import { resolveSurfaceTools, type ToolSurfaceRuntimeState } from "../packages/hub/src/tool-surface.js";
import { createComputerUseTools, type ComputerUseScope } from "../packages/hub/src/tools-computer-use.js";
import { createConnectionTools, type ConnectionToolController } from "../packages/hub/src/tools-connections.js";
import { createWorkerExtension } from "../packages/hub/src/tools-worker.js";
import { createHubFixture, createScriptedModels, textTurn } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";

const { plainDial, pinnedDial } = vi.hoisted(() => ({ plainDial: vi.fn(), pinnedDial: vi.fn() }));
vi.mock("ws", async (o) => ({
  ...await o<typeof import("ws")>(),
  default: class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url: string) { return plainDial(url); }
  },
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
const ENV_ID = "env-one";
const RK = "memory-router-test-00000000000000001";
const WK = "memory-worker-test-00000000000000001";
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
async function openAck(i: number, ack?: Partial<HubReg>) {
  const s = await sockAt(i);
  s.open();
  s.ack(ack);
  return s;
}
function agentFixture(opts: Partial<KuloEnvAgentOptions> = {}) {
  socks.length = 0;
  const rootDir = useTempDir("kulo-route-");
  const browser = { rootDir: `${rootDir}/b`, available: false, suspend: vi.fn(async () => {}) };
  const computer = { rootDir: `${rootDir}/c`, capabilities: () => [], suspend: vi.fn(async () => {}) };
  const external = { hasActiveRuns: false, close: vi.fn(async () => {}) };
  const agent = new KuloEnvAgent({
    hubUrl: R1, spkiSHA256: PIN1, envId: ENV_ID, rootDir, heartbeatIdleMs: 0, heartbeatTimeoutMs: 0,
    browserService: browser as unknown as KuloEnvAgentOptions["browserService"],
    computerUseService: computer as unknown as KuloEnvAgentOptions["computerUseService"],
    externalAgentService: external as unknown as KuloEnvAgentOptions["externalAgentService"], ...opts,
  });
  registerCleanup(() => agent.stop());
  return { agent, browser, computer, external };
}
async function startReady(opts: Partial<KuloEnvAgentOptions> = {}, ack?: Partial<HubReg>) {
  const f = agentFixture(opts);
  const ready = f.agent.start();
  const s0 = await openAck(0, ack);
  await ready;
  return { ...f, s0 };
}

const mkTicket = (id = "T-0042", patch: Partial<TicketRecord> = {}): TicketRecord => ({
  id, commandId: `cmd-${id}`, title: `任务 ${id}`, goal: `目标 ${id}`, scope: "packages/hub", role: "coder",
  status: "ready", readOnly: false, envId: "local", workspaceDir: "/project", scratchDir: `/tmp/scratch/${id}`,
  workerConversationId: 200, runEpoch: 1, createdAt: 100, updatedAt: 100,
  originTopicId: "root", originConversationId: Number(ROOT_CONVERSATION_ID), ...patch,
});
const mkSub = (id: string, patch: Partial<SubagentRecord> = {}): SubagentRecord => ({
  id, name: `sub-${id}`, role: "scout", roleLabel: "侦察员", ticketId: "T-0001", parentConversationId: 200,
  conversationId: 300, readOnly: true, runs: 1, createdAt: 100, updatedAt: 100, state: "running", ...patch,
});
const mkProj = (id: string): ProjectRecord => ({
  id, name: `项目 ${id}`, deviceId: "local", workspaceDir: `/projects/${id}`,
  directoryId: id, revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1,
});
function baseState() {
  const rc = Number(ROOT_CONVERSATION_ID);
  const tDefs: Array<[string, number, string, string?]> = [
    ["root", rc, "主对话"], ["topic-a", 11, "A"], ["topic-b", 12, "B"], ["topic-p1", 13, "P1", "p1"], ["topic-p2", 14, "P2", "p2"],
  ];
  const topics: KuloDurableState["topics"] = {};
  const conversationToTopic: Record<string, string> = {};
  for (const [id, cid, title, projectId] of tDefs) {
    topics[id] = { id, conversationId: cid, title, createdAt: 1, updatedAt: 1, ...(id === "root" ? { master: true } : {}), ...(projectId ? { projectId } : {}) };
    conversationToTopic[String(cid)] = id;
  }
  const state: KuloDurableState = {
    nextTicketNumber: 1, tickets: {}, commandIndex: {}, conversationToTicket: {},
    subagents: {}, conversationToSubagent: {}, topics, conversationToTopic, slots: { holders: [] },
  };
  const projects: KuloProjectsState = {
    projects: { p1: mkProj("p1"), p2: mkProj("p2") },
    commands: {}, bindings: {}, needsAuthorization: {}, cleanup: {}, errors: {}, cancellations: {},
  };
  return { state, projects, rc };
}
const wb = (s: KuloDurableState, p: KuloProjectsState | undefined, input: Parameters<typeof writeTaskBoardInTx>[3]) =>
  writeTaskBoardInTx(s, p, undefined, input, (t) => t);
function chk(txt: string, has: string[], no: string[] = []) {
  for (const x of has) expect(txt).toContain(x);
  for (const x of no) expect(txt).not.toContain(x);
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
    state.tickets["T-0001"] = mkTicket("T-0001", { status: "running" });
    state.subagents!["T-0001:S-01"] = mkSub("T-0001:S-01", { state: "queued", lastSummary: `k=SECRET_TOKEN ${"x".repeat(600)}` });
    state.subagents!["T-0001:S-02"] = mkSub("T-0001:S-02", { state: "waiting" });
    const b = aggregateTicketSubagentSummaries(state).get("T-0001")!;
    expect([b.running, b.total]).toEqual([0, 2]);
    state.subagents!["T-0001:S-01"]!.state = "running";
    state.subagents!["T-0001:S-01"]!.updatedAt = 120;
    const act = aggregateTicketSubagentSummaries(state).get("T-0001")!;
    expect([act.running, act.revision !== b.revision]).toEqual([1, true]);

    const views = buildTicketSubagentViews(state, "T-0001", (v) => v.replaceAll("SECRET_TOKEN", "[REDACTED]"));
    expect(views[0]!.lastSummary).not.toContain("SECRET_TOKEN");
    expect(views[0]!.lastSummary!.length).toBeLessThanOrEqual(400);

    state.tickets["T-0001"]!.status = "ready";
    settlePendingSubagentsInTx(state, "T-0001", 200);
    expect([state.subagents!["T-0001:S-02"]!.state, aggregateTicketSubagentSummaries(state).get("T-0001")!.running]).toEqual(["stopped", 0]);

    state.tickets["T-OLD"] = mkTicket("T-OLD", { status: "closed", updatedAt: 10 });
    state.tickets["T-NEW"] = mkTicket("T-NEW", { status: "closed", updatedAt: 50 });
    state.subagents!["T-OLD:S-01"] = mkSub("T-OLD:S-01", { ticketId: "T-OLD", conversationId: 301, updatedAt: 10, state: "ready" });
    state.subagents!["T-NEW:S-01"] = mkSub("T-NEW:S-01", { ticketId: "T-NEW", conversationId: 302, updatedAt: 50, state: "ready" });
    state.conversationToSubagent!["301"] = "T-OLD:S-01";
    state.conversationToSubagent!["302"] = "T-NEW:S-01";
    pruneClosedSubagentsInTx(state, 1);
    expect([state.subagents!["T-OLD:S-01"], state.conversationToSubagent!["301"]]).toEqual([undefined, undefined]);
    expect(state.subagents!["T-NEW:S-01"]).toBeDefined();

    expect([
      clampSubagentTimeoutSeconds(undefined, true), clampSubagentTimeoutSeconds(undefined, false),
      clampSubagentTimeoutSeconds(5, true), clampSubagentTimeoutSeconds(9999, false),
    ]).toEqual([180, 300, 30, 900]);
    const prev = [
      { kind: UserEntry.kind, id: 4, model: [{ role: "user", content: "r2" }] },
      { kind: AssistantEntry.kind, id: 3, model: [{ role: "assistant", content: [{ type: "text", text: "OLD" }] }] },
    ];
    expect(extractCurrentTurnAssistantText(prev)).toBe("");
    const newer = { kind: AssistantEntry.kind, id: 5, model: [{ role: "assistant", content: [{ type: "text", text: "NEW" }] }] };
    expect(extractCurrentTurnAssistantText([newer, ...prev])).toBe("NEW");

    const s2 = baseState().state;
    s2.tickets["T-0001"] = mkTicket("T-0001", { status: "running", role: "architect", workerConversationId: 200, scratchDir: undefined });
    s2.conversationToTicket["200"] = "T-0001";
    s2.slots.holders = ["T-0001"];
    let cid = 400;
    const aborted: number[] = [];
    const runner = new KuloSubagentRunner({
      harness: {
        snapshot: async () => structuredClone(s2),
        commit: async (fn: (tx: { doc: () => Promise<KuloDurableState> }) => Promise<unknown>) => fn({ doc: async () => s2 }),
        conversation: async () => undefined,
        observeConversation: async () => ({ detach() {} }),
        createConversation: async () => {
          const id = cid++;
          return {
            id, submit: async () => ({ wait: () => new Promise(() => {}) }),
            abort: async () => void aborted.push(id), waitForIdle: async () => {}, entries: async () => ({ items: [] }),
          };
        },
      } as never,
      envManager: { createWorkerExecutionEnv: () => ({}), releaseWorkerExecutionEnv: async () => ({ cleanupPending: false }) } as never,
      isClosed: () => false, getMaxSubagentsPerTicket: () => 4, getDefaultTimeoutOverrideMs: () => 40,
      getRoles: () => ({
        architect: { id: "architect", label: "A", whenToUse: "", prompt: "", allowSubagents: true, enabled: true },
        coder: { id: "coder", label: "C", whenToUse: "", prompt: "", readOnly: false, enabled: true },
      }),
      resolveSubagentAgent: () => ({ model: { id: "m", provider: "p" } as never, thinkingLevel: "low" }),
      buildSubagentTools: () => ({ extensions: [], tools: [] }), syncSubagentConversation: async () => {}, touchParentActivity: () => {},
    });
    const out = await runner.runSubagents({
      callerConversationId: 200, tasks: [{ name: "c1", role: "coder", goal: "a" }, { name: "c2", role: "coder", goal: "b" }],
    }, BG);
    expect([out[0]!.status, out[1]!.status, aborted.includes(400)]).toEqual(["timeout", "error", true]);
    expect([s2.subagents!["T-0001:S-01"]!.state, s2.subagents!["T-0001:S-02"]!.state]).toEqual(["failed", "stopped"]);
    expect([out[0]!.summary, out[1]!.summary]).toEqual([expect.stringContaining("[PARTIAL WRITE WARNING]"), expect.stringContaining("Skipped")]);
  });

  it("enforces Task Board idempotency, path separation, isolation, recent-work & review materialization", async () => {
    const { state: st, projects: pr, rc } = baseState();
    const w = (inp: Parameters<typeof writeTaskBoardInTx>[3]) => wb(st, pr, inp);
    const sb = (cid: number, q: string) => searchTaskBoards(st, pr, undefined, cid, q);
    st.tickets["T-0001"] = mkTicket("T-0001", {
      projectId: "p1",
      workspaceStaging: {
        mode: "staged", stagedCwd: "/tmp/s1",
        stagedDiff: { added: ["src/new.ts"], modified: ["src/a.ts"], deleted: [], conflictFiles: [], unifiedPreview: "" },
      },
    });
    const w1 = w({
      commandId: "bw-1", conversationId: rc, boardTitle: "架构改造", ticketId: "T-0001",
      kind: "decision", note: "草稿 ak_1234567890abcdefghijklmnop", now: 1000,
    });
    expect([w1.deduplicated, w1.board.id, w1.board.projectId]).toEqual([false, "B-0001", "p1"]);
    expect(w1.board.entries[0]!.note).not.toContain("ak_1234567890");
    expect(w1.board.entries[0]!.stagedPaths).toEqual(["src/new.ts", "src/a.ts"]);
    expect(w({ commandId: "bw-1", conversationId: rc, boardId: "B-0001", note: "dup", now: 1001 }).deduplicated).toBe(true);

    st.tickets["T-0001"]!.workspaceStaging!.appliedAt = 1500;
    w({ commandId: "bw-2", conversationId: rc, boardId: "B-0001", ticketId: "T-0001", kind: "correction", note: "已合入最终方案", supersedesSeq: 1, now: 2000 });
    const b1 = st.boards!["B-0001"]!;
    expect([b1.entries[1]!.mergedPaths, b1.entries[1]!.stagedPaths]).toEqual([["src/new.ts", "src/a.ts"], undefined]);
    const bCtx = formatTaskBoardWorkerContext(b1)!;
    chk(bCtx, ["已合入最终方案"], ["草稿"]);
    const pIn = formatWorkerInitialPrompt(st.tickets["T-0001"]!, { boardContext: bCtx, reviewContext: "## Review Target" });
    const pExt = formatExternalAgentHandoffPrompt({
      ticket: st.tickets["T-0001"]!, workspaceMode: "read_only", boardContext: bCtx, reviewContext: "## Review Target", materialized: [],
    });
    for (const p of [pIn, pExt]) chk(p, ["Verified Task Board Context (B-0001", "## Review Target"]);

    const bId = w({ commandId: "ba", conversationId: 11, boardTitle: "HA 门磁", note: "调研", now: 100 }).board.id;
    expect([sb(12, "门磁").length, sb(rc, "门磁").length]).toEqual([0, 1]);
    expect(() => readTaskBoard(st, pr, undefined, 12, bId, (t) => t)).toThrow(/无权访问/);
    st.topics!["topic-a"]!.projectId = "p1";
    expect(canAccessTaskBoard(st.boards![bId]!, resolveBoardCallerScope(st, pr, undefined, 11), st, pr)).toBe(true);
    st.tickets["T-P1"] = mkTicket("T-P1", { projectId: "p1", originTopicId: "topic-a", originConversationId: 11 });
    st.tickets["T-P2"] = mkTicket("T-P2", { projectId: "p2", originTopicId: "topic-p2", originConversationId: 14 });
    w({ commandId: "lp1", conversationId: 11, boardId: bId, ticketId: "T-P1", note: "bind", now: 200 });
    expect(st.boards![bId]!.projectId).toBe("p1");
    expect(() => w({ commandId: "cp2", conversationId: rc, boardId: bId, ticketId: "T-P2", note: "x", now: 300 })).toThrow(/不能挂载不同项目/);
    pr.projects.p1!.deletedAt = 400;
    expect(sb(rc, "门磁")).toHaveLength(0);
    delete pr.projects.p1!.deletedAt;

    const setDoc: SettingsAssistantState = { conversationId: 999, topics: {} } as never;
    expect(searchTaskBoards(st, pr, setDoc, 999, "门磁")).toHaveLength(0);
    expect(buildRecentWorkSnapshot({ state: st, projects: pr, settings: setDoc, conversationId: 999 }).content).not.toContain("Active Task Boards");

    const r = baseState();
    r.state.tickets["T-1"] = mkTicket("T-1", { status: "running", title: "工单1" });
    wb(r.state, r.projects, { commandId: "rw", conversationId: r.rc, boardTitle: "HA 告警", ticketId: "T-1", note: "ok", now: 500 });
    const sn1 = buildRecentWorkSnapshot({ state: r.state, projects: r.projects, conversationId: r.rc });
    chk(sn1.content, ["### Active Task Boards", "* B-0001 · HA 告警"]);
    expect(sn1.content.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1);
    r.state.boards!["B-0001"]!.updatedAt = 999_999;
    expect(buildRecentWorkSnapshot({ state: r.state, projects: r.projects, conversationId: r.rc }).revision).toBe(sn1.revision);
    const dispRes = JSON.stringify({ ticket: { id: "T-1" } });
    const anc = resolveReplyTaskAnchor([
      { kind: UserEntry.kind, id: 10, model: [{ role: "user", content: "派单" }] },
      { kind: ToolResultEntry.kind, id: 11, model: [{ role: "toolResult", toolName: "kulo_dispatch", content: [{ type: "text", text: dispRes }] }] },
      { kind: AssistantEntry.kind, id: 12, model: [{ role: "assistant", content: [{ type: "text", text: "已派" }] }] },
    ] as never, 12, r.state, r.projects, undefined, r.rc);
    expect(anc).toBe('[Linked Task: T-1 | Board: B-0001 "HA 告警"]');

    st.tickets["T-RUN"] = mkTicket("T-RUN", { status: "running" });
    st.tickets["T-STOP"] = mkTicket("T-STOP", { status: "stopped" });
    st.tickets["T-RDY"] = mkTicket("T-RDY", {
      status: "ready", projectId: "p1", latestReport: { state: "ready", summary: "ok SECRET_VAL", at: 200 },
      workspaceStaging: { mode: "staged", stagedCwd: "/tmp/sr", stagedDiff: { added: [], modified: ["src/app.ts"], deleted: [], conflictFiles: [], unifiedPreview: "" } },
    });
    expect(() => validateReviewTargetTicket(st, pr, undefined, rc, "T-RUN")).toThrow(/只能评审已落定/);
    expect(() => validateReviewTargetTicket(st, pr, undefined, rc, "T-STOP")).toThrow(/只能评审已落定/);
    const valid = validateReviewTargetTicket(st, pr, undefined, rc, "T-RDY");
    const pack = await collectReviewPackAssets({
      target: valid,
      inspectStagedDiff: async (_i, fp) => ({ added: [], modified: ["src/app.ts"], deleted: [], conflictFiles: [], unifiedPreview: "", diff: `--- a/${fp}\n+new SECRET_VAL` }),
      redact: (v) => v.replaceAll("SECRET_VAL", "[REDACTED]"),
    });
    expect(pack.hasFullPatch).toBe(true);
    expect(pack.assets.find((a) => a.name === "summary.md")!.bytes.toString("utf8")).not.toContain("SECRET_VAL");
    expect(pack.assets.find((a) => a.name === "changes.patch")!.bytes.toString("utf8")).toContain("+new [REDACTED]");

    const hf = await createHubFixture({ prefix: "kulo-collab-", modelId: "gpt-4o", enableLocalEnv: true, fallback: textTurn("done") });
    await hf.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.nextTicketNumber = 2;
      s.tickets["T-0001"] = mkTicket("T-0001", { status: "ready", connectionIds: ["conn-s"], latestReport: { state: "ready", summary: "done", at: 500 } });
    }, BG);
    const revCard = await hf.hub.dispatchTicket({
      commandId: "rev-1", title: "复核", goal: "核查", scope: "packages/hub", role: "coder", reviewTicketId: "T-0001", originConversationId: rc,
    }, BG);
    const snap = await hf.hub.harness.snapshot(KuloStateDoc, BG);
    const rt = snap!.tickets[revCard.id]!;
    expect([rt.readOnly, rt.reviewTicketId, rt.connectionIds]).toEqual([true, "T-0001", undefined]);
    expect(snap!.boards![rt.boardId!]!.ticketIds).toEqual(["T-0001", rt.id]);
    const prom = await hf.hub.harness.commit(
      async (tx) => wb(await tx.doc(KuloStateDoc), undefined, { commandId: "dbw-1", conversationId: rc, boardId: rt.boardId!, ticketId: rt.id, kind: "verified", note: "复核通过", now: 900 }),
      BG,
    );
    expect([prom.deduplicated, prom.board.entries[0]!.note]).toEqual([false, "复核通过"]);
    const topA = await hf.hub.createTopic("独立话题");
    await expect(hf.hub.closeTicket({ commandId: "cc", ticketId: "T-0001", kind: "obsolete", reason: "x", originConversationId: topA.conversationId }))
      .rejects.toThrow(/不能跨会话关闭/);
  });
});

describe("worker & subagent template alignment and Hindsight recall timeout", () => {
  it("keeps mandate byte-identical, enforces subagent fences, budgets/escapes prompts & avoids false positives", async () => {
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "openai", models: [{ id: "m" }] }).provider);
    const workerExt = createWorkerExtension({
      getIdentityDir: () => "/nonexistent", getMemoryConfig: () => ({ enabled: false }) as never, getRoles: () => defaultRolePresets("en"),
      computerUse: {
        scope: async () => ({ ticketId: "T-0042", conversationId: 1, runEpoch: 1, envId: "local", readOnly: false, assertActive: async () => {} }),
        execute: async () => ({ tool: "browser", action: "status", ok: true }),
        requestHandoff: async () => ({ requestId: "r1", expiresAt: Date.now() + 60_000 }),
      },
      hostActions: { inspect: async () => ({}), run: async () => ({}), decide: async () => ({}) },
    });
    const reg = createRegistry();
    reg.install(workerExt);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: reg }, BG);
    registerCleanup(() => harness.close(BG));
    const baseSurf: Omit<ToolSurfaceRuntimeState, "audience" | "readOnly"> = {
      memoryEnabled: false, sharedMemoryEnabled: false, ttsEnabled: false, webSearchAvailable: false,
      customizationEnabled: false, deviceInviteAvailable: false, computerUseBrowserEnabled: true,
      computerUseDesktopEnabled: false, allowSubagents: true,
    };
    const surfTools = resolveSurfaceTools(workerExt.tools ?? [], { ...baseSurf, audience: "computer-worker", readOnly: false });
    const conv = await harness.createConversation({
      ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "m" }, extensions: [workerExt], tools: surfTools },
    }, BG);
    await harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.tickets["T-0042"] = mkTicket("T-0042", { status: "running", workerConversationId: Number(conv.id) });
      s.conversationToTicket[String(conv.id)] = "T-0042";
    }, BG);
    const render = async () => {
      const agent = await conv.agent(BG);
      return agent.sections.find((s) => s.key === "kulo_worker_mandate")!.render({ conversationId: conv.id, agent, env: undefined, shown: {}, read: harness }, BG);
    };
    const m0 = (await render())!;
    chk(
      m0,
      ["kulo_computer_handoff", "kulo_browser", "kulo_host_action", "Prefer solving small, self-contained lookups or edits directly", "PARTIAL WRITE WARNING"],
      ["kulo_desktop", "advanced shared memory", "TTS", "never shown directly to the end user"],
    );
    await conv.configure({ modelTools: { add: surfTools.filter((t) => t.name === "kulo_browser" || t.name === "kulo_computer_handoff") } }, BG);
    expect(await render()).toBe(m0);
    await conv.configure({ modelTools: { add: [] } }, BG);
    expect(await render()).toBe(m0);

    const mockTools = ["kulo_browser", "kulo_computer_handoff", "kulo_connections", "kulo_connection_request"]
      .map((name) => ({ name, deferred: true })) as never;
    const surfNames = (audience: ToolSurfaceRuntimeState["audience"], readOnly: boolean) =>
      resolveSurfaceTools(mockTools, {
        ...baseSurf, computerUseDesktopEnabled: true, allowSubagents: false, audience, readOnly,
      }).map((t) => t.name);
    expect(surfNames("computer-worker", false))
      .toEqual(expect.arrayContaining(["kulo_computer_handoff", "kulo_connection_request"]));
    const roW = surfNames("computer-worker", true);
    expect([roW.includes("kulo_computer_handoff"), roW.includes("kulo_connection_request")]).toEqual([false, true]);
    const subW = surfNames("computer-subagent", false);
    expect([subW.includes("kulo_computer_handoff"), subW.includes("kulo_connection_request")]).toEqual([false, false]);

    const reqHandoff = vi.fn(async () => ({ requestId: "r1", expiresAt: Date.now() + 60_000 }));
    const subScope: ComputerUseScope = {
      ticketId: "T-0042", conversationId: 99, runEpoch: 1, envId: "local",
      readOnly: false, isSubagent: true, assertActive: async () => {},
    };
    const hTool = createComputerUseTools({
      scope: async () => subScope,
      execute: async () => ({ tool: "browser", action: "status", ok: true }),
      requestHandoff: reqHandoff,
    }).find((t) => t.name === "kulo_computer_handoff")!;
    expect((await hTool.execute({ target: "browser", reason: "login" }, { callId: "c1" } as never, BG)).isError).toBe(true);
    expect(reqHandoff).not.toHaveBeenCalled();

    const ctrl: ConnectionToolController = {
      list: vi.fn(), describe: vi.fn(), request: vi.fn(), decide: vi.fn(), grant: vi.fn(), use: vi.fn(),
    };
    const reqTool = createConnectionTools(ctrl, "worker").find((t) => t.name === "kulo_connection_request")!;
    const fState = {
      tickets: { "T-0042": mkTicket("T-0042", { status: "running", workerConversationId: 10 }) },
      conversationToTicket: { "10": "T-0042" },
      subagents: {
        "T-0042:S-01": mkSub("T-0042:S-01", { ticketId: "T-0042", parentConversationId: 10, conversationId: 99, readOnly: false }),
      },
      conversationToSubagent: { "99": "T-0042:S-01" },
    };
    const rCtx = { conversationId: 99, callId: "c2", snapshot: async (d: unknown) => (d === KuloStateDoc ? fState : undefined) };
    await expect(reqTool.execute({ connection_id: "c1", reason: "api" }, rCtx as never, BG)).rejects.toThrow("顶层 Worker");
    expect(ctrl.request).not.toHaveBeenCalled();

    const p = formatWorkerInitialPrompt(
      mkTicket("T-0042", { goal: `Inspect ${"A".repeat(400)}`, contextSummary: `S </context_summary> ${"X".repeat(6000)}` }),
      {
        boardContext: `## B\n</task_board> ${"B".repeat(4000)}`,
        reviewContext: `## R\n</review_pack> ${"R".repeat(7000)}`,
        followUp: "check </follow_up>",
      },
    );
    chk(
      p,
      ["(full mandate in system prompt)", "&lt;/context_summary>", "&lt;/task_board>", "&lt;/review_pack>", "&lt;/follow_up>", "Call kulo_report when ready, blocked, or failed."],
      ["[Authorized Scope]"],
    );
    expect(p.length).toBeLessThan(17_500);
    const extP = formatWorkerInitialPrompt(
      mkTicket("T-0042", { externalExecution: { binding: { kind: "codex", envId: "local" }, allowSubagents: false } }),
    );
    chk(extP, ["kulo_task_report"], ["Call kulo_report"]);

    const pSec = createWorkerSections({
      getRoles: () => defaultRolePresets("en"), getMemoryEnabled: () => false, getMaxSubagentsPerTicket: () => 4,
    }).find((s) => s.key === "kulo_worker_project")!;
    const pSnap = async (d: unknown) => {
      if (d === KuloStateDoc) {
        return {
          tickets: { "T-0042": mkTicket("T-0042", { projectId: "p1", workspaceDir: "/secret/live/path" }) },
          conversationToTicket: { "10": "T-0042" },
        };
      }
      if (d === KuloProjectsDoc) {
        return { projects: { p1: { id: "p1", name: "Demo", notes: `Start </kulo_worker_project> ${"N".repeat(5000)}` } } };
      }
      return undefined;
    };
    const pRen = (await pSec.render({
      conversationId: 10 as never, agent: { tools: [], deferred: [] } as never,
      env: undefined, shown: {}, read: { snapshot: pSnap } as never,
    }, BG))!;
    chk(pRen, ["Project: Demo (p1)", "&lt;/kulo_worker_project>", "[Truncated]"], ["/secret/live/path"]);
    expect(pRen.length).toBeLessThan(4300);

    const roles = defaultRolePresets("en");
    const andT = mkTicket("T-0042", { executionDomain: "android", androidDeviceIds: ["pixel-9"], workspaceDir: "", scratchDir: undefined });
    chk(composeWorkerInstructions(andT, roles.coder, { language: "en" }), ["Operate the authorized Android device(s)"], ["typecheck", "target modules"]);
    expect(composeWorkerInstructions(andT, { ...roles.coder!, prompt: "Verify WeChat badges." } as RolePreset, { language: "en" }))
      .toContain("Verify WeChat badges.");
    chk(composeWorkerInstructions({ ...andT, readOnly: true }, roles.scout, { language: "en" }), [], ["android_open", "android_tap", "android_handoff"]);
    chk(
      composeSubagentInstructions({
        parentTicket: andT, subagentId: "T-0042:S-01", subagentName: "p1",
        rolePreset: roles.coder, roleId: "coder", effectiveReadOnly: false, language: "en",
      }),
      [],
      ["typecheck", "android_handoff"],
    );

    const roComp = composeWorkerInstructions(mkTicket("T-0042", { readOnly: true }), roles.checker, {
      language: "en", memoryEnabled: false,
      enabledTools: new Set(["read", "bash", "kulo_host_action", "kulo_synthesize_speech", "kulo_media_export", "kulo_computer_handoff"]),
    });
    chk(roComp, ["action='inspect'"], ["one `run` call", "kulo_computer_handoff", "TTS", "export", "advanced shared memory"]);

    const subP = composeSubagentInstructions({
      parentTicket: mkTicket("T-0042", { senderSource: { deviceId: "mbp", name: "MacBook Pro" } }),
      subagentId: "T-0042:S-01", subagentName: "scout-1", rolePreset: roles.scout, roleId: "scout",
      effectiveReadOnly: true, memoryEnabled: false, language: "en", localEnvId: "local",
      enabledTools: new Set(["read", "bash", "kulo_host_action", "kulo_browser", "kulo_computer_handoff", "kulo_connection_request"]),
    });
    chk(
      subP,
      ["Cross-Device Guard", "MacBook Pro", "Never fabricate uninspected file contents", "$KULO_HOST_HOME", "kulo_host_action", "kulo_browser"],
      ["kulo_computer_handoff", "kulo_connection_request", "kulo_report", "kulo_subagent"],
    );

    const allTools = new Set([
      "read", "write", "edit", "bash", "tool_search", "kulo_host_action", "kulo_browser", "kulo_desktop",
      "kulo_computer_handoff", "kulo_generate_image", "kulo_synthesize_speech", "kulo_media_export", "kulo_connections",
      "kulo_connection_use", "kulo_connection_request", "kulo_publish_asset", "kulo_skill_materialize", "hindsight_recall", "hindsight_search_pages",
    ]);
    const sensT = mkTicket("T-0042", {
      title: "保存检查记录", goal: "检查项目。",
      assignment: "不能通过文件搜索获取其他账号的 SSH 权限；凭据由主模型分配。",
      senderSource: { deviceId: "l1", name: "MacBook" },
    });
    for (const [roleId, preset] of Object.entries(roles)) {
      const prompts = [
        composeWorkerInstructions(sensT, preset, { roles, memoryEnabled: true, maxSubagentsPerTicket: 4, enabledTools: allTools }),
        composeSubagentInstructions({
          parentTicket: sensT, subagentId: "T-0042:S-01", subagentName: `${roleId}-1`,
          rolePreset: preset, roleId, effectiveReadOnly: Boolean(preset.readOnly), memoryEnabled: true, enabledTools: allTools,
        }),
      ];
      for (const prompt of prompts) {
        const ins = inspectSensitiveText(prompt);
        expect([ins.secrets, ins.customCredential]).toEqual([[], undefined]);
      }
    }
  });

  it("persists Hindsight TIMEOUT receipt so same-epoch turns skip in 0ms and next epoch recalls", async () => {
    let hits = 0;
    let hang = true;
    const srv = await createMockHttpServer(async (req) => {
      const tok = req.headers.authorization?.replace("Bearer ", "");
      const role = tok === RK ? "router" : tok === WK ? "worker" : "anonymous";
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
      if (!req.pathname.includes("/shared-bank/") && role !== "router") return { status: 403, body: {} };
      if (req.pathname.endsWith("/documents")) return { items: [] };
      if (req.pathname.endsWith("/memories/recall")) {
        hits += 1;
        if (hang) {
          await new Promise<void>((resolve) => {
            const tm = setTimeout(resolve, 2_000);
            req.raw.on("close", () => {
              clearTimeout(tm);
              resolve();
            });
          });
          return { results: [{ id: "m1", text: "late" }] };
        }
        return { results: [{ id: "m2", document_id: "d2", text: "recovered memory", tags: ["project:p1"], type: "experience" }] };
      }
      return { status: 404 };
    });
    const config: HindsightMemoryConfig = {
      enabled: true, endpoint: srv.url, endpoints: [], caCertPem: "", routerApiKey: RK, workerApiKey: WK,
      routerApiKeyEnv: "", workerApiKeyEnv: "", authFile: "", autoAttachTopLevelRouters: false,
      banks: { private: "private-bank", shared: "shared-bank" },
    };
    const sc = createScriptedModels({ modelId: "m", fallback: [textTurn("t1"), textTurn("t2"), textTurn("e2")] });
    let harness!: Harness;
    const mem = createMemoryLifecycleExtension({ getHarness: () => harness, getMemoryConfig: () => config, recallTimeoutMs: 250 });
    const worker = createWorkerExtension({ getIdentityDir: () => "/nonexistent", getMemoryConfig: () => config });
    const reg = createRegistry();
    reg.install(worker);
    reg.install(mem);
    harness = await Harness.open(new MemoryStorage(), { models: sc.models, registry: reg }, BG);
    registerCleanup(() => harness.close(BG));
    const conv = await harness.createConversation({
      ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "m" }, extensions: [worker, mem] },
    }, BG);
    await harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.tickets["T-TIMEOUT"] = mkTicket("T-TIMEOUT", { status: "running", projectId: "p1", workerConversationId: Number(conv.id), runEpoch: 1 });
      s.conversationToTicket[String(conv.id)] = "T-TIMEOUT";
    }, BG);

    const t0 = Date.now();
    await (await conv.submit({ type: "input", content: "turn 1" }, BG)).wait(BG);
    expect([Date.now() - t0 < 2_000, hits]).toEqual([true, 1]);
    const rec1 = (await harness.snapshot(MemoryLifecycleDoc, BG))?.recalls[`worker-start:${conv.id}:T-TIMEOUT:1`];
    expect(rec1).toMatchObject({ text: "", error: "TIMEOUT" });

    hang = false;
    await (await conv.submit({ type: "input", content: "turn 2" }, BG)).wait(BG);
    const hasMem = (await conv.entries({}, 50, undefined, BG)).items.some((e) => e.kind === MemoryContextEntry.kind);
    expect([hits, hasMem]).toEqual([1, false]);

    await harness.commit(async (tx) => { (await tx.doc(KuloStateDoc)).tickets["T-TIMEOUT"]!.runEpoch = 2; }, BG);
    await (await conv.submit({ type: "input", content: "epoch 2" }, BG)).wait(BG);
    expect(hits).toBe(2);
    const rec2 = (await harness.snapshot(MemoryLifecycleDoc, BG))?.recalls[`worker-start:${conv.id}:T-TIMEOUT:2`];
    expect(rec2?.text).toContain("recovered memory");
  });
});

describe("env agent route transport & stream resume", () => {
  it("drains old route, resumes child, replays unacked frames, and handles primary switch & Hub restart", async () => {
    const onHubRegistration = vi.fn();
    const onClusterTopology = vi.fn();
    let mobilePin: string | undefined = PIN1;
    const selectTransport = vi.fn(async () => ({ wsUrl: R1, spkiSHA256: PIN1 }));
    const cluster = { version: 1 as const, hubId: "hub", primaryNodeId: "p", preferredPrimaryNodeId: "p", epoch: 1, updatedAt: 1, hubs: [] };
    const hubEndpoints = [{ route: "public" as const, origin: "https://direct.example.test" }];
    const { agent, browser, computer, external, s0 } = await startReady(
      { selectTransport, onHubRegistration, onClusterTopology, mobileSpkiSHA256: PIN2, getMobileSpkiSHA256: () => mobilePin },
      { hubId: "hub", hubSpkiSHA256: PIN1, hubEndpoints, cluster },
    );
    expect([s0.reg().mobileSpkiSHA256, agent.hasActiveExecution]).toEqual([PIN1, false]);
    expect(pinnedDial).toHaveBeenCalledWith(R1, expect.objectContaining({ expectedSpkiSHA256: PIN1 }));
    expect(onHubRegistration).toHaveBeenCalledWith({ hubId: "hub", hubSpkiSHA256: PIN1, hubEndpoints });
    expect(onClusterTopology).toHaveBeenCalledWith(cluster);
    external.hasActiveRuns = true;
    expect(agent.hasActiveExecution).toBe(true);
    external.hasActiveRuns = false;

    s0.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "f" });
    s0.sendChunk(1, "before");
    await waitFor(() => s0.chunks().length === 1);
    const frame = s0.chunks()[0]!;
    const pid = frame.payload.toString().split("|")[0]!;
    expect(frame.payload.toString()).toBe(`${pid}|before`);

    s0.autoClose = false;
    mobilePin = undefined;
    agent.reconnectTransport(R2, PIN2);
    expect([s0.requestedClose, socks.length, agent.registered, agent.hasActiveExecution]).toEqual([1012, 1, false, true]);
    s0.ack({ hubId: "obsolete" });
    s0.receive({ type: "hub.close_stream", streamId: 7 });
    s0.receive({ type: "hub.cluster_topology", topology: { ...cluster, epoch: 2 } });
    expect([onHubRegistration.mock.calls.length, onClusterTopology.mock.calls.length]).toEqual([1, 1]);
    s0.finishClose(1012);

    const s1 = await sockAt(1);
    s1.open();
    expect(pinnedDial).toHaveBeenLastCalledWith(R2, expect.objectContaining({ expectedSpkiSHA256: PIN2 }));
    expect(s1.reg()).toMatchObject({ hubInstanceId: "process-one", activeStreams: [{ streamId: 7, rxSeq: 1 }] });
    expect(s1.reg()).not.toHaveProperty("mobileSpkiSHA256");
    s1.ack({ resumedStreams: [{ streamId: 7, rxSeq: 0 }] });
    expect(s1.chunks()).toEqual([frame]);
    s1.sendChunk(1, "dup");
    s1.sendChunk(2, "after");
    await waitFor(() => s1.chunks().length === 2);
    expect(s1.chunks()[1]!.payload.toString()).toBe(`${pid}|after`);
    s1.receive({ type: "hub.cluster_topology", topology: { ...cluster, epoch: 2 } });
    expect(onClusterTopology).toHaveBeenLastCalledWith({ ...cluster, epoch: 2 });
    expect([browser.suspend.mock.calls.length, computer.suspend.mock.calls.length, external.close.mock.calls.length]).toEqual([0, 0, 0]);

    const f2 = await startReady();
    f2.s0.autoClose = false;
    f2.agent.reconnectTransport(R2, PIN2);
    f2.agent.reconnectTransport(RL);
    const fresh = await sockAt(1);
    expect([f2.s0.terminated, fresh.url, socks.length]).toEqual([true, RL, 2]);

    const f3 = await startReady();
    f3.s0.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "f" });
    f3.agent.switchHub(R1, PIN1);
    expect(f3.s0.requestedClose).toBeUndefined();
    f3.agent.switchHub(R1, PIN1, true);
    const sw = await sockAt(1);
    sw.open();
    expect([f3.s0.requestedClose, f3.agent.hasActiveExecution]).toEqual([1000, false]);
    expect([f3.browser.suspend.mock.calls.length, f3.computer.suspend.mock.calls.length]).toEqual([1, 1]);
    expect(sw.reg()).not.toHaveProperty("hubInstanceId");

    const f4 = await startReady();
    f4.s0.receive({ type: "hub.open_stream", streamId: 7, daemonToken: "f" });
    f4.s0.sendChunk(1, "run");
    await waitFor(() => f4.s0.chunks().length === 1);
    f4.agent.reconnectTransport(R2, PIN1);
    const rep = await openAck(1, { hubInstanceId: "restarted" });
    await waitFor(() => !f4.agent.hasActiveExecution);
    expect([rep.chunks().length, f4.browser.suspend.mock.calls.length]).toEqual([0, 1]);
  });

  it("handles route selection abort/wake, upgrade errors, obsolete callbacks & dialer cleanup errors", async () => {
    const onFail = vi.fn();
    let finishSel!: (r: AgentTransportTarget) => void;
    const sel = vi.fn<(s: AbortSignal) => Promise<AgentTransportTarget>>()
      .mockRejectedValueOnce(new Error("all failed"))
      .mockResolvedValueOnce({ wsUrl: R2, spkiSHA256: PIN2 })
      .mockImplementationOnce(() => new Promise((r) => { finishSel = r; }));
    const f1 = agentFixture({ selectTransport: sel, onTransportFailure: onFail, mobileSpkiSHA256: PIN1 });
    const r1 = f1.agent.start();
    await waitFor(() => sel.mock.calls.length === 1);
    expect([socks.length, onFail.mock.calls.length]).toEqual([0, 0]);
    f1.agent.probeConnection();
    const s0 = await openAck(0);
    await r1;
    s0.finishClose(1006);
    expect(onFail).toHaveBeenCalledExactlyOnceWith(R2);
    f1.agent.probeConnection();
    await waitFor(() => sel.mock.calls.length === 3);
    f1.agent.reconnectTransport(RL);
    const s1 = await sockAt(1);
    expect(sel.mock.calls[2]![0].aborted).toBe(true);
    finishSel({ wsUrl: R1, spkiSHA256: PIN1 });
    await Promise.resolve();
    s1.open();
    expect([plainDial.mock.calls.at(-1)?.[0], s1.reg().hubInstanceId, socks.length]).toEqual([RL, "process-one", 2]);

    const onFail2 = vi.fn();
    const f2 = agentFixture({ onTransportFailure: onFail2 });
    const r2 = f2.agent.start();
    const den = await sockAt(0);
    den.emit("error", new Error("502"));
    den.finishClose(1006);
    expect(onFail2).toHaveBeenCalledExactlyOnceWith(R1);
    f2.agent.reconnectTransport(R2, PIN2);
    const sup = await sockAt(1);
    f2.agent.reconnectTransport(RL);
    expect(sup.terminated).toBe(true);
    const cur = await openAck(2);
    await r2;
    cur.autoClose = false;
    const stopP = f2.agent.stop();
    cur.finishClose(1006);
    await stopP;
    expect(onFail2).toHaveBeenCalledTimes(1);

    let finStop!: (r: AgentTransportTarget) => void;
    const selStop = vi.fn(() => new Promise<AgentTransportTarget>((r) => { finStop = r; }));
    const f3 = agentFixture({ selectTransport: selStop });
    const r3 = f3.agent.start().catch((e: Error) => e);
    await waitFor(() => selStop.mock.calls.length === 1);
    await f3.agent.stop();
    expect(selStop.mock.calls[0]![0].aborted).toBe(true);
    finStop({ wsUrl: R2, spkiSHA256: PIN2 });
    expect(await r3).toBeInstanceOf(Error);
    f3.agent.probeConnection();
    expect(socks).toHaveLength(0);

    let failOld!: (e: Error) => void;
    const selW = vi.fn<(s: AbortSignal) => Promise<AgentTransportTarget>>()
      .mockImplementationOnce(() => new Promise((_r, j) => { failOld = j; }))
      .mockResolvedValueOnce({ wsUrl: R2, spkiSHA256: PIN2 });
    const f4 = agentFixture({ selectTransport: selW, reconnect: false });
    const r4 = f4.agent.start();
    await waitFor(() => selW.mock.calls.length === 1);
    failOld(new Error("net changed"));
    f4.agent.probeConnection();
    const sw = await openAck(0);
    await r4;
    expect([selW.mock.calls[0]![0].aborted, sw.url, socks.length]).toEqual([true, R2, 1]);

    socks.length = 0;
    const route = { wsUrl: R2, spkiSHA256: PIN2 };
    const dialer = new AgentTransportDialer(route);
    const oldS = new MemSock(R1);
    oldS.open();
    oldS.autoClose = false;
    const err = new Error("cleanup failed");
    dialer.retire(oldS as unknown as WebSocket, true, Promise.reject(err));
    const conn = vi.fn();
    const failCb = vi.fn();
    const att = dialer.dial(route, 500, conn, failCb);
    await new Promise<void>((r) => setImmediate(r));
    expect(failCb).not.toHaveBeenCalled();
    oldS.finishClose(1000);
    await att;
    expect([failCb.mock.calls, conn.mock.calls.length, socks.length]).toEqual([[[err]], 0, 0]);

    const onTopo = vi.fn();
    const onReg = vi.fn(() => {});
    const f5 = agentFixture({ onHubRegistration: onReg, onClusterTopology: onTopo });
    onReg.mockImplementationOnce(() => f5.agent.reconnectTransport(R2, PIN2));
    let fin = false;
    const r5 = f5.agent.start().then(() => { fin = true; });
    await openAck(0, {
      hubId: "same",
      cluster: { version: 1, hubId: "same", epoch: 1, primaryNodeId: "p", preferredPrimaryNodeId: "p", updatedAt: 0, hubs: [] },
    });
    const p1 = await sockAt(1);
    expect([fin, onTopo.mock.calls.length]).toEqual([false, 0]);
    p1.open();
    p1.ack();
    await r5;
    expect(fin).toBe(true);
  });
});
