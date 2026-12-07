import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, type ConversationId, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { FileError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { KuloHub } from "@kulo/hub";
import type { KuloHubConfigOverrides } from "../packages/hub/src/config.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import type { CapabilityConfigurationInput, MediaJobSource, ProjectView, SettingsAssistantContext } from "@kulo/protocol";
import { processFingerprint } from "../packages/env/src/worker-supervisor.js";
import { ExecutionFileError } from "../packages/hub/src/execution-files.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { createMediaExporter, type MediaExportOptions } from "../packages/hub/src/tools-media-export.js";
import { materializeSkill, type SkillToolsOptions } from "../packages/hub/src/tools-capability-setup.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { allUserText, createHubFixture, extractSystemText, isOrchestratorContext, reportTurn, textTurn, toolTurn,
} from "./helpers/hub-harness.js";
import { startEnvAgent } from "./helpers/net-ws-harness.js";
import { createGate, registerCleanup, stubEnv, useTempDir, waitFor, writeFile, writeTree } from "./helpers/temp-env.js";

const j = path.join;
const rd = (p: string) => fs.readFileSync(p, "utf8");
const SANDBOX = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const failCode = (p: Promise<unknown>, code: string, extra: Record<string, unknown> = {}) =>
  expect(p).rejects.toMatchObject({ code, ...extra });
