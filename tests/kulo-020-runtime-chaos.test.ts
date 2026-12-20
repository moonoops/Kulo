import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { AssistantEntry, createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { EnvManager, ExternalAgentService, SharedBrowserPool, WarmSessionPool } from "@kulo/env";
import {
  defaultRolePresets, type ExternalAgentRequest, type ExternalAgentResponse,
  type ExternalAgentRun, type ExternalAgentStreamDelta, type ExternalClientConnection, type TicketRecord,
} from "@kulo/protocol";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { SharedBrowserPoolError } from "../packages/env/src/shared-browser-pool.js";
import { createExternalAgentToolHandler } from "../packages/hub/src/external-agent-tools.js";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { applyExternalRunSnapshotToTicket, pollExternalWorkerRun } from "../packages/hub/src/scheduler-external-settle.js";
import { createWorkerTicketTask } from "../packages/hub/src/scheduler.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { CoordinatorEventEntry, KuloStateDoc, WorkerRelayEntry } from "../packages/hub/src/state.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { KuloUserEntry } from "../packages/hub/src/ui-cards.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { createFakeAcpPipe } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture, textTurn } from "./helpers/hub-harness.js";
import { createDeferred, makeExecutable, registerCleanup, useTempDir, waitFor, writeJson } from "./helpers/temp-env.js";

const j = path.join;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const makeReg = (root: string, envId = "local") =>
  new ProjectDirectoryRegistry({ deviceId: envId, filePath: j(root, "ctrl", "grants.json"), scratchRoot: j(root, "scratch") });
const makeHandlers = (over: Partial<Parameters<WarmSessionPool["acquireTurn"]>[1]> = {}) => ({
  onRequest: async () => ({}), onNotification: () => {}, onFailed: vi.fn(), ...over,
});
const warmReq = (
  cwd: string, pipeFactory: Parameters<WarmSessionPool["acquireTurn"]>[0]["pipeFactory"],
  extra: Partial<Parameters<WarmSessionPool["acquireTurn"]>[0]> = {},
) => ({
  key: { kind: "antigravity" as const, posture: "isolated_brain" as const, executable: "/bin/agy", isolationKey: "iso-chaos" },
  args: ["acp"], cwd, readOnly: true, noLocalClient: true, runtimePaths: [] as string[], pipeFactory, ...extra,
});
const fakeRun = (id: string, taskId: string, patch: Partial<ExternalAgentRun> = {}): ExternalAgentRun => ({
  id, taskId, runEpoch: 1, kind: "codex", state: "running", text: "", events: [], permissions: [],
  nextSequence: 1, quiescent: false, ...patch,
});
async function runWarmTurn(lease: Awaited<ReturnType<WarmSessionPool["acquireTurn"]>>, cwd: string) {
  await lease.beginHandshake();
  const sid = String((await lease.rpc.call("session/new", { cwd, mcpServers: [] })).sessionId);
  lease.bindSession(sid);
  lease.endHandshake();
  return sid;
}

afterEach(() => vi.restoreAllMocks());

describe("1. WarmSessionPool concurrency, faults & leak checks", () => {
  it("dedups acquireTurn stampede on identical key & handles crash mid-handshake", async () => {
    const cwd = useTempDir("kulo-warm-stampede-");
    const gate = createDeferred<void>();
    const acp = createFakeAcpPipe({ autoFinish: false });
    const pool = new WarmSessionPool({ idleTimeoutMs: 60, cancelTimeoutMs: 40 });
    registerCleanup(() => pool.closeAll());
    const req = warmReq(cwd, async (opts) => { await gate.promise; return acp.pipeFactory(opts); });

    const waiters = Array.from({ length: 6 }, () => pool.acquireTurn(req, makeHandlers()));
    await sleep(15);
    expect(acp.pipes).toHaveLength(0);
    gate.resolve();
    const leases = await Promise.all(waiters);
    expect([acp.pipes.length, leases.filter((l) => !l.reused).length, leases.filter((l) => l.reused).length, pool.size]).toEqual([1, 1, 5, 1]);
    for (const l of leases) { await runWarmTurn(l, cwd); l.release(); }

    // Crash mid-initialize rejects all stampede waiters & leaves zero leaked entries
    const crashInit = createFakeAcpPipe({ handlers: { initialize: (_m, pipe) => { pipe.crash(1); } } });
    const crashPool = new WarmSessionPool({ idleTimeoutMs: 60, cancelTimeoutMs: 40 });
    registerCleanup(() => crashPool.closeAll());
    const crashReq = warmReq(cwd, crashInit.pipeFactory);
    const failed = await Promise.allSettled([
      crashPool.acquireTurn(crashReq, makeHandlers()), crashPool.acquireTurn(crashReq, makeHandlers()),
    ]);
    expect(failed.every((r) => r.status === "rejected")).toBe(true);
    expect(crashPool.size).toBe(0);

    // Crash mid-session/new after beginHandshake evicts entry and next acquire recovers cleanly
    let dropNew = true;
    const midHs = createFakeAcpPipe({
      autoFinish: false,
      handlers: { "session/new": (_m, pipe) => (dropNew ? ((dropNew = false), pipe.crash(1), undefined) : { sessionId: "ok-sid", configOptions: [] }) },
    });
    const hsPool = new WarmSessionPool({ idleTimeoutMs: 60, cancelTimeoutMs: 40 });
    registerCleanup(() => hsPool.closeAll());
    const hsReq = warmReq(cwd, midHs.pipeFactory);
    const onFail1 = vi.fn();
    const l1 = await hsPool.acquireTurn(hsReq, makeHandlers({ onFailed: onFail1 }));
    await l1.beginHandshake("pre-sid");
    await expect(l1.rpc.call("session/new", { cwd, mcpServers: [] })).rejects.toThrow();
    l1.release();
    await waitFor(() => !hsPool.has(hsReq.key) && onFail1.mock.calls.length === 1);
    const l2 = await hsPool.acquireTurn(hsReq, makeHandlers());
    expect([l2.reused, midHs.pipes.length]).toEqual([false, 2]);
    l2.release();
  });

  it("evicts on stdin EPIPE, races session/cancel+release, aborts closeAll mid-handshake, and leaks 0 entries/timers across 35 cycles", async () => {
    const cwd = useTempDir("kulo-warm-epipe-");
    let failWrite = false;
    const acp = createFakeAcpPipe({ autoFinish: false });
    const pool = new WarmSessionPool({ idleTimeoutMs: 50, cancelTimeoutMs: 40 });
    registerCleanup(() => pool.closeAll());
    const req = warmReq(cwd, async (opts) => {
      const p = await acp.pipeFactory(opts);
      return {
        ...p,
        write: (d: string) => {
          if (failWrite && d.includes("session/prompt")) throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
          p.write(d);
        },
      };
    });
    const onFailEpipe = vi.fn();
    const l1 = await pool.acquireTurn(req, makeHandlers({ onFailed: onFailEpipe }));
    const sid = await runWarmTurn(l1, cwd);
    failWrite = true;
    await expect(l1.rpc.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "hi" }] })).rejects.toThrow("EPIPE");
    l1.release(); // Even if caller calls release(), EPIPE entry must already be evicted
    await waitFor(() => !pool.has(req.key) && onFailEpipe.mock.calls.length === 1);

    failWrite = false;
    const l2 = await pool.acquireTurn(req, makeHandlers());
    expect([l2.reused, acp.pipes.length]).toEqual([false, 2]);
    const sid2 = await runWarmTurn(l2, cwd);

    // session/cancel racing with release + immediate next turn
    const p2 = l2.rpc.call("session/prompt", { sessionId: sid2, prompt: [{ type: "text", text: "cancel-race" }] }).catch(() => "cancelled");
    void l2.cancel(sid2);
    l2.release();
    const l3 = await pool.acquireTurn({ ...req, sessionId: sid2 }, makeHandlers());
    expect(l3.reused).toBe(true);
    await p2;
    await sleep(60); // cancelTimeoutMs elapsed; l3 must remain warm
    expect(pool.has(req.key)).toBe(true);
    l3.release();

    // Queued acquireTurn on same sessionId wakes and respawns when cancelTimeout evicts hung turn (no deadlock)
    const hungAcp = createFakeAcpPipe({ autoFinish: false, handlers: { "session/cancel": () => {} } });
    const hungPool = new WarmSessionPool({ idleTimeoutMs: 60, cancelTimeoutMs: 30 });
    registerCleanup(() => hungPool.closeAll());
    const hungReq = warmReq(cwd, hungAcp.pipeFactory);
    const hl1 = await hungPool.acquireTurn(hungReq, makeHandlers());
    const hsid = await runWarmTurn(hl1, cwd);
    void hl1.rpc.call("session/prompt", { sessionId: hsid, prompt: [{ type: "text", text: "hung" }] }).catch(() => {});
    const queuedNext = hungPool.acquireTurn({ ...hungReq, sessionId: hsid }, makeHandlers());
    await hl1.cancel(hsid);
    const hl2 = await queuedNext;
    expect([hl2.reused, hungAcp.pipes.length]).toEqual([false, 2]);
    hl2.release();

    // closeAll while spawn is mid-handshake (hanging initialize) completes promptly without 30s hang
    let cleanedHungInit = false;
    const slowAcp = createFakeAcpPipe({ handlers: { initialize: () => {} } });
    const slowPool = new WarmSessionPool({ idleTimeoutMs: 50, cancelTimeoutMs: 40 });
    const slowReq = warmReq(cwd, async (opts) => {
      const p = await slowAcp.pipeFactory(opts);
      return { ...p, cleanup: async () => { cleanedHungInit = true; return true; } };
    }, { initializeTimeoutMs: 25_000 });
    const pendingTurn = slowPool.acquireTurn(slowReq, makeHandlers()).catch((e: Error) => e.message);
    await waitFor(() => slowAcp.pipes.length === 1);
    const t0 = Date.now();
    await slowPool.closeAll();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await pendingTurn).toMatch(/closed/i);
    expect([cleanedHungInit, slowPool.size]).toEqual([true, 0]);

    // 35 rapid acquire/release cycles + abort signal -> zero leaked entries or timers
    const cycleAcp = createFakeAcpPipe({ autoFinish: false });
    const cyclePool = new WarmSessionPool({ idleTimeoutMs: 35, cancelTimeoutMs: 30 });
    registerCleanup(() => cyclePool.closeAll());
    const cycleReq = warmReq(cwd, cycleAcp.pipeFactory);
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clrSpy = vi.spyOn(globalThis, "clearTimeout");
    for (let i = 0; i < 35; i++) {
      const lease = await cyclePool.acquireTurn(cycleReq, makeHandlers());
      await runWarmTurn(lease, cwd);
      lease.release();
    }
    const timersAfterCycles = setSpy.mock.calls.length - clrSpy.mock.calls.length;
    setSpy.mockRestore();
    clrSpy.mockRestore();
    expect(timersAfterCycles).toBeLessThanOrEqual(1);
    const abortCtl = new AbortController();
    abortCtl.abort();
    await expect(cyclePool.acquireTurn({ ...cycleReq, signal: abortCtl.signal }, makeHandlers())).rejects.toThrow("aborted");
    expect(cycleAcp.pipes).toHaveLength(1);
    await waitFor(() => cyclePool.size === 0 && !cyclePool.has(cycleReq.key), { timeoutMs: 2_000, intervalMs: 10 });
  });
});