const runSeq = async <T>(xs: readonly T[], fn: (x: T) => Promise<unknown>) => {
  for (const x of xs) {
    await fn(x);
  }
};
const fail = (m: string | Error): never => {
  throw typeof m === "string" ? new Error(m) : m;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const waitSig = (p: Promise<void>, opts: SimpleStreamOptions | undefined) =>
  Promise.race([p, new Promise<void>((r) => (opts?.signal?.aborted ? r() : opts?.signal?.addEventListener("abort", () => r(), { once: true })))]);
const isChildCtx = (ctx: TranscriptContext) => extractSystemText(ctx).includes("# Subagent Mandate —");
function spyRelease(hub: KuloHub, ws: string,
  onMatch: (run: () => ReturnType<KuloHub["envManager"]["releaseWorkerExecutionEnv"]>) => ReturnType<KuloHub["envManager"]["releaseWorkerExecutionEnv"]>,
) {
  const orig = hub.envManager.releaseWorkerExecutionEnv.bind(hub.envManager);
  const spy = vi.spyOn(hub.envManager, "releaseWorkerExecutionEnv").mockImplementation((...a) =>
    a[0] === "local" && (a[1] === ws || a[1].includes(`${path.sep}staged${path.sep}`)) ? onMatch(() => orig(...a)) : orig(...a));
  return { spy, orig };
}
type WorkerRespond = (ctx: TranscriptContext, opts: SimpleStreamOptions | undefined) => ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>>;
async function projectHubFx(respond: WorkerRespond, overrides: KuloHubConfigOverrides = {}) {
  const workerReqs: string[] = [];
  const baseCfg = (fx?: { stateDir: string; identityDir: string; localEnvRoot: string }): KuloHubConfigOverrides => ({
    maxConcurrentWorkers: 2, ...(fx ? { stateDir: fx.stateDir, identityDir: fx.identityDir, localEnvRoot: fx.localEnvRoot } : {}), ...overrides,
  });
  let fx = await createHubFixture({
    prefix: "kulo-pint-", modelId: "gpt-4o", enableLocalEnv: overrides.enableLocalEnv ?? true, config: baseCfg(),
    respond: async (ctx, call) => isOrchestratorContext(ctx) ? textTurn("收到。") : (workerReqs.push(allUserText(ctx)), respond(ctx, call.options)),
  });
  const reopen = async () => {
    fx = await createHubFixture({ modelId: "gpt-4o", models: fx.models, enableLocalEnv: overrides.enableLocalEnv ?? true, config: baseCfg(fx) });
    return fx.hub;
  };
  const project = async (name: string, deviceId = "local"): Promise<ProjectView> => {
    const ws = j(fx.dir, "projects", name);
    fs.mkdirSync(ws, { recursive: true });
    return fx.hub.projects.create({ commandId: `c:${deviceId}:${name}`, name, deviceId, workspaceDir: ws });
  };
  const state = () => fx.hub.harness.snapshot(KuloStateDoc, BG);
  const ticket = async (id: string) => (await fx.hub.inspectTicketDetail(id)).ticket;
  const dispatch = (commandId: string, over: Record<string, unknown> = {}) =>
    fx.hub.dispatchTicket({ commandId, title: commandId, goal: commandId, scope: "p", ...over });
  const waitTicket = (id: string, expected: string) => waitFor(async () => {
    const t = await ticket(id);
    t.status === "failed" && expected !== "failed" && fail(`Failed: ${JSON.stringify(t.latestReport)}`);
    return t.status === expected ? t : false;
  }, { timeoutMs: 12_000, label: `${id}->${expected}` });
  const restart = async () => {
    await fx.close();
    return reopen();
  };
  return {
    get dir() {
      return fx.dir;
    },
    get localEnvRoot() {
      return fx.localEnvRoot;
    },
    get hub() {
      return fx.hub;
    },
    startHttp: () => fx.startHttpServer(), close: () => fx.close(), workerReqs, project, state, ticket, dispatch, waitTicket, reopen, restart,
  };
}

describe.skipIf(!SANDBOX)("Hub project integration, boot & recovery races", () => {
  it("binds project & ordinary-topic work, handles timed pause & soft-delete/restore", async () => {
    const stages = new Map<string, number>();
    let dl = 0;
    let resAt = 0;
    let delReqs = 0;
    const f = await projectHubFx((ctx) => {
      const txt = allUserText(ctx);
      if (txt.includes("TIMED")) {
        const s = stages.get("t") ?? 0;
        stages.set("t", s + 1);
        return s === 0 ? toolTurn("kulo_wait", { reason: "time", detail: "定时", until: new Date((dl = Date.now() + 900)).toISOString() })
          : ((resAt = Date.now()), reportTurn("定时继续"));
      }
      if (txt.includes("DELWAIT")) {
        delReqs++;
        return toolTurn("kulo_wait", { reason: "user", detail: "确认" });
      }
      const key = txt.includes("ORD") ? "ordinary" : "project";
      const s = stages.get(key) ?? 0;
      stages.set(key, s + 1);
      return s === 0 ? toolTurn("write", { path: `${key}.txt`, content: `${key}\n` }) : reportTurn();
    });

    const p1 = await f.project("owned");
    eq(p1.workspaceDir.startsWith(f.localEnvRoot), false);
    const [top, ord] = [await f.hub.createTopic("项目", BG, p1.id), await f.hub.createTopic("普通", BG)];
    const c1 = await f.dispatch("P-W", { role: "coder", originConversationId: top.conversationId, workspaceMode: "staged" });
    await f.waitTicket(c1.id, "ready");
    eq(fs.existsSync(j(p1.workspaceDir, "project.txt")), false);
    await f.hub.applyStagedChanges({ commandId: "ap-1", ticketId: c1.id });
    eq(rd(j(p1.workspaceDir, "project.txt")), "project\n");

    const c2 = await f.dispatch("ORD", { role: "coder", originConversationId: ord.conversationId, projectId: p1.id, workspaceMode: "staged" });
    await f.waitTicket(c2.id, "ready");
    await f.hub.applyStagedChanges({ commandId: "ap-2", ticketId: c2.id });
    eq(rd(j(p1.workspaceDir, "ordinary.txt")), "ordinary\n");
    const det = await f.ticket(c1.id);
    eq([det.directoryId, det.scratchDir?.startsWith(p1.workspaceDir)], [p1.directoryId, false]);
    await failCode(f.dispatch("cd", { projectId: p1.id, envId: "other" }), "project_binding_conflict");
    await failCode(f.dispatch("cw", { projectId: p1.id, workspaceDir: f.dir }), "project_binding_conflict");

    const p2 = await f.project("del-p");
    const keep = j(p2.workspaceDir, "keep.txt");
    writeFile(keep, "keep");
    const t2 = await f.hub.createTopic("删", BG, p2.id);
    const [cDel, cTime] = [await f.dispatch("DELWAIT", { originConversationId: t2.conversationId }), await f.dispatch("TIMED", { originConversationId: top.conversationId })];
    await Promise.all([f.waitTicket(cDel.id, "waiting"), f.waitTicket(cTime.id, "waiting")]);
    const t0 = await f.ticket(cTime.id);
    eq([t0.waiting?.reason, (await f.hub.getBoardSnapshot()).slots.used], ["time", 0]);

    await failCode(f.hub.projects.remove(p2.id), "project_tasks_running");
    await f.hub.projects.remove(p2.id, { stopTasks: true });
    eq((await f.ticket(cDel.id)).status, "stopped");
    await f.hub.projects.restore(p2.id);

    await f.restart();
    await f.waitTicket(cTime.id, "ready");
    const t1 = await f.ticket(cTime.id);
    eq([t1.workerConversationId, t1.runEpoch > t0.runEpoch, resAt >= dl], [t0.workerConversationId, true, true]);
    eq([(await f.ticket(cDel.id)).status, delReqs, rd(keep)], ["stopped", 1, "keep"]);
    await expect(f.hub.steerTicket({ commandId: "late", ticketId: cDel.id, text: "go" })).rejects.toThrow(/stopped|closed/i);
  });

  it("resumes remote offline projects across restart while isolating disappeared directories", async () => {
    let stage = 0;
    const f = await projectHubFx(
      () => (stage++ === 0 ? toolTurn("write", { path: "resumed.txt", content: "remote ok\n" }) : reportTurn()),
      { enableLocalEnv: false, envTokens: { remote: "rem-tok" }, workerEnvIds: ["remote"] },);
    const remRoot = j(f.dir, "rem-rt");
    const startRem = async () => {
      const { server } = await f.startHttp();
      return startEnvAgent({ hubUrl: server.envWsUrl, envId: "remote", rootDir: remRoot, authToken: "rem-tok", reconnect: false });
    };
    const rem = await startRem();
    const [pA, pB] = [await f.project("gone-A", "remote"), await f.project("ok-B", "remote")];
    await rem.stop();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor("remote")?.online);

    const [cA, cB] = [await f.dispatch("off-A", { projectId: pA.id }), await f.dispatch("off-B", { role: "coder", projectId: pB.id, workspaceMode: "staged" })];
    await Promise.all([f.waitTicket(cA.id, "waiting"), f.waitTicket(cB.id, "waiting")]);
    eq((await f.ticket(cB.id)).waiting?.reason, "env");
    eq((await f.hub.projects.patch(pB.id, { name: "重命名B", expectedRevision: pB.revision })).grantRevision, pB.grantRevision);
    fs.renameSync(pA.workspaceDir, `${pA.workspaceDir}-mv`);

    await f.restart();
    eq((await f.hub.projects.get(pB.id)).name, "重命名B");
    await startRem();

    await f.waitTicket(cB.id, "ready");
    eq([(await f.ticket(cA.id)).status, (await f.hub.projects.list()).find((p) => p.id === pA.id)?.availability], ["waiting", "unavailable"]);
    await f.hub.applyStagedChanges({ commandId: "ap-rem", ticketId: cB.id });
    eq([rd(j(pB.workspaceDir, "resumed.txt")), (await f.hub.getBoardSnapshot()).slots.used], ["remote ok\n", 0]);
  });

  it("resumes local Env wait at boot and fences running collaboration trees + native processes", async () => {
    const f1 = await projectHubFx(() => reportTurn("重启完成"), { maxConcurrentWorkers: 1 });
    const p1 = await f1.project("boot-p");
    const t1 = await f1.hub.createTopic("等待", BG, p1.id);
    const desc = f1.hub.envManager.getEnvDescriptor.bind(f1.hub.envManager);
    const off = vi.spyOn(f1.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = desc(id);
      return v && id === "local" ? { ...v, online: false } : v;
    });
    const c1 = await f1.dispatch("boot-w", { role: "coder", originConversationId: t1.conversationId });
    await waitFor(async () => {
      const tk = (await f1.state())?.tickets[c1.id];
      return tk?.status === "waiting" && tk.waiting?.reason === "env" && tk.activeTaskId === undefined;
    });
    const parked = (await f1.state())!;
    await f1.close();
    off.mockRestore();
    await f1.reopen();
    expect((await f1.ticket(c1.id)).runEpoch).toBeGreaterThan(parked.tickets[c1.id]!.runEpoch);
    await f1.waitTicket(c1.id, "ready");

    let restarting = false;
    let childActive = false;
    let childStage = 0;
    let pid = 0;
    const resumeGate = createGate();
    const alive = () => {
      if (!pid) {
        return false;
      }
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ESRCH" ? false : fail(e as Error);
      }
    };
    const resumed: Array<{ child: boolean; alive: boolean; childActive: boolean }> = [];
    const f2 = await projectHubFx(async (ctx, opts) => {
      const child = isChildCtx(ctx);
      if (restarting) {
        const a = alive();
        a && execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid=,stat="], { encoding: "utf8" });
        resumed.push({ child, alive: a, childActive });
        if (child) {
          return textTurn("不应恢复");
        }
        await waitSig(resumeGate.promise, opts);
        return reportTurn("核对完成");
      }
      if (!child) {
        return toolTurn("kulo_subagent", { tasks: [{ name: "writer", role: "coder", goal: "写" }] });
      }
      if (childStage++ === 0) {
        return toolTurn("bash", {
          command: "/bin/bash -c 'echo $$ > old-writer.pid; while :; do printf x >> old-writer.log; /bin/sleep 0.05; done' </dev/null >/dev/null 2>&1 &",
        });
      }
      childActive = true;
      try {
        await waitSig(new Promise<void>(() => {}), opts);
        return textTurn("停止");
      } finally {
        childActive = false;
      } }, { maxConcurrentWorkers: 1 });
    registerCleanup(f2.hub.envManager.close.bind(f2.hub.envManager));
    const p2 = await f2.project("run-boot");
    const c2 = await f2.dispatch("run-b", { role: "coder", projectId: p2.id, workspaceMode: "staged" });
    let pidFile = "";
    await waitFor(async () => {
      const cwd = (await f2.state())?.tickets[c2.id]?.workspaceStaging?.stagedCwd;
      return Boolean(cwd) && ((pidFile = j(cwd!, "old-writer.pid")), childActive && fs.existsSync(pidFile));
    });
    eq(fs.existsSync(j(p2.workspaceDir, "old-writer.pid")), false);
    pid = Number(rd(pidFile).trim());
    eq([pid > 0, alive()], [true, true]);
    const fp = processFingerprint(pid);
    registerCleanup(() => {
      if (fp && processFingerprint(pid) === fp) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });
    const keepEnv = vi.spyOn(f2.hub.envManager, "close").mockResolvedValue();
    await f2.close();
    keepEnv.mockRestore();
    eq([childActive, alive()], [false, true]);
    restarting = true;
    await f2.reopen();
    await waitFor(async () => {
      const tk = (await f2.state())?.tickets[c2.id];
      return tk?.status === "waiting" && tk.cleanupPending === false;
    });
    eq([alive(), resumed.length], [false, 0]);
    const held = (await f2.state())!;
    mo(held.tickets[c2.id], { status: "waiting", cleanupPending: false, waiting: { reason: "user" } });
    eq(Object.values(held.subagents ?? {}).every((s) => s.state !== "running"), true);
    await f2.hub.steerTicket({ commandId: "cont", ticketId: c2.id, text: "继续。", decisionOptionId: "restart-continue" });
    await waitFor(() => resumed.some((r) => !r.child));
    eq(resumed.every((r) => !r.child && !r.alive && !r.childActive), true);
    resumeGate.resolve();
    await f2.waitTicket(c2.id, "ready");
    await f2.hub.closeTicket({ commandId: "disc", ticketId: c2.id, kind: "obsolete", reason: "丢弃" });
    expect((await f2.state())?.slots.writeHolders).not.toContain(c2.id);
  });

  it("serializes writable teammates alongside read-only teammates within one parent slot", async () => {
    const names = ["write-one", "write-two", "read-one", "read-two"] as const;
    const gates = new Map(names.map((n) => [n, createGate()]));
    const [started, active] = [new Set<string>(), new Set<string>()];
    let [maxW, maxR, pStage] = [0, 0, 0];
    let nextStarted = false;
    const f = await projectHubFx(async (ctx, opts) => {
      if (!isChildCtx(ctx)) {
        if (allUserText(ctx).includes("NEXT")) {
          nextStarted = true;
          return reportTurn();
        }
        const tasks = names.map((name) => ({ name, goal: `G:${name}`, role: name.startsWith("write") ? "coder" : "scout", scope: `src/${name}` }));
        return pStage++ === 0 ? toolTurn("kulo_subagent", { tasks }) : reportTurn("协作完成");
      }
      const name = names.find((n) => allUserText(ctx).includes(`G:${n}`))!;
      started.add(name);
      active.add(name);
      maxW = Math.max(maxW, [...active].filter((x) => x.startsWith("write")).length);
      maxR = Math.max(maxR, [...active].filter((x) => x.startsWith("read")).length);
      try {
        await waitSig(gates.get(name)!.promise, opts);
        return textTurn(`${name} ok`);
      } finally {
        active.delete(name);
      } }, { maxConcurrentWorkers: 1, maxSubagentsPerTicket: 4 });
    const p = await f.project("team");
    const par = await f.dispatch("PAR", { role: "architect", projectId: p.id });
    await waitFor(() => ["write-one", "read-one", "read-two"].every((n) => started.has(n)));
    const nxt = await f.dispatch("NEXT", { role: "coder", projectId: p.id });
    const st = (await f.state())!;
    const kids = Object.values(st.subagents ?? {}).filter((s) => s.ticketId === par.id);
    eq([started.has("write-two"), kids.find((k) => k.name === "write-two")?.state, nextStarted], [false, "queued", false]);
    eq([(await f.ticket(nxt.id)).status, st.slots.holders, st.slots.writeHolders, maxR], ["queued", [par.id], [par.id], 2]);
    gates.get("write-one")!.resolve();
    await waitFor(() => started.has("write-two"));
    eq([active.has("write-one"), active.has("read-one") && active.has("read-two"), maxW], [false, true, 1]);
    gates.forEach((g) => g.resolve());
    await f.waitTicket(nxt.id, "ready");
    eq([started.size, maxW, (await f.hub.getBoardSnapshot()).slots.used], [4, 1, 0]);
  });

  it("handles pause-reply race, throwing cleanup write-lock & cleanup retries", async () => {
    let turns = 0;
    const f1 = await projectHubFx(() => (turns++ === 0 ? toolTurn("kulo_wait", { reason: "user", detail: "继续？" }) : reportTurn()), { maxConcurrentWorkers: 1 });
    const p1 = await f1.project("pause-race");
    const cg = createGate();
    let gated = true;
    spyRelease(f1.hub, p1.workspaceDir, async (run) => {
      const r = await run();
      gated && await cg.promise;
      return r;
    });
    const c1 = await f1.dispatch("pr", { projectId: p1.id });
    await f1.waitTicket(c1.id, "pausing");
    await f1.hub.steerTicket({ commandId: "reply1", ticketId: c1.id, text: "resume-needle：同意" });
    gated = false;
    cg.resolve();
    await f1.waitTicket(c1.id, "ready");
    eq([turns, f1.workerReqs.filter((r) => r.includes("resume-needle")).length], [2, 1]);

    const f2 = await projectHubFx(
      (ctx) => (allUserText(ctx).includes("THROW") && !allUserText(ctx).includes("retry-needle") ? toolTurn("kulo_wait", { reason: "user", detail: "等待" }) : reportTurn()),
      { maxConcurrentWorkers: 1 },);
    const [pA, pB] = [await f2.project("cl-throw"), await f2.project("cl-ind")];
    const r2 = spyRelease(f2.hub, pA.workspaceDir, async () => Promise.reject(new Error("transport fail")));
    const cT = await f2.dispatch("THROW", { projectId: pA.id });
    await f2.waitTicket(cT.id, "waiting");
    await (await f2.hub.harness.conversation((await f2.ticket(cT.id)).workerConversationId as ConversationId, BG))!.waitForIdle(BG);
    const stT = (await f2.state())!;
    eq([stT.tickets[cT.id]?.cleanupPending, stT.slots.holders.includes(cT.id), stT.slots.writeHolders?.includes(cT.id)], [true, false, true]);
    const [cS, cI] = [await f2.dispatch("cs", { projectId: pA.id }), await f2.dispatch("ci", { projectId: pB.id })];
    await f2.waitTicket(cI.id, "ready");
    eq((await f2.ticket(cS.id)).status, "queued");
    r2.spy.mockImplementation(r2.orig);
    await f2.hub.steerTicket({ commandId: "ret", ticketId: cT.id, text: "retry-needle" });
    await Promise.all([f2.waitTicket(cS.id, "ready"), f2.waitTicket(cT.id, "ready")]);
    eq([(await f2.ticket(cT.id)).cleanupPending, f2.workerReqs.filter((r) => r.includes("retry-needle")).length], [false, 1]);

    let [tTurns, tDl] = [0, 0];
    let blocked = true;
    const f3 = await projectHubFx((ctx) => (allUserText(ctx).includes("TWAIT") && tTurns++ === 0
        ? toolTurn("kulo_wait", { reason: "time", detail: "清", until: new Date((tDl = Date.now() + 350)).toISOString() }) : reportTurn()),
      { maxConcurrentWorkers: 1, envTokens: { obs: "obs-tok" } },);
    const p3 = await f3.project("cl-retry");
    spyRelease(f3.hub, p3.workspaceDir, async (run) => ({ cleanupPending: blocked || (await run()).cleanupPending }));
    const cW = await f3.dispatch("TWAIT", { projectId: p3.id });
    await f3.waitTicket(cW.id, "waiting");
    const parkedW = await f3.ticket(cW.id);
    await waitFor(async () => (await f3.hub.harness.commit((tx) => tx.task(parkedW.activeTaskId as never), BG))?.state.status === "terminal");
    eq([Date.now() >= tDl, (await f3.ticket(cW.id)).cleanupPending], [true, true]);
    blocked = false;
    const { server } = await f3.startHttp();
    await startEnvAgent({ hubUrl: server.envWsUrl, envId: "obs", rootDir: j(f3.dir, "obs"), authToken: "obs-tok", reconnect: false });
    await f3.waitTicket(cW.id, "ready");
    blocked = true;
    const cDone = await f3.dispatch("D1", { projectId: p3.id });
    await f3.waitTicket(cDone.id, "ready");
    eq((await f3.ticket(cDone.id)).cleanupPending, true);
    const cNext = await f3.dispatch("D2", { projectId: p3.id });
    eq((await f3.ticket(cNext.id)).status, "queued");
    blocked = false;
    await f3.waitTicket(cNext.id, "ready");
    eq((await f3.ticket(cDone.id)).cleanupPending, false);
  });
});