describe("2. SharedBrowserPool serialization, handoff races & multi-profile isolation", () => {
  it("serializes execute, protects in-flight leases from idleTimeout, rejects transfer/release/stale races & cleans AbortSignal", async () => {
    let activeCount = 0;
    let maxActive = 0;
    const order: string[] = [];
    const expired: string[] = [];
    const gate = createDeferred<void>();
    const pool = new SharedBrowserPool({
      idleTimeoutMs: 30,
      onIdleExpired: (l) => { expired.push(l.profileRef); },
      port: {
        request: async (req) => {
          activeCount += 1;
          maxActive = Math.max(maxActive, activeCount);
          order.push(`${req.sessionId}:${req.action}:${req.url ?? ""}`);
          if (req.url === "https://slow.test") await gate.promise;
          else await sleep(15);
          activeCount -= 1;
          return { ok: true, tool: "browser", action: req.action, data: { url: req.url } };
        },
      },
    });
    registerCleanup(() => pool.closeAll());

    const pSlow = pool.execute("owner-1", { tool: "browser", action: "open", url: "https://slow.test", profileRef: "prof-a" });
    const pFast = pool.execute("owner-1", { tool: "browser", action: "snapshot", profileRef: "prof-a" });
    const pProfB = pool.execute("owner-2", { tool: "browser", action: "open", url: "https://b.test", profileRef: "prof-b" });
    await sleep(50); // > idleTimeoutMs; in-flight lease must not expire
    expect(pool.getLease("prof-a")?.ownerId).toBe("owner-1");
    expect(expired).not.toContain("prof-a");
    gate.resolve();
    await Promise.all([pSlow, pFast, pProfB]);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(order.filter((x) => x.startsWith("kulo-pool-prof-a:"))).toEqual([
      "kulo-pool-prof-a:open:https://slow.test",
      "kulo-pool-prof-a:snapshot:",
    ]);
    expect(order).toContain("kulo-pool-prof-b:open:https://b.test");

    // Queued execute vs transfer, release+reacquire, and close vs transfer races
    const holdGate = createDeferred<void>();
    const racePool = new SharedBrowserPool({
      idleTimeoutMs: 25,
      port: {
        request: async (req) => {
          if (req.url === "https://hold.test") await holdGate.promise;
          return { ok: true, tool: "browser", action: req.action };
        },
      },
    });
    registerCleanup(() => racePool.closeAll());
    const holdP = racePool.execute("a", { tool: "browser", action: "open", url: "https://hold.test" });
    const staleTransferP = racePool.execute("a", { tool: "browser", action: "snapshot" }).catch((e: SharedBrowserPoolError) => e.code);
    await sleep(10);
    racePool.transfer("a", "b");
    holdGate.resolve();
    await holdP;
    expect(await staleTransferP).toBe("LEASE_CONFLICT");

    const relGate = createDeferred<void>();
    const relPool = new SharedBrowserPool({
      idleTimeoutMs: 200,
      port: {
        request: async (req) => {
          if (req.url === "https://hold2.test" || req.action === "close") await relGate.promise;
          return { ok: true, tool: "browser", action: req.action };
        },
      },
    });
    registerCleanup(() => relPool.closeAll());
    const h2 = relPool.execute("a", { tool: "browser", action: "open", url: "https://hold2.test" });
    const staleRelP = relPool.execute("a", { tool: "browser", action: "snapshot" }).catch((e: SharedBrowserPoolError) => e.code);
    await sleep(10);
    relPool.release("a");
    relPool.acquire("a");
    relGate.resolve();
    await h2;
    expect(await staleRelP).toBe("LEASE_CONFLICT");

    const closeGate = createDeferred<void>();
    const closePool = new SharedBrowserPool({
      idleTimeoutMs: 200,
      port: {
        request: async (req) => { if (req.action === "close") await closeGate.promise; return { ok: true, tool: "browser", action: req.action }; },
      },
    });
    registerCleanup(() => closePool.closeAll());
    const closingP = closePool.execute("a", { tool: "browser", action: "close" });
    await sleep(10);
    closePool.transfer("a", "b");
    closeGate.resolve();
    await closingP;
    expect(closePool.getLease()?.ownerId).toBe("b");

    // Handoff validation + AbortSignal cleanup + stale replay rejection + idle expiry
    const ho = racePool.beginHandoff("b", "default", { reason: "2FA login" });
    expect(() => racePool.completeHandoff(ho.resumeToken, "bogus" as never)).toThrow(SharedBrowserPoolError);
    expect(() => racePool.completeHandoff(ho.resumeToken, { status: "resumed", nextOwnerId: "__proto__" })).toThrow(SharedBrowserPoolError);
    const ctl = new AbortController();
    const wAbort = racePool.waitForHandoff(ho.resumeToken, ctl.signal).catch((e: SharedBrowserPoolError) => e.code);
    const wKeep1 = racePool.waitForHandoff(ho.resumeToken);
    const wKeep2 = racePool.waitForHandoff(ho.resumeToken);
    ctl.abort();
    expect(await wAbort).toBe("INVALID_ARGUMENT");
    const completed = racePool.completeHandoff(ho.resumeToken, { status: "resumed", nextOwnerId: "c", note: "done" });
    const [r1, r2] = await Promise.all([wKeep1, wKeep2]);
    expect([completed.ownerId, r1.ownerId, r2.ownerId]).toEqual(["c", "c", "c"]);
    r1.handoff!.note = "mutated";
    expect(r2.handoff!.note).toBe("done");
    expect(() => racePool.completeHandoff(ho.resumeToken)).toThrow(expect.objectContaining({ code: "HANDOFF_NOT_FOUND" }));
    await expect(racePool.waitForHandoff(ho.resumeToken)).rejects.toMatchObject({ code: "HANDOFF_NOT_FOUND" });

    const ho2 = racePool.beginHandoff("d", "isolated-2", { reason: "CAPTCHA" });
    expect(await racePool.waitForHandoff(ho2.resumeToken).catch((e: SharedBrowserPoolError) => e.code)).toBe("HANDOFF_NOT_FOUND");
    expect(racePool.getLease("isolated-2")).toBeUndefined();
  });
});

describe("3. MainBrainAcpRunner, scheduler-external-settle & kulo_collab_call chaos", () => {
  async function openRunnerHarness(opts: {
    pollIntervalMs?: number; pushPollIntervalMs?: number;
    requestExternalAgent: (envId: string, req: ExternalAgentRequest) => Promise<ExternalAgentResponse>;
  }) {
    const reg = createRegistry();
    reg.install(defineExtension({
      name: "mb-chaos", docs: [MainBrainStateDoc, KuloStateDoc, KuloSettingsDoc],
      entries: [CoordinatorEventEntry, WorkerRelayEntry, KuloUserEntry],
    }));
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "p", models: [{ id: "m" }] }).provider);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: reg }, BG);
    registerCleanup(() => harness.close(BG));
    const root = await harness.root(BG, { agent: { model: { provider: "p", modelId: "m" } } });
    const env = makeEnvDescriptor({ id: "local", rootDir: "/tmp/local" });
    const cli: ExternalClientConnection = {
      id: "antigravity:local", kind: "antigravity", envId: "local", executable: "/bin/agy",
      models: [{ id: "m1", name: "M1", isDefault: true }], verifiedAt: 1, updatedAt: 1,
    };
    const listeners = new Set<(d: ExternalAgentStreamDelta) => void>();
    const runner = new MainBrainAcpRunner({
      harness,
      envManager: {
        localEnvId: "local", listEnvs: () => [env], getEnvDescriptor: (id) => (id === "local" ? env : undefined),
        requestExternalAgent: opts.requestExternalAgent,
        onExternalAgentStreamDelta: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
      },
      getSettings: () => ({
        model: { defaultProvider: "p", defaultModel: "m", mainBrain: { provider: "acp:antigravity", modelId: "m1" } },
        externalClients: { [cli.id]: cli },
      }),
      onLiveChange: () => {}, pollIntervalMs: opts.pollIntervalMs, pushPollIntervalMs: opts.pushPollIntervalMs,
    });
    registerCleanup(() => runner.close());
    return {
      harness, root, convId: Number(root.id), runner,
      emitDelta: (d: ExternalAgentStreamDelta) => { for (const fn of [...listeners]) fn(d); },
    };
  }

  it("orders/dedups out-of-order stream delta bursts and falls back push->poll when push stalls", async () => {
    const runs = new Map<string, ExternalAgentRun>();
    let inspectCount = 0;
    const fx = await openRunnerHarness({
      pollIntervalMs: 25, pushPollIntervalMs: 140,
      requestExternalAgent: async (_envId, req) => {
        if (req.operation === "run") {
          const r = fakeRun(req.requestId, req.taskId, { kind: "antigravity", sessionId: "s-burst" });
          runs.set(r.id, r);
          return { type: "run", run: structuredClone(r) };
        }
        inspectCount += 1;
        return { type: "run", run: structuredClone(runs.get(req.runId)!) };
      },
    });
    const t1 = fx.runner.enqueueTurn({ topicId: "root", conversationId: fx.convId, promptText: "burst", requestId: "req-burst" });
    await waitFor(() => runs.size === 1);
    const runId1 = [...runs.keys()][0]!;
    const mkD = (seq: number, evSeq: number, textDelta: string, state: ExternalAgentRun["state"] = "running"): ExternalAgentStreamDelta => ({
      envId: "local", runId: runId1, taskId: `main-brain-conv-${fx.convId}`, runEpoch: 1, sequence: seq,
      state, textDelta, event: { sequence: evSeq, at: seq, type: "message", text: textDelta },
    });
    fx.emitDelta(mkD(3, 3, "gamma-"));
    fx.emitDelta({ ...mkD(99, 99, "SPOOF"), envId: "other-env" });
    fx.emitDelta(mkD(1, 1, "alpha-"));
    fx.emitDelta(mkD(2, 2, "beta-"));
    fx.emitDelta(mkD(2, 2, "beta-"));
    await waitFor(() => fx.runner.getLiveOverlay(fx.convId)?.streamingText === "alpha-beta-gamma-");
    expect(fx.runner.getLiveOverlay(fx.convId)?.streamingText).toBe("alpha-beta-gamma-");
    fx.emitDelta(mkD(4, 4, "delta", "completed"));
    await t1.done;
    const entries1 = (await fx.root.entries({ order: "ascending" }, 20, undefined, BG)).items.filter(AssistantEntry.is);
    expect(JSON.stringify(entries1.at(-1)?.model)).toContain("alpha-beta-gamma-delta");

    // Adaptive push->poll fallback when push stalls after initial delta
    inspectCount = 0;
    const fxStall = await openRunnerHarness({
      pollIntervalMs: 20, pushPollIntervalMs: 120,
      requestExternalAgent: async (_envId, req) => {
        if (req.operation === "run") {
          const r = fakeRun(req.requestId, req.taskId, { kind: "antigravity", sessionId: "s-stall" });
          runs.set(r.id, r);
          return { type: "run", run: structuredClone(r) };
        }
        inspectCount += 1;
        const cur = runs.get(req.runId)!;
        if (inspectCount === 1) {
          cur.text = "pushed-1 stalled-progress";
          cur.events = [{ sequence: 1, at: 1, type: "message", text: "pushed-1" }, { sequence: 2, at: 2, type: "message", text: " stalled-progress" }];
          cur.nextSequence = 3;
        } else {
          cur.state = "completed";
          cur.text = "pushed-1 stalled-progress final";
          cur.nextSequence = 4;
        }
        return { type: "run", run: structuredClone(cur) };
      },
    });
    const t2 = fxStall.runner.enqueueTurn({ topicId: "root", conversationId: fxStall.convId, promptText: "stall", requestId: "req-stall" });
    await waitFor(() => [...runs.values()].some((v) => v.sessionId === "s-stall"));
    const runId2 = [...runs.entries()].find(([, v]) => v.sessionId === "s-stall")![0];
    fxStall.emitDelta({
      envId: "local", runId: runId2, taskId: `main-brain-conv-${fxStall.convId}`, runEpoch: 1,
      sequence: 1, state: "running", textDelta: "pushed-1", event: { sequence: 1, at: 1, type: "message", text: "pushed-1" },
    });
    const tStart = Date.now();
    await t2.done;
    expect(inspectCount).toBe(2);
    expect(Date.now() - tStart).toBeLessThan(220);
  });

  it("preserves followUp steer across mid-stream cancel & fixes scheduler-external-settle inspect/delta races", async () => {
    const cancelGate = createDeferred<void>();
    const runOrder: string[] = [];
    const seenPrompts: string[] = [];
    const runs = new Map<string, ExternalAgentRun>();
    const fx = await openRunnerHarness({
      pollIntervalMs: 15,
      requestExternalAgent: async (_envId, req) => {
        if (req.operation === "run") {
          seenPrompts.push(req.prompt);
          const idx = runOrder.push(req.requestId);
          const r = fakeRun(req.requestId, req.taskId, {
            kind: "antigravity", sessionId: `s-${idx}`,
            ...(idx === 2 ? { state: "completed" as const, text: "follow-up-reply", nextSequence: 2 } : {}),
          });
          runs.set(r.id, r);
          return { type: "run", run: structuredClone(r) };
        }
        if (req.operation === "cancel") {
          await cancelGate.promise;
          const r = runs.get(req.runId)!;
          r.state = "cancelled";
          return { type: "run", run: structuredClone(r) };
        }
        return { type: "run", run: structuredClone(runs.get(req.runId)!) };
      },
    });
    const t1 = fx.runner.enqueueTurn({ topicId: "root", conversationId: fx.convId, promptText: "first-turn", requestId: "req-1" });
    await waitFor(() => runOrder.length === 1);
    fx.emitDelta({
      envId: "local", runId: runOrder[0]!, taskId: `main-brain-conv-${fx.convId}`, runEpoch: 1,
      sequence: 1, state: "running", textDelta: "partial-1", event: { sequence: 1, at: 1, type: "message", text: "partial-1" },
    });
    const abortP = fx.runner.abortConversation(fx.convId);
    const t2 = fx.runner.enqueueTurn({
      topicId: "root", conversationId: fx.convId, promptText: "follow-up-2", requestId: "req-2", whenBusy: "followUp",
    });
    expect(fx.runner.getLiveOverlay(fx.convId)?.busy).toBe(true);
    cancelGate.resolve();
    await Promise.all([abortP, t1.done, t2.done]);
    expect(seenPrompts).toHaveLength(2);
    expect(seenPrompts[1]).toContain("follow-up-2");
    const asstTexts = (await fx.root.entries({ order: "ascending" }, 20, undefined, BG)).items
      .filter(AssistantEntry.is).map((e) => JSON.stringify(e.model));
    expect(asstTexts.some((t) => t.includes("partial-1"))).toBe(false);
    expect(asstTexts.some((t) => t.includes("follow-up-reply"))).toBe(true);

    // scheduler-external-settle: pendingReports ack preserves first inspect events + delta during inspect + monotonic lastSequence
    const dir = useTempDir("kulo-settle-chaos-");
    const deltaListeners = new Set<(d: ExternalAgentStreamDelta) => void>();
    let inspN = 0;
    const mockEnv = {
      localEnvId: "local",
      getEnvDescriptor: () => makeEnvDescriptor({ id: "local", rootDir: dir }),
      getConnectionState: () => "online" as const,
      onExternalAgentStreamDelta: (fn: (d: ExternalAgentStreamDelta) => void) => { deltaListeners.add(fn); return () => deltaListeners.delete(fn); },
      requestExternalAgent: vi.fn(async (_e: string, req: ExternalAgentRequest): Promise<ExternalAgentResponse> => {
        if (req.operation === "run") return { type: "run", run: fakeRun(req.requestId, req.taskId) };
        if (++inspN === 1) {
          for (const fn of [...deltaListeners]) fn({ envId: "local", runId: req.runId, taskId: "T-SET", runEpoch: 1, sequence: 1, textDelta: "wake" });
          return { type: "run", run: fakeRun(req.runId, "T-SET") };
        }
        if (!req.ackReportIds?.length) {
          return {
            type: "run",
            run: fakeRun(req.runId, "T-SET", {
              state: "completed", text: "settled-ok", nextSequence: 4,
              events: [{ sequence: 3, at: 30, type: "tool", text: "Run 3" }, { sequence: 1, at: 10, type: "tool", text: "Read 1" }],
              pendingReports: [{ reportId: "rep-1", state: "ready", summary: "ok", at: 35 }],
            }),
          };
        }
        return { type: "run", run: fakeRun(req.runId, "T-SET", { state: "completed", text: "settled-ok", nextSequence: 4, events: [] }) };
      }),
    };
    const workerTask = createWorkerTicketTask({
      envManager: mockEnv as never, uploads: new KuloUploadStore(j(dir, "uploads")), getMaxConcurrentWorkers: () => 2,
      consumeExternalPendingReports: async (_t, reps) => reps.map((r) => r.reportId),
    });
    const reg = createRegistry();
    reg.install(defineExtension({ name: "settle-chaos", docs: [KuloStateDoc, KuloSettingsDoc], entries: [WorkerRelayEntry], tasks: [workerTask] }));
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "p", models: [{ id: "m" }] }).provider);
    const h = await Harness.open(new MemoryStorage(), { models, registry: reg }, BG);
    registerCleanup(() => h.close(BG));
    const root = await h.root(BG, { agent: { model: { provider: "p", modelId: "m" } } });
    let taskId = 0;
    await root.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      s.tickets["T-SET"] = {
        id: "T-SET", commandId: "cmd-set", title: "Settle", goal: "g", scope: "s", role: "coder",
        status: "queued", workspaceDir: dir, envId: "local", workerConversationId: Number(root.id),
        originConversationId: Number(root.id), runEpoch: 1, createdAt: 1, updatedAt: 1,
        externalExecution: { binding: { kind: "codex", envId: "local", verifiedAt: 1 } },
      };
      taskId = Number(await tx.createTask(workerTask, { ticketId: "T-SET", runEpoch: 1, promptOverride: null }, { ownership: { kind: "conversation" }, background: true }));
    }, BG);
    h.resume();
    await waitFor(async () => (await h.commit((tx) => tx.task(taskId as never), BG))?.state.status === "terminal");
    const finalTicket = (await h.snapshot(KuloStateDoc, BG))!.tickets["T-SET"]!;
    expect(finalTicket.externalExecution?.recentEvents?.map((e) => e.sequence)).toEqual([1, 3]);
    expect(finalTicket.status).toBe("ready");
    applyExternalRunSnapshotToTicket(finalTicket, fakeRun("r", "T-SET", { nextSequence: 1 }), 1, (s) => s);
    expect(finalTicket.externalExecution?.lastSequence).toBe(3);
  });

  it("handles kulo_collab_call depth-2 fanout, 3-hop cycle A->B->C->A, parent stop cascade & sync_wait errors/timeouts", async () => {
    const root = useTempDir("kulo-collab-chaos-");
    const ws = j(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    const bin = makeExecutable(root, "bin/codex", "#!/bin/sh\necho 'codex 0.1.0'\n");
    const mkNative = (id: string, allowSubagents = true) => makeRolePreset({
      id, label: id, whenToUse: id, prompt: id, enabled: true, readOnly: true, allowSubagents,
      provider: "native-client-only", modelId: "m1", external: { kind: "codex", envId: "local", executable: bin, verifiedAt: 1 },
    });
    let realToolHandler: ((inv: any) => Promise<unknown>) | undefined;
    const origSetExt = EnvManager.prototype.setExternalAgentToolHandler;
    vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
      realToolHandler = h;
      return origSetExt.call(this, h);
    });
    const fx = await createHubFixture({
      prefix: "kulo-c-", enableLocalEnv: true, modelId: "gpt-4o", fallback: textTurn("ok"),
      config: {
        maxConcurrentWorkers: 6, maxSubagentsPerTicket: 5,
        roles: { alpha: mkNative("alpha"), beta: mkNative("beta"), gamma: mkNative("gamma"), delta: mkNative("delta", false) },
      },
    });
    const proj = await fx.hub.projects.create({ commandId: "p-ch", name: "CollabChaos", deviceId: "local", workspaceDir: ws });
    const reg = makeReg(root);
    reg.authorize({ id: proj.directoryId, projectId: proj.id, path: ws, operationId: "g1" });

    const acp = createFakeAcpPipe({
      autoFinish: false,
      codexModels: [{ id: "m1", displayName: "M1", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
      onCodexTurn: () => {},
    });
    const svc = new ExternalAgentService({
      envId: "local", rootDir: j(root, "env"), projectRegistry: reg, pipeFactory: acp.pipeFactory,
      toolHandler: async (inv) => realToolHandler!(inv),
    });
    registerCleanup(() => svc.close());
    vi.spyOn(fx.hub.envManager, "requestExternalAgent").mockImplementation((_e, req) => svc.request(req));

    const tickets = () => fx.hub.harness.snapshot(KuloStateDoc, BG);
    const waitRun = async (id: string) => {
      await waitFor(async () => {
        const tk = (await tickets())?.tickets[id];
        return tk?.status === "running" && Boolean(tk.externalExecution?.runId);
      });
      return (await tickets())!.tickets[id]!;
    };
    const scopeOf = (tk: TicketRecord) => ({ envId: "local", runId: tk.externalExecution!.runId!, taskId: tk.id, runEpoch: tk.runEpoch });

    const tA = await fx.hub.dispatchTicket({ commandId: "disp-a", title: "Root A", goal: "root", scope: ".", role: "alpha", projectId: proj.id });
    const tkA = await waitRun(tA.id);
    const [cB1, cB2] = await Promise.all([
      realToolHandler!({ ...scopeOf(tkA), name: "kulo_collab_call", args: { request_id: "b1", agent_id: "beta", goal: "branch-1", mode: "sync_wait" } }),
      realToolHandler!({ ...scopeOf(tkA), name: "kulo_collab_call", args: { request_id: "b2", agent_id: "gamma", goal: "branch-2", mode: "async_report" } }),
    ]) as Array<{ id: string }>;
    const tkB1 = await waitRun(cB1.id);
    await waitRun(cB2.id);
    expect([tkB1.collabDepth, tkB1.collabAncestors, tkB1.collabMode]).toEqual([1, [tkA.id], "sync_wait"]);

    const [cC1, cC2] = await Promise.all([
      realToolHandler!({ ...scopeOf(tkB1), name: "kulo_collab_call", args: { request_id: "c1", agent_id: "gamma", goal: "leaf-1", mode: "sync_wait" } }),
      realToolHandler!({ ...scopeOf(tkB1), name: "kulo_collab_call", args: { request_id: "c2", agent_id: "delta", goal: "leaf-2", mode: "async_report" } }),
    ]) as Array<{ id: string }>;
    const tkC1 = await waitRun(cC1.id);
    await waitRun(cC2.id);
    expect([tkC1.collabDepth, tkC1.collabAncestors]).toEqual([2, [tkA.id, tkB1.id]]);

    await expect(realToolHandler!({ ...scopeOf(tkC1), name: "kulo_collab_call", args: { request_id: "c-to-a", agent_id: "alpha", goal: "cycle", mode: "sync_wait" } })).rejects.toMatchObject({ code: "external_collaboration_depth_limit" });
    await expect(realToolHandler!({ ...scopeOf(tkB1), name: "kulo_collab_call", args: { request_id: "b-to-a", agent_id: "alpha", goal: "cycle" } })).rejects.toMatchObject({ code: "collab_cycle_detected" });
    await expect(realToolHandler!({ ...scopeOf(tkA), name: "kulo_collab_call", args: { request_id: "bad-to", agent_id: "beta", goal: "g", mode: "sync_wait", timeout_ms: 500 } })).rejects.toMatchObject({ code: "invalid_task_tool_arguments" });

    // Direct 3-hop ancestor cycle guard A->B->C->A + sync_wait error propagation
    const syncErrHandler = createExternalAgentToolHandler({
      read: async () => ({ ticket: { ...tkC1, collabDepth: 1, collabAncestors: ["alpha", "beta", "gamma"] }, role: { ...defaultRolePresets().coder!, allowSubagents: true }, maxSubagents: 4, children: {} }),
      agents: async () => ["alpha", "beta", "gamma", "delta"].map((id) => ({ id, label: id, whenToUse: id, readOnly: true, envId: "local", available: true })),
      report: async () => ({}), delegate: async () => ({}), inspect: async () => ({}),
      collabCall: async () => { throw new Error("sync_wait timed out"); },
    });
    await expect(syncErrHandler({ ...scopeOf(tkC1), name: "kulo_collab_call", args: { request_id: "hop3", agent_id: "alpha", goal: "cycle", mode: "sync_wait" } })).rejects.toMatchObject({ code: "external_collaboration_cycle" });
    await expect(syncErrHandler({ ...scopeOf(tkC1), name: "kulo_collab_call", args: { request_id: "sync-err", agent_id: "delta", goal: "timeout", mode: "sync_wait" } })).rejects.toThrow("timed out");

    // Parent stop cascading cleanup stops A -> B1, B2 -> C1, C2 cleanly
    expect((await fx.hub.stopTicket(tkA.id, "stop cascade", BG)).status).toBe("stopped");
    await waitFor(async () => {
      const st = await tickets();
      return [tkA.id, cB1.id, cB2.id, cC1.id, cC2.id].every((id) => st?.tickets[id]?.status === "stopped" && !st.tickets[id]?.cleanupPending);
    });
    expect([svc.hasActiveRuns, (await fx.hub.getBoardSnapshot()).slots.used]).toEqual([false, 0]);

    const abortCtl = new AbortController();
    abortCtl.abort();
    const commitFn = vi.fn(async (fn: () => Promise<unknown>) => fn());
    await pollExternalWorkerRun({
      envManager: fx.hub.envManager, uploads: new KuloUploadStore(j(root, "u2")), getMaxConcurrentWorkers: () => 2,
    }, { ticketId: "T-X", runEpoch: 1, promptOverride: null }, 0, {
      commit: commitFn, snapshot: async () => undefined, now: () => Date.now(), setTimer: () => () => {},
    } as never, { abortSignal: abortCtl.signal } as never);
    expect(commitFn).toHaveBeenCalledTimes(1);

    // Timeout settlement via pollExternalWorkerRun sets blocked report with preserved sessionId cleanly
    const toTicket: TicketRecord = {
      ...tkC1, id: "T-TO", status: "running", runEpoch: 1,
      externalExecution: { ...tkC1.externalExecution!, runId: "run-to" },
      delegation: { ...tkC1.delegation!, admission: { runId: "run-to", runEpoch: 1, sentAt: 1 } },
    };
    const toState = { tickets: { "T-TO": toTicket } };
    const projectState = await fx.hub.harness.snapshot(KuloProjectsDoc, BG);
    const settings = await fx.hub.harness.snapshot(KuloSettingsDoc, BG);
    const readDoc = async (doc: unknown) => doc === KuloProjectsDoc ? projectState : doc === KuloSettingsDoc ? settings : toState;
    const toCommit = vi.fn(async (fn: (tx: { doc: typeof readDoc }) => Promise<unknown>) => fn({ doc: readDoc }));
    await pollExternalWorkerRun({
      envManager: {
        getEnvDescriptor: () => makeEnvDescriptor({ id: "local", rootDir: ws }),
        getConnectionState: () => "online",
        requestExternalAgent: async () => ({ type: "run", run: fakeRun("run-to", "T-TO", { state: "uncertain", uncertainReason: "timeout", sessionId: "s-to", nextSequence: 2 }) }),
      } as never,
      uploads: new KuloUploadStore(j(root, "u3")), getMaxConcurrentWorkers: () => 2,
    }, { ticketId: "T-TO", runEpoch: 1, promptOverride: null }, 0, {
      commit: toCommit, snapshot: readDoc, now: () => Date.now(), setTimer: () => () => {},
    } as never, {} as never);
    expect(toTicket.latestReport?.state).toBe("blocked");
    expect(toTicket.latestReport?.summary).toContain("sessionId");
  });
});