describe("execution transfers (media export & skill materialization)", () => {
  async function txFx() {
    const dir = useTempDir("kulo-tx-");
    const [ws, scratch] = [j(dir, "ws"), j(dir, "scratch")];
    [ws, scratch].forEach((d) => fs.mkdirSync(d));
    const env = new NodeExecutionEnv({ cwd: ws });
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => h.close(BG));
    const uploads = new KuloUploadStore(j(dir, "hub-uploads"));
    const bytes = Buffer.alloc(700_000, "x");
    const asset = uploads.saveUpload({ name: "gen.txt", mimeType: "text/plain", bytes, ownerId: "agent:12" });
    const source: MediaJobSource = { conversationId: 12, topicId: "root", ticketId: "t1", projectId: "p1", envId: "remote", runEpoch: 1, readOnly: false };
    let active = true;
    const assertActive = vi.fn(async () => void (!active && fail(new ExecutionFileError(403, "execution_revoked", "已撤销"))));
    const validateInput = vi.fn(async (id: string, sc: MediaJobSource) =>
      void (!uploads.canReadUpload(id, `agent:${sc.conversationId}`, () => false) && fail(new ExecutionFileError(403, "asset_denied", "无权"))));
    const opts: MediaExportOptions = { scope: async () => source, assertActive, validateInput, uploads: () => uploads, harness: () => h };
    const exporter = createMediaExporter(opts);
    const api = { env, conversationId: 12, callId: "exp-1" } as unknown as ToolExecutionApi;
    const exp = (p: string, over: Record<string, unknown> = {}, callId = "exp-1", fresh = false) =>
      (fresh ? createMediaExporter(opts) : exporter)({ asset_id: asset.id, path: p, ...over }, { ...api, callId } as ToolExecutionApi, BG);
    const skills = new KuloSkills({ harness: h, stateDir: j(dir, "hub-priv") });
    await skills.initialize();
    const skillOpts: SkillToolsOptions = { get: () => skills, audience: () => "worker", executionScope: async () => ({ scratchDir: scratch, assertActive }) };
    const skillSrc = (dep = "node") => {
      const s = j(dir, "test-skill");
      writeTree(s, {
        "SKILL.md": `---\nname: test-skill\ndescription: Task.\nmetadata:\n  kulo-dependencies: ${dep}\n---\nUse.\n`,
        "scripts/run.mjs": ["throw new Error('no run');\n", 0o755],
      });
      return s;
    };
    return { dir, ws, scratch, env, h, uploads, bytes, source, api, exp, skills, skillOpts, skillSrc, revoke: () => void (active = false) };
  }

  it("transfers bounded media chunks, guards overwrites/paths/revocation & reconciles receipts", async () => {
    const f = await txFx();
    const app = vi.spyOn(f.env, "appendFile");
    const out = "assets/out.txt";
    const r1 = await f.exp(out);
    eq([r1.path, r1.path.includes("hub-uploads"), fs.readFileSync(r1.path).equals(f.bytes)], [j(f.ws, out), false, true]);
    eq([app.mock.calls.map((c) => (c[1] as Uint8Array).length), (await f.exp(out, {}, "exp-1", true)).reused, app.mock.calls.length], [[262_144, 262_144, 175_712], true, 3]);
    await failCode(f.exp("two.txt"), "media_export_command_conflict");
    writeFile(r1.path, "edited");
    await failCode(f.exp(out), "media_export_target_changed");

    writeFile(j(f.ws, "ex.txt"), "keep");
    await failCode(f.exp("ex.txt", {}, "c2"), "execution_file_exists");
    await f.exp("ex.txt", { overwrite: true }, "c3");
    eq(fs.readFileSync(j(f.ws, "ex.txt")).equals(f.bytes), true);

    const flush = f.env.flushFile.bind(f.env);
    const spyFlush = (after: () => void) => vi.spyOn(f.env, "flushFile").mockImplementationOnce(async (...a) => {
      const res = await flush(...a);
      after();
      return res;
    });
    spyFlush(() => writeFile(j(f.ws, "race.txt"), "conc"));
    await failCode(f.exp("race.txt", {}, "c4"), "execution_file_exists");
    eq(fs.readdirSync(f.ws).filter((n) => n.endsWith(".partial")), []);

    fs.symlinkSync(f.dir, j(f.ws, "lnk"));
    const priv = f.uploads.saveUpload({ name: "p.txt", mimeType: "text/plain", bytes: Buffer.from("p"), ownerId: "agent:99" });
    await runSeq([["../out.txt", {}, "c5", false, "invalid_execution_path"],
      ["lnk/o.txt", {}, "c6", false, "execution_symlink_denied"], ["ro.txt", {}, "c7", true, "media_export_scope_denied"],
      ["p.txt", { asset_id: priv.id }, "c8", false, "asset_denied"],
    ] as const, ([p, over, id, ro, code]) => ((f.source.readOnly = ro), failCode(f.exp(p, over, id), code)));

    const commit = f.h.commit.bind(f.h);
    let cc = 0;
    const cSpy = vi.spyOn(f.h, "commit").mockImplementation(async (...a) => (++cc === 2 ? fail("receipt gap") : commit(...a)));
    await expect(f.exp("rcpt.txt", {}, "c9")).rejects.toThrow("receipt gap");
    cSpy.mockRestore();
    eq((await f.exp("rcpt.txt", {}, "c9", true)).reused, true);
    const fdSpy = vi.spyOn(f.env, "flushDir");
    fdSpy.mockResolvedValueOnce({ ok: false, error: new FileError("not_supported", "old daemon") });
    eq((await f.exp("compat.txt", {}, "c11")).reused, false);
    eq([fdSpy.mock.calls.at(-1)?.[0], fs.readFileSync(j(f.ws, "compat.txt")).equals(f.bytes)], [f.ws, true]);

    const rmSpy = vi.spyOn(f.env, "remove");
    fdSpy.mockResolvedValueOnce({ ok: false, error: new FileError("io_error", "dir fsync failed") });
    await failCode(f.exp("dirfail.txt", {}, "c12"), "io_error");
    eq([rmSpy.mock.calls.length, fs.readFileSync(j(f.ws, "dirfail.txt")).equals(f.bytes)], [0, true]);
    fdSpy.mockRestore();
    rmSpy.mockRestore();

    spyFlush(() => f.revoke());
    await failCode(f.exp("stop.txt", {}, "c10"), "execution_revoked");
    eq(fs.existsSync(j(f.ws, "stop.txt")), false);
  });

  it("materializes pinned skills into scratch, checks dependencies & blocks settings/envless", async () => {
    const f = await txFx();
    const mat = (inp: { id: string; version?: string }, opts = f.skillOpts, api = f.api) => materializeSkill(opts, inp, api, BG);
    const imp = await f.skills.manage({ action: "import", source: f.skillSrc(), commandId: "i1" });
    const sk = imp.skills.find((e) => e.name === "test-skill")!;
    const res = await mat({ id: sk.id, version: sk.version });
    const sc = res.files.find((e) => e.resource === "scripts/run.mjs")!;
    eq([res.directory.startsWith(f.scratch), sc.path.startsWith(f.scratch), fs.statSync(sc.path).mode & 0o777], [true, true, 0o500]);
    eq([(await mat({ id: sk.id, version: sk.version })).directory, fs.readdirSync(f.ws)], [res.directory, []]);
    f.skillSrc("kulo-missing-bin-92fe1");
    await f.skills.manage({ action: "update", id: sk.id, commandId: "u1" });
    await failCode(mat({ id: sk.id }), "skill_dependency_missing");
    eq((await mat({ id: sk.id, version: sk.version })).version, sk.version);
    const deny = "skill_materialize_scope_denied";
    await failCode(mat({ id: "image-generation" }, { ...f.skillOpts, audience: () => "settings" }), deny);
    await failCode(mat({ id: "image-generation" }, f.skillOpts, { ...f.api, env: undefined } as ToolExecutionApi), deny);
  });
});