describe("4. ExternalAgentService mid-run crash recovery & rapid cancel+close quiescence", () => {
  it("recovers from mid-run crash/restart and achieves rapid cancel+close quiescence", async () => {
    const root = useTempDir("kulo-ext-chaos-");
    const ws = j(root, "ws", "proj");
    fs.mkdirSync(ws, { recursive: true });
    const bin = makeExecutable(root, "bin/opencode", "#!/bin/sh\necho ok\n");
    const acp = createFakeAcpPipe({ autoFinish: false });
    const svc = new ExternalAgentService({
      envId: "local", rootDir: j(root, "ws"), projectRegistry: makeReg(root), pipeFactory: acp.pipeFactory,
    });
    registerCleanup(() => svc.close());
    const binding = { kind: "opencode" as const, envId: "local", executable: bin };

    await svc.request({ operation: "run", binding, taskId: "T-CRASH", runEpoch: 1, requestId: "run-crash-1", prompt: "work", cwd: ws, readOnly: true, allowSubagents: false, timeoutMs: 10_000 });
    await waitFor(() => acp.seenPrompts.length === 1);
    acp.latestPipe!.emit({
      jsonrpc: "2.0", id: 901, method: "session/request_permission",
      params: { sessionId: acp.latestSessionId, toolCall: { name: "bash", title: "Run ls" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] },
    });
    await waitFor(async () => {
      const r = await svc.request({ operation: "inspect", runId: "run-crash-1" });
      return r.type === "run" && r.run.permissions.length === 1;
    });
    acp.emitText("partial-before-crash");
    acp.crash(1);
    await waitFor(async () => {
      const r = await svc.request({ operation: "inspect", runId: "run-crash-1" });
      return r.type === "run" && r.run.state === "uncertain" && r.run.quiescent === true;
    });
    const crashedSnap = await svc.request({ operation: "inspect", runId: "run-crash-1" });
    expect(crashedSnap.type === "run" && crashedSnap.run).toMatchObject({ state: "uncertain", uncertainReason: "disconnect", quiescent: true, permissions: [] });
    expect(svc.hasActiveRuns).toBe(false);

    // Rapid cancel + close while pipeFactory is resolving concurrently (mid-launch)
    const slowPipeGate = createDeferred<void>();
    const slowAcp = createFakeAcpPipe({ autoFinish: false });
    const slowSvc = new ExternalAgentService({
      envId: "local", rootDir: j(root, "ws"), projectRegistry: makeReg(root),
      pipeFactory: async (spec) => { await slowPipeGate.promise; return slowAcp.pipeFactory(spec); },
    });
    registerCleanup(() => slowSvc.close());
    await slowSvc.request({ operation: "run", binding, taskId: "T-RAPID", runEpoch: 1, requestId: "run-rapid-1", prompt: "rapid", cwd: ws, readOnly: false, allowSubagents: false, timeoutMs: 10_000 });
    setTimeout(() => slowPipeGate.resolve(), 20);
    const [cancelRes, closeRes] = await Promise.all([slowSvc.request({ operation: "cancel", runId: "run-rapid-1" }), slowSvc.request({ operation: "close", runId: "run-rapid-1" })]);
    expect(cancelRes.type === "run" && closeRes.type === "run").toBe(true);
    if (closeRes.type === "run") expect(closeRes.run.quiescent).toBe(true);
    expect(slowSvc.hasActiveRuns).toBe(false);

    // Rapid cancel + close mid-initialize (pipe spawned, driver not yet assigned)
    const hangInitAcp = createFakeAcpPipe({ handlers: { initialize: () => {} } });
    let initPipeCleaned = false;
    const initSvc = new ExternalAgentService({
      envId: "local", rootDir: j(root, "ws"), projectRegistry: makeReg(root),
      pipeFactory: async (spec) => { const p = await hangInitAcp.pipeFactory(spec); return { ...p, cleanup: async () => { initPipeCleaned = true; return true; } }; },
    });
    registerCleanup(() => initSvc.close());
    await initSvc.request({ operation: "run", binding, taskId: "T-INIT-RACE", runEpoch: 1, requestId: "run-init-race", prompt: "init", cwd: ws, readOnly: false, allowSubagents: false, timeoutMs: 10_000 });
    await waitFor(() => hangInitAcp.pipes.length === 1);
    const [cInit, clInit] = await Promise.all([initSvc.request({ operation: "cancel", runId: "run-init-race" }), initSvc.request({ operation: "close", runId: "run-init-race" })]);
    expect(cInit.type === "run" && clInit.type === "run").toBe(true);
    if (clInit.type === "run") expect(clInit.run.quiescent).toBe(true);
    expect([initPipeCleaned, initSvc.hasActiveRuns]).toEqual([true, false]);

    // Immediate follow-up run on same workspace succeeds without "cleanup is pending" conflict
    const nextAcp = createFakeAcpPipe({ autoFinish: true });
    const nextSvc = new ExternalAgentService({ envId: "local", rootDir: j(root, "ws"), projectRegistry: makeReg(root), pipeFactory: nextAcp.pipeFactory });
    registerCleanup(() => nextSvc.close());
    await nextSvc.request({ operation: "run", binding, taskId: "T-NEXT", runEpoch: 1, requestId: "run-next-1", prompt: "ok", cwd: ws, readOnly: false, allowSubagents: false, timeoutMs: 10_000 });
    await waitFor(async () => {
      const r = await nextSvc.request({ operation: "inspect", runId: "run-next-1" });
      return r.type === "run" && r.run.state === "completed" && r.run.quiescent === true;
    });

    // Interrupted receipt on disk -> fresh ExternalAgentService.recover() settles uncertain + quiescent & cleans read_only clone
    const recDir = j(root, "rec");
    const recSvc1 = new ExternalAgentService({ envId: "local", rootDir: recDir, projectRegistry: makeReg(recDir), pipeFactory: acp.pipeFactory });
    const fakeRoClone = j(recDir, "ro-clone");
    fs.mkdirSync(fakeRoClone, { recursive: true });
    writeJson(j(recSvc1.rootDir, `${"a".repeat(64)}.json`), {
      version: 1, managedProcesses: true, fingerprint: "fp-rec", cwd: ws, executionCwd: fakeRoClone,
      workspaceMode: "read_only", executable: bin, readOnly: true,
      run: fakeRun("run-interrupted", "T-REC", { state: "running", quiescent: false, sessionId: "sess-rec-1" }),
    });
    await recSvc1.close();
    const recSvc2 = new ExternalAgentService({ envId: "local", rootDir: recDir, projectRegistry: makeReg(recDir), pipeFactory: acp.pipeFactory });
    registerCleanup(() => recSvc2.close());
    const recovered = await recSvc2.request({ operation: "inspect", runId: "run-interrupted" });
    expect(recovered.type === "run" && recovered.run).toMatchObject({ state: "uncertain", uncertainReason: "env_restart", quiescent: true });
    expect(fs.existsSync(fakeRoClone)).toBe(false);
  });
});