describe("capability & skill workspace undo", () => {
  const ctx: SettingsAssistantContext = { module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "undo-client" };
  const KEY = "synthetic-workspace-undo-key";
  const ADAPTER = "openai-image";
  const SK_HTML = "interactive-html";
  const NO_UNDO = { status: "applied", canUndo: false };

  async function undoFx(dir?: string) {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : exists(p)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
    const root = dir ?? useTempDir("kulo-undo-");
    let respond = () => textTurn("已处理。");
    const fx = await createHubFixture({
      modelId: "undo-model", withTitleRouter: true, respond: () => respond(), enableLocalEnv: false, config: {
        stateDir: j(root, "state"), identityDir: j(root, "id"), localEnvRoot: j(root, "rt"),
        model: { defaultProvider: "openai", defaultModel: "undo-model", thinkingLevel: "off", apiKey: "" }, }, });
    const hub = fx.hub;
    let n = 0;
    const runTool = async (id: string, name: string, args: Record<string, unknown>) => {
      let phase = 0;
      respond = () => (++phase === 1 ? toolTurn("kulo_capabilities_read", {}, `r-${++n}`) : phase === 2 ? toolTurn(name, args, id) : textTurn("ok"));
      await hub.settingsAssistant.send("配置", ctx, `req-${++n}`);
      return waitFor(async () => {
        const s = await hub.settingsAssistant.getSnapshot();
        return phase >= 3 && !s.live.busy ? s.actions.find((a) => a.id === id) : undefined;
      });
    };
    const cfgTool = (id: string, body: Record<string, unknown>) => runTool(id, "kulo_capability_configure", { config: JSON.stringify(body) });
    const editCap = (id: string, capId: string, name: string, extra: Record<string, unknown> = {}) =>
      cfgTool(id, { id: capId, name, adapter: ADAPTER, modelId: "gpt-image-2.6-flare", ...extra });
    const mngTool = (id: string, capId: string, action: string) => runTool(id, "kulo_capability_manage", { id: capId, action });
    const skTool = (id: string, skId: string, action: string, extra: Record<string, unknown> = {}) => runTool(id, "kulo_skill_manage", { id: skId, action, ...extra });
    const decide = (id: string, d: "undo" | "reject" = "undo", cl = ctx.clientId) => hub.settingsAssistant.decide(id, d, cl);
    const cfg = (commandId: string, extra: Partial<CapabilityConfigurationInput> = {}) =>
      hub.capabilities.configure({ commandId, name: "原名称", adapter: ADAPTER, modelId: "gpt-image-2.6-flare", ...extra });
    const auth = async (id: string, secret = KEY) => {
      const inp = await hub.capabilities.requestInput(id, "secret", ctx.clientId);
      await hub.capabilities.submitInput(inp.id, ctx.clientId, { secret });
    };
    const capSnap = () => hub.capabilities.snapshot();
    const capBy = async (id: string) => (await capSnap()).capabilities.find((c) => c.id === id);
    const skSnap = () => hub.skills.snapshot();
    return { hub, root, close: fx.close, cfgTool, editCap, mngTool, skTool, decide, cfg, auth, capSnap, capBy, skSnap };
  }

  it("undoes preferences/enable, blocks unsafe/foreign actions, recovers receipt gap & restart", async () => {
    const f = await undoFx();
    const cap = await f.cfg("c-prefs");
    await f.auth(cap.id);
    const conn = await f.hub.capabilities.connection(cap.connectionId);
    mo(await f.editCap("prefs", cap.id, "修改后", { allowTaskGeneration: false, maxOutputs: 2 }), { status: "applied", canUndo: true, requiresConfirmation: false });
    await expect(f.decide("prefs", "undo", "foreign")).rejects.toThrow("另一台浏览器");
    await Promise.all([f.decide("prefs"), f.decide("prefs")]);
    mo(await f.capBy(cap.id), { name: "原名称", allowTaskGeneration: true, maxOutputs: 1, enabled: true });
    eq([await f.hub.capabilities.connection(cap.connectionId), await f.hub.capabilities.apiKey(cap.connectionId)], [conn, KEY]);
    const rev = (await f.capSnap()).revision;
    mo(await f.editCap("prefs", cap.id, "修改后", { allowTaskGeneration: false, maxOutputs: 2 }), { status: "undone", canUndo: false });
    eq((await f.capSnap()).revision, rev);
    expect(JSON.stringify(await f.hub.harness.snapshot(SettingsAssistantDoc, BG))).not.toContain(KEY);

    const sec = await f.cfg("c-sec", { name: "备用", enabled: false });
    mo(await f.mngTool("en-sec", sec.id, "enable"), { canUndo: true });
    await f.decide("en-sec");
    mo(await f.capBy(sec.id), { enabled: false, isDefault: false });
    mo(await f.mngTool("dis-pri", cap.id, "disable"), { canUndo: false });
    await runSeq([["mod-ch", "m", { modelId: "gpt-image-1.5" }],
      ["org-ch", "o", { modelId: "gpt-image-1.5", baseUrl: "https://other.example/v1" }],
      ["def-ch", "d", { modelId: "gpt-image-1.5", baseUrl: "https://other.example/v1", isDefault: true }],
    ] as const, async ([id, name, extra]) => mo(await f.editCap(id, sec.id, name, extra), NO_UNDO));
    mo(await f.cfgTool("new-c", { name: "新增", adapter: "gemini-image", modelId: "gemini-2.5-flash-image" }), NO_UNDO);
    mo(await f.mngTool("rem-c", cap.id, "remove"), { status: "pending", canUndo: false, requiresConfirmation: true });
    await f.decide("rem-c", "reject");

    const f2 = await undoFx();
    await f2.cfg("ack-1");
    const s2 = await f2.cfg("ack-2");
    const origSet = f2.hub.capabilities.setEnabled.bind(f2.hub.capabilities);
    vi.spyOn(f2.hub.capabilities, "setEnabled").mockImplementationOnce(async (...a) => {
      await origSet(...a);
      throw new Error("receipt gap");
    });
    mo(await f2.mngTool("ack-gap", s2.id, "disable"), { status: "failed", canUndo: false });
    mo(await f2.mngTool("ack-gap", s2.id, "disable"), { status: "applied", canUndo: true });
    await f2.decide("ack-gap");
    eq((await f2.capBy(s2.id))?.enabled, true);

    mo(await f2.editCap("ed-rst", s2.id, "重启前"), { canUndo: true });
    await f2.close();
    const re = await undoFx(f2.root);
    re.hub.settingsAssistant.updateContext(ctx);
    await re.decide("ed-rst");
    eq((await re.capBy(s2.id))?.name, "原名称");
    const foreign = { ...ctx, clientId: "foreign" };
    re.hub.settingsAssistant.updateContext(foreign);
    await re.hub.harness.commit(async (tx) => void ((await tx.doc(SettingsAssistantDoc)).turnContext = foreign), BG);
    const fn = vi.fn();
    await expect(re.hub.settingsAssistant.workspaceAction("ed-rst", "覆盖", [], fn)).rejects.toThrow("另一台浏览器");
    expect(fn).not.toHaveBeenCalled();
  });

  it("enforces stale CAS on target/catalog/credential changes & skill undo/builtin guards", async () => {
    await runSeq(["target", "catalog", "credential"] as const, async (ch) => {
      const f = await undoFx();
      const cap = await f.cfg(`stale-${ch}`);
      await f.auth(cap.id);
      mo(await f.editCap("ed-s", cap.id, "改"), { canUndo: true });
      await (ch === "target" ? f.cfg("later", { id: cap.id, expectedRevision: (await f.capBy(cap.id))!.revision, name: "并发" })
        : ch === "catalog" ? f.cfg("later-cat", { name: "新增" }) : f.auth(cap.id, "synthetic-replacement-key"));
      const later = await f.capSnap();
      await failCode(f.decide("ed-s"), "capability_revision_conflict", { status: 409 });
      eq(await f.capSnap(), later);
    });
    const s = await undoFx();
    mo(await s.skTool("dis-sk", SK_HTML, "disable"), { status: "applied", canUndo: true });
    await Promise.all([s.decide("dis-sk"), s.decide("dis-sk")]);
    eq((await s.skSnap()).skills.find((x) => x.id === SK_HTML)?.enabled, true);
    mo(await s.skTool("dis-sk2", SK_HTML, "disable"), { canUndo: true });
    await s.hub.skills.manage({ commandId: "conc", id: "genui-cards", action: "disable", expectedRevision: (await s.skSnap()).revision });
    await failCode(s.decide("dis-sk2"), "skill_revision_conflict", { status: 409 });
    mo(await s.skTool("sc-sk", SK_HTML, "enable", { audiences: ["chat"] }), NO_UNDO);
    mo(await s.skTool("hid-sk", "image-generation", "disable"), { status: "failed", canUndo: false });
    await failCode(s.hub.skills.manage({ id: "genui-cards", action: "remove", commandId: "rm-bi", expectedRevision: (await s.skSnap()).revision }), "builtin_skill_managed");
  });
});
