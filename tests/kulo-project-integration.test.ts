import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, type ConversationId, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { KuloEnvAgent } from "@kulo/env";
import { KuloStateDoc, startKuloHubServer, type KuloHubConfigOverrides } from "@kulo/hub";
import type { CapabilityConfigurationInput, MediaJobSource, ProjectView, SettingsAssistantContext } from "@kulo/protocol";
import { processFingerprint } from "../packages/env/src/worker-supervisor.js";
import { ExecutionFileError } from "../packages/hub/src/execution-files.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { createMediaExporter, type MediaExportOptions } from "../packages/hub/src/tools-media-export.js";
import { materializeSkill, type SkillToolsOptions } from "../packages/hub/src/tools-skills.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import {
  allUserText, createScriptedModels, isOrchestratorContext, reportTurn, textTurn, toolTurn,
} from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const BG = BACKGROUND_CONTEXT;
const SANDBOX = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((r) => {
    release = r;
  });
  registerCleanup(() => release());
  return { promise, release };
}

const waitSig = (p: Promise<void>, opts: SimpleStreamOptions | undefined) =>
  Promise.race([p, new Promise<void>((r) => {
    if (opts?.signal?.aborted) r();
    else opts?.signal?.addEventListener("abort", () => r(), { once: true });
  })]);

const isChildCtx = (ctx: TranscriptContext) =>
  JSON.stringify(ctx.messages.filter((m) => m.role === "system")).includes("# Subagent Mandate —");

type WorkerRespond = (ctx: TranscriptContext, opts: SimpleStreamOptions | undefined) =>
  ReturnType<typeof textTurn> | Promise<ReturnType<typeof textTurn>>;

async function projectHubFx(respond: WorkerRespond, overrides: KuloHubConfigOverrides = {}) {
  const dir = useTempDir("kulo-pint-");
  const workerReqs: string[] = [];
  const sc = createScriptedModels({
    modelId: "gpt-4o",
    respond: async (ctx, call) => {
      if (isOrchestratorContext(ctx)) return textTurn("收到。");
      workerReqs.push(allUserText(ctx));
      return respond(ctx, call.options);
    },
  });
  const config: KuloHubConfigOverrides = {
    stateDir: path.join(dir, "hub"), localEnvRoot: path.join(dir, "local"), identityDir: path.join(dir, "id"),
    authToken: HUB_TEST_ADMIN_TOKEN, maxConcurrentWorkers: 2, watchdogMinutes: 0,
    memory: { enabled: false } as KuloHubConfigOverrides["memory"],
    model: { baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", defaultModel: "gpt-4o", thinkingLevel: "off" },
    ...overrides,
  };
  let hub = await openTestHub({ config, models: sc.models });
  registerCleanup(async () => hub.close());
  const reopen = async () => {
    hub = await openTestHub({ config, models: sc.models });
    return hub;
  };
  const project = async (name: string, deviceId = "local"): Promise<ProjectView> => {
    const ws = path.join(dir, "projects", name);
    fs.mkdirSync(ws, { recursive: true });
    return hub.projects.create({ commandId: `c:${deviceId}:${name}`, name, deviceId, workspaceDir: ws });
  };
  const state = () => hub.harness.snapshot(KuloStateDoc, BG);
  const ticket = async (id: string) => (await hub.inspectTicketDetail(id)).ticket;
  const dispatch = (commandId: string, over: Record<string, unknown> = {}) =>
    hub.dispatchTicket({ commandId, title: commandId, goal: commandId, scope: "p", ...over });
  const waitTicket = (id: string, expected: string) => waitFor(async () => {
    const t = await ticket(id);
    if (t.status === "failed" && expected !== "failed") throw new Error(`Failed: ${JSON.stringify(t.latestReport)}`);
    return t.status === expected ? t : false;
  }, { timeoutMs: 12_000, label: `${id}->${expected}` });
  return {
    dir, config, workerReqs, project, state, ticket, dispatch, waitTicket, reopen,
    close: () => hub.close(),
    get hub() {
      return hub;
    },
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
        if (s === 0) {
          dl = Date.now() + 900;
          return toolTurn("kulo_wait", { reason: "time", detail: "定时", until: new Date(dl).toISOString() });
        }
        resAt = Date.now();
        return reportTurn("定时继续");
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
    expect(p1.workspaceDir.startsWith(f.config.localEnvRoot!)).toBe(false);
    const top = await f.hub.createTopic("项目", BG, p1.id);
    const c1 = await f.dispatch("P-W", { role: "coder", originConversationId: top.conversationId, workspaceMode: "staged" });
    await f.waitTicket(c1.id, "ready");
    expect(fs.existsSync(path.join(p1.workspaceDir, "project.txt"))).toBe(false);
    await f.hub.applyStagedChanges({ commandId: "ap-1", ticketId: c1.id });
    expect(fs.readFileSync(path.join(p1.workspaceDir, "project.txt"), "utf8")).toBe("project\n");

    const ord = await f.hub.createTopic("普通", BG);
    const c2 = await f.dispatch("ORD", { role: "coder", originConversationId: ord.conversationId, projectId: p1.id, workspaceMode: "staged" });
    await f.waitTicket(c2.id, "ready");
    await f.hub.applyStagedChanges({ commandId: "ap-2", ticketId: c2.id });
    expect(fs.readFileSync(path.join(p1.workspaceDir, "ordinary.txt"), "utf8")).toBe("ordinary\n");
    const det = await f.ticket(c1.id);
    expect([det.directoryId, det.scratchDir?.startsWith(p1.workspaceDir)]).toEqual([p1.directoryId, false]);
    await expect(f.dispatch("cd", { projectId: p1.id, envId: "other" })).rejects.toMatchObject({ code: "project_binding_conflict" });
    await expect(f.dispatch("cw", { projectId: p1.id, workspaceDir: f.dir })).rejects.toMatchObject({ code: "project_binding_conflict" });

    const p2 = await f.project("del-p");
    const keep = path.join(p2.workspaceDir, "keep.txt");
    fs.writeFileSync(keep, "keep");
    const t2 = await f.hub.createTopic("删", BG, p2.id);
    const cDel = await f.dispatch("DELWAIT", { originConversationId: t2.conversationId });
    const cTime = await f.dispatch("TIMED", { originConversationId: top.conversationId });
    await f.waitTicket(cDel.id, "waiting");
    await f.waitTicket(cTime.id, "waiting");
    const t0 = await f.ticket(cTime.id);
    expect([t0.waiting?.reason, (await f.hub.getBoardSnapshot()).slots.used]).toEqual(["time", 0]);

    await expect(f.hub.projects.remove(p2.id)).rejects.toMatchObject({ code: "project_tasks_running" });
    await f.hub.projects.remove(p2.id, { stopTasks: true });
    expect((await f.ticket(cDel.id)).status).toBe("stopped");
    await f.hub.projects.restore(p2.id);

    await f.close();
    await f.reopen();
    await f.waitTicket(cTime.id, "ready");
    const t1 = await f.ticket(cTime.id);
    expect([t1.workerConversationId, t1.runEpoch > t0.runEpoch, resAt >= dl]).toEqual([t0.workerConversationId, true, true]);
    expect([(await f.ticket(cDel.id)).status, delReqs, fs.readFileSync(keep, "utf8")]).toEqual(["stopped", 1, "keep"]);
    await expect(f.hub.steerTicket({ commandId: "late", ticketId: cDel.id, text: "go" })).rejects.toThrow(/stopped|closed/i);
  });

  it("resumes remote offline projects across restart while isolating disappeared directories", async () => {
    let stage = 0;
    const f = await projectHubFx(
      () => (stage++ === 0 ? toolTurn("write", { path: "resumed.txt", content: "remote ok\n" }) : reportTurn()),
      { enableLocalEnv: false, envTokens: { remote: "rem-tok" }, workerEnvIds: ["remote"] },
    );
    const remRoot = path.join(f.dir, "rem-rt");
    let srv = await startKuloHubServer(f.hub, { host: "127.0.0.1", port: 0 });
    let rem = new KuloEnvAgent({ hubUrl: srv.envWsUrl, envId: "remote", rootDir: remRoot, authToken: "rem-tok", reconnect: false });
    registerCleanup(async () => {
      await rem.stop();
      await srv.close();
    });
    await rem.start();
    const pA = await f.project("gone-A", "remote");
    const pB = await f.project("ok-B", "remote");
    await rem.stop();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor("remote")?.online);

    const cA = await f.dispatch("off-A", { projectId: pA.id });
    const cB = await f.dispatch("off-B", { role: "coder", projectId: pB.id, workspaceMode: "staged" });
    await f.waitTicket(cA.id, "waiting");
    await f.waitTicket(cB.id, "waiting");
    expect((await f.ticket(cB.id)).waiting?.reason).toBe("env");
    const ren = await f.hub.projects.patch(pB.id, { name: "重命名B", expectedRevision: pB.revision });
    expect(ren.grantRevision).toBe(pB.grantRevision);
    fs.renameSync(pA.workspaceDir, `${pA.workspaceDir}-mv`);

    await srv.close();
    await f.close();
    await f.reopen();
    expect((await f.hub.projects.get(pB.id)).name).toBe("重命名B");
    srv = await startKuloHubServer(f.hub, { host: "127.0.0.1", port: 0 });
    rem = new KuloEnvAgent({ hubUrl: srv.envWsUrl, envId: "remote", rootDir: remRoot, authToken: "rem-tok", reconnect: false });
    await rem.start();

    await f.waitTicket(cB.id, "ready");
    expect((await f.ticket(cA.id)).status).toBe("waiting");
    expect((await f.hub.projects.list()).find((p) => p.id === pA.id)?.availability).toBe("unavailable");
    await f.hub.applyStagedChanges({ commandId: "ap-rem", ticketId: cB.id });
    expect(fs.readFileSync(path.join(pB.workspaceDir, "resumed.txt"), "utf8")).toBe("remote ok\n");
    expect((await f.hub.getBoardSnapshot()).slots.used).toBe(0);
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
    const resumeGate = gate();
    const alive = () => {
      if (!pid) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw e;
      }
    };
    const resumed: Array<{ child: boolean; alive: boolean; childActive: boolean }> = [];
    const f2 = await projectHubFx(async (ctx, opts) => {
      const child = isChildCtx(ctx);
      if (restarting) {
        const a = alive();
        if (a) execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid=,stat="], { encoding: "utf8" });
        resumed.push({ child, alive: a, childActive });
        if (child) return textTurn("不应恢复");
        await waitSig(resumeGate.promise, opts);
        return reportTurn("核对完成");
      }
      if (!child) return toolTurn("kulo_subagent", { tasks: [{ name: "writer", role: "coder", goal: "写" }] });
      if (childStage++ === 0) {
        const cmd = "/bin/bash -c 'echo $$ > old-writer.pid; while :; do printf x >> old-writer.log; /bin/sleep 0.05; done' </dev/null >/dev/null 2>&1 &";
        return toolTurn("bash", { command: cmd });
      }
      childActive = true;
      try {
        await waitSig(new Promise<void>(() => {}), opts);
        return textTurn("停止");
      } finally {
        childActive = false;
      }
    }, { maxConcurrentWorkers: 1 });
    const closeOldEnv = f2.hub.envManager.close.bind(f2.hub.envManager);
    registerCleanup(closeOldEnv);
    const p2 = await f2.project("run-boot");
    const c2 = await f2.dispatch("run-b", { role: "coder", projectId: p2.id, workspaceMode: "staged" });
    let pidFile = "";
    await waitFor(async () => {
      const cwd = (await f2.state())?.tickets[c2.id]?.workspaceStaging?.stagedCwd;
      if (!cwd) return false;
      pidFile = path.join(cwd, "old-writer.pid");
      return childActive && fs.existsSync(pidFile);
    });
    expect(fs.existsSync(path.join(p2.workspaceDir, "old-writer.pid"))).toBe(false);
    pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect([pid > 0, alive()]).toEqual([true, true]);
    const fp = processFingerprint(pid);
    registerCleanup(() => {
      if (fp && processFingerprint(pid) === fp) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // exited
        }
      }
    });

    const keepEnv = vi.spyOn(f2.hub.envManager, "close").mockResolvedValue();
    await f2.close();
    keepEnv.mockRestore();
    expect([childActive, alive()]).toEqual([false, true]);
    restarting = true;
    await f2.reopen();
    await waitFor(async () => {
      const tk = (await f2.state())?.tickets[c2.id];
      return tk?.status === "waiting" && tk.cleanupPending === false;
    });
    expect([alive(), resumed.length]).toEqual([false, 0]);
    const held = (await f2.state())!;
    expect(held.tickets[c2.id]).toMatchObject({ status: "waiting", cleanupPending: false, waiting: { reason: "user" } });
    expect(Object.values(held.subagents ?? {}).every((s) => s.state !== "running")).toBe(true);

    await f2.hub.steerTicket({ commandId: "cont", ticketId: c2.id, text: "继续。", decisionOptionId: "restart-continue" });
    await waitFor(() => resumed.some((r) => !r.child));
    expect(resumed.every((r) => !r.child && !r.alive && !r.childActive)).toBe(true);
    resumeGate.release();
    await f2.waitTicket(c2.id, "ready");
    await f2.hub.closeTicket({ commandId: "disc", ticketId: c2.id, kind: "obsolete", reason: "丢弃" });
    expect((await f2.state())?.slots.writeHolders).not.toContain(c2.id);
  });

  it("serializes writable teammates alongside read-only teammates within one parent slot", async () => {
    const names = ["write-one", "write-two", "read-one", "read-two"] as const;
    const gates = new Map(names.map((n) => [n, gate()]));
    const started = new Set<string>();
    const active = new Set<string>();
    let maxW = 0;
    let maxR = 0;
    let pStage = 0;
    let nextStarted = false;
    const f = await projectHubFx(async (ctx, opts) => {
      if (!isChildCtx(ctx)) {
        if (allUserText(ctx).includes("NEXT")) {
          nextStarted = true;
          return reportTurn();
        }
        const tasks = names.map((name) => ({
          name, goal: `G:${name}`, role: name.startsWith("write") ? "coder" : "scout", scope: `src/${name}`,
        }));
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
      }
    }, { maxConcurrentWorkers: 1, maxSubagentsPerTicket: 4 });

    const p = await f.project("team");
    const par = await f.dispatch("PAR", { role: "architect", projectId: p.id });
    await waitFor(() => ["write-one", "read-one", "read-two"].every((n) => started.has(n)));
    const nxt = await f.dispatch("NEXT", { role: "coder", projectId: p.id });
    const st = (await f.state())!;
    const kids = Object.values(st.subagents ?? {}).filter((s) => s.ticketId === par.id);
    expect([started.has("write-two"), kids.find((k) => k.name === "write-two")?.state, nextStarted]).toEqual([false, "queued", false]);
    expect([(await f.ticket(nxt.id)).status, st.slots.holders, st.slots.writeHolders, maxR]).toEqual(["queued", [par.id], [par.id], 2]);

    gates.get("write-one")!.release();
    await waitFor(() => started.has("write-two"));
    expect([active.has("write-one"), active.has("read-one") && active.has("read-two"), maxW]).toEqual([false, true, 1]);
    for (const g of gates.values()) g.release();
    await f.waitTicket(nxt.id, "ready");
    expect([started.size, maxW, (await f.hub.getBoardSnapshot()).slots.used]).toEqual([4, 1, 0]);
  });

  it("handles pause-reply race, throwing cleanup write-lock & automatic/observer cleanup retries", async () => {
    let turns = 0;
    const f1 = await projectHubFx(
      () => (turns++ === 0 ? toolTurn("kulo_wait", { reason: "user", detail: "继续？" }) : reportTurn()),
      { maxConcurrentWorkers: 1 },
    );
    const p1 = await f1.project("pause-race");
    const cg = gate();
    const rel1 = f1.hub.envManager.releaseWorkerExecutionEnv.bind(f1.hub.envManager);
    let gated = true;
    vi.spyOn(f1.hub.envManager, "releaseWorkerExecutionEnv").mockImplementation(async (...a) => {
      const r = await rel1(...a);
      if (gated && a[0] === "local" && a[1] === p1.workspaceDir) await cg.promise;
      return r;
    });
    const c1 = await f1.dispatch("pr", { projectId: p1.id });
    await f1.waitTicket(c1.id, "pausing");
    await f1.hub.steerTicket({ commandId: "reply1", ticketId: c1.id, text: "resume-needle：同意" });
    gated = false;
    cg.release();
    await f1.waitTicket(c1.id, "ready");
    expect([turns, f1.workerReqs.filter((r) => r.includes("resume-needle")).length]).toEqual([2, 1]);

    const f2 = await projectHubFx(
      (ctx) => (allUserText(ctx).includes("THROW") && !allUserText(ctx).includes("retry-needle")
        ? toolTurn("kulo_wait", { reason: "user", detail: "等待" }) : reportTurn()),
      { maxConcurrentWorkers: 1 },
    );
    const pA = await f2.project("cl-throw");
    const pB = await f2.project("cl-ind");
    const rel2 = f2.hub.envManager.releaseWorkerExecutionEnv.bind(f2.hub.envManager);
    const spy2 = vi.spyOn(f2.hub.envManager, "releaseWorkerExecutionEnv").mockImplementation(async (...a) => {
      if (a[0] === "local" && (a[1] === pA.workspaceDir || a[1].includes(`${path.sep}staged${path.sep}`))) {
        throw new Error("transport fail");
      }
      return rel2(...a);
    });
    const cT = await f2.dispatch("THROW", { projectId: pA.id });
    await f2.waitTicket(cT.id, "waiting");
    const wConv = (await f2.hub.harness.conversation((await f2.ticket(cT.id)).workerConversationId as ConversationId, BG))!;
    await wConv.waitForIdle(BG);
    const stT = (await f2.state())!;
    expect([stT.tickets[cT.id]?.cleanupPending, stT.slots.holders.includes(cT.id), stT.slots.writeHolders?.includes(cT.id)]).toEqual([true, false, true]);
    const cS = await f2.dispatch("cs", { projectId: pA.id });
    const cI = await f2.dispatch("ci", { projectId: pB.id });
    await f2.waitTicket(cI.id, "ready");
    expect((await f2.ticket(cS.id)).status).toBe("queued");
    spy2.mockImplementation(rel2);
    await f2.hub.steerTicket({ commandId: "ret", ticketId: cT.id, text: "retry-needle" });
    await f2.waitTicket(cS.id, "ready");
    await f2.waitTicket(cT.id, "ready");
    expect([(await f2.ticket(cT.id)).cleanupPending, f2.workerReqs.filter((r) => r.includes("retry-needle")).length]).toEqual([false, 1]);

    let tTurns = 0;
    let tDl = 0;
    let blocked = true;
    const f3 = await projectHubFx(
      (ctx) => (allUserText(ctx).includes("TWAIT") && tTurns++ === 0
        ? toolTurn("kulo_wait", { reason: "time", detail: "清", until: new Date((tDl = Date.now() + 350)).toISOString() })
        : reportTurn()),
      { maxConcurrentWorkers: 1, envTokens: { obs: "obs-tok" } },
    );
    const p3 = await f3.project("cl-retry");
    const rel3 = f3.hub.envManager.releaseWorkerExecutionEnv.bind(f3.hub.envManager);
    vi.spyOn(f3.hub.envManager, "releaseWorkerExecutionEnv").mockImplementation(async (...a) => {
      const r = await rel3(...a);
      if (a[0] === "local" && (a[1] === p3.workspaceDir || a[1].includes(`${path.sep}staged${path.sep}`))) {
        return { cleanupPending: blocked || r.cleanupPending };
      }
      return r;
    });
    const cW = await f3.dispatch("TWAIT", { projectId: p3.id });
    await f3.waitTicket(cW.id, "waiting");
    const parkedW = await f3.ticket(cW.id);
    await waitFor(async () => (await f3.hub.harness.commit((tx) => tx.task(parkedW.activeTaskId as never), BG))?.state.status === "terminal");
    expect([Date.now() >= tDl, (await f3.ticket(cW.id)).cleanupPending]).toEqual([true, true]);
    blocked = false;
    const srv = await startKuloHubServer(f3.hub, { host: "127.0.0.1", port: 0 });
    registerCleanup(() => srv.close());
    const obs = new KuloEnvAgent({ hubUrl: srv.envWsUrl, envId: "obs", rootDir: path.join(f3.dir, "obs"), authToken: "obs-tok", reconnect: false });
    registerCleanup(() => obs.stop());
    await obs.start();
    await f3.waitTicket(cW.id, "ready");

    blocked = true;
    const cDone = await f3.dispatch("D1", { projectId: p3.id });
    await f3.waitTicket(cDone.id, "ready");
    expect((await f3.ticket(cDone.id)).cleanupPending).toBe(true);
    const cNext = await f3.dispatch("D2", { projectId: p3.id });
    expect((await f3.ticket(cNext.id)).status).toBe("queued");
    blocked = false;
    await f3.waitTicket(cNext.id, "ready");
    expect((await f3.ticket(cDone.id)).cleanupPending).toBe(false);
  });
});

describe("execution transfers (media export & skill materialization)", () => {
  async function txFx() {
    const dir = useTempDir("kulo-tx-");
    const ws = path.join(dir, "ws");
    const scratch = path.join(dir, "scratch");
    fs.mkdirSync(ws);
    fs.mkdirSync(scratch);
    const env = new NodeExecutionEnv({ cwd: ws });
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => h.close(BG));
    const uploads = new KuloUploadStore(path.join(dir, "hub-uploads"));
    const bytes = Buffer.alloc(700_000, "x");
    const asset = uploads.saveUpload({ name: "gen.txt", mimeType: "text/plain", bytes, ownerId: "agent:12" });
    const source: MediaJobSource = { conversationId: 12, topicId: "root", ticketId: "t1", projectId: "p1", envId: "remote", runEpoch: 1, readOnly: false };
    let active = true;
    const assertActive = vi.fn(async () => {
      if (!active) throw new ExecutionFileError(403, "execution_revoked", "已撤销");
    });
    const validateInput = vi.fn(async (id: string, sc: MediaJobSource) => {
      if (!uploads.canReadUpload(id, `agent:${sc.conversationId}`, () => false)) {
        throw new ExecutionFileError(403, "asset_denied", "无权");
      }
    });
    const opts: MediaExportOptions = { scope: async () => source, assertActive, validateInput, uploads: () => uploads, harness: () => h };
    const exporter = createMediaExporter(opts);
    const api = { env, conversationId: 12, callId: "exp-1" } as unknown as ToolExecutionApi;
    const exp = (p: string, over: Record<string, unknown> = {}, callId = "exp-1", fresh = false) =>
      (fresh ? createMediaExporter(opts) : exporter)({ asset_id: asset.id, path: p, ...over }, { ...api, callId } as ToolExecutionApi, BG);
    const skills = new KuloSkills({ harness: h, stateDir: path.join(dir, "hub-priv") });
    await skills.initialize();
    const skillOpts: SkillToolsOptions = { get: () => skills, audience: () => "worker", executionScope: async () => ({ scratchDir: scratch, assertActive }) };
    const skillSrc = (dep = "node") => {
      const s = path.join(dir, "test-skill");
      fs.mkdirSync(path.join(s, "scripts"), { recursive: true });
      fs.writeFileSync(path.join(s, "SKILL.md"), `---\nname: test-skill\ndescription: Task.\nmetadata:\n  kulo-dependencies: ${dep}\n---\nUse.\n`);
      fs.writeFileSync(path.join(s, "scripts", "run.mjs"), "throw new Error('no run');\n", { mode: 0o755 });
      return s;
    };
    return {
      dir, ws, scratch, env, h, uploads, bytes, source, api, exp, skills, skillOpts, skillSrc,
      revoke: () => {
        active = false;
      },
    };
  }

  it("transfers bounded media chunks, guards overwrites/paths/revocation & reconciles receipts", async () => {
    const f = await txFx();
    const app = vi.spyOn(f.env, "appendFile");
    const r1 = await f.exp("assets/out.txt");
    expect([r1.path, r1.path.includes("hub-uploads"), fs.readFileSync(r1.path).equals(f.bytes)]).toEqual([path.join(f.ws, "assets/out.txt"), false, true]);
    expect(app.mock.calls.map((c) => (c[1] as Uint8Array).length)).toEqual([262_144, 262_144, 175_712]);
    expect((await f.exp("assets/out.txt", {}, "exp-1", true)).reused).toBe(true);
    expect(app).toHaveBeenCalledTimes(3);
    await expect(f.exp("two.txt")).rejects.toMatchObject({ code: "media_export_command_conflict" });
    fs.writeFileSync(r1.path, "edited");
    await expect(f.exp("assets/out.txt")).rejects.toMatchObject({ code: "media_export_target_changed" });

    fs.writeFileSync(path.join(f.ws, "ex.txt"), "keep");
    await expect(f.exp("ex.txt", {}, "c2")).rejects.toMatchObject({ code: "execution_file_exists" });
    await f.exp("ex.txt", { overwrite: true }, "c3");
    expect(fs.readFileSync(path.join(f.ws, "ex.txt")).equals(f.bytes)).toBe(true);

    const flush = f.env.flushFile.bind(f.env);
    vi.spyOn(f.env, "flushFile").mockImplementationOnce(async (...a) => {
      const res = await flush(...a);
      fs.writeFileSync(path.join(f.ws, "race.txt"), "conc");
      return res;
    });
    await expect(f.exp("race.txt", {}, "c4")).rejects.toMatchObject({ code: "execution_file_exists" });
    expect(fs.readdirSync(f.ws).filter((n) => n.endsWith(".partial"))).toEqual([]);

    await expect(f.exp("../out.txt", {}, "c5")).rejects.toMatchObject({ code: "invalid_execution_path" });
    fs.symlinkSync(f.dir, path.join(f.ws, "lnk"));
    await expect(f.exp("lnk/o.txt", {}, "c6")).rejects.toMatchObject({ code: "execution_symlink_denied" });
    f.source.readOnly = true;
    await expect(f.exp("ro.txt", {}, "c7")).rejects.toMatchObject({ code: "media_export_scope_denied" });
    f.source.readOnly = false;
    const priv = f.uploads.saveUpload({ name: "p.txt", mimeType: "text/plain", bytes: Buffer.from("p"), ownerId: "agent:99" });
    await expect(f.exp("p.txt", { asset_id: priv.id }, "c8")).rejects.toMatchObject({ code: "asset_denied" });

    const commit = f.h.commit.bind(f.h);
    let cc = 0;
    const cSpy = vi.spyOn(f.h, "commit").mockImplementation(async (...a) => {
      if (++cc === 2) throw new Error("receipt gap");
      return commit(...a);
    });
    await expect(f.exp("rcpt.txt", {}, "c9")).rejects.toThrow("receipt gap");
    cSpy.mockRestore();
    expect((await f.exp("rcpt.txt", {}, "c9", true)).reused).toBe(true);

    vi.spyOn(f.env, "flushFile").mockImplementationOnce(async (...a) => {
      const res = await flush(...a);
      f.revoke();
      return res;
    });
    await expect(f.exp("stop.txt", {}, "c10")).rejects.toMatchObject({ code: "execution_revoked" });
    expect(fs.existsSync(path.join(f.ws, "stop.txt"))).toBe(false);
  });

  it("materializes pinned skills into scratch, checks dependencies & blocks settings/envless", async () => {
    const f = await txFx();
    const imp = await f.skills.manage({ action: "import", source: f.skillSrc(), commandId: "i1" });
    const sk = imp.skills.find((e) => e.name === "test-skill")!;
    const res = await materializeSkill(f.skillOpts, { id: sk.id, version: sk.version }, f.api, BG);
    const sc = res.files.find((e) => e.resource === "scripts/run.mjs")!;
    expect([res.directory.startsWith(f.scratch), sc.path.startsWith(f.scratch), fs.statSync(sc.path).mode & 0o777]).toEqual([true, true, 0o500]);
    expect((await materializeSkill(f.skillOpts, { id: sk.id, version: sk.version }, f.api, BG)).directory).toBe(res.directory);
    expect(fs.readdirSync(f.ws)).toEqual([]);

    f.skillSrc("kulo-missing-bin-92fe1");
    await f.skills.manage({ action: "update", id: sk.id, commandId: "u1" });
    await expect(materializeSkill(f.skillOpts, { id: sk.id }, f.api, BG)).rejects.toMatchObject({ code: "skill_dependency_missing" });
    expect((await materializeSkill(f.skillOpts, { id: sk.id, version: sk.version }, f.api, BG)).version).toBe(sk.version);

    const deny = { code: "skill_materialize_scope_denied" };
    await expect(materializeSkill({ ...f.skillOpts, audience: () => "settings" }, { id: "image-generation" }, f.api, BG)).rejects.toMatchObject(deny);
    await expect(materializeSkill(f.skillOpts, { id: "image-generation" }, { ...f.api, env: undefined } as ToolExecutionApi, BG)).rejects.toMatchObject(deny);
  });
});

describe("capability & skill workspace undo", () => {
  const ctx: SettingsAssistantContext = { module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "undo-client" };
  const KEY = "synthetic-workspace-undo-key";

  async function undoFx(dir?: string) {
    const exists = fs.existsSync;
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : exists(p)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "" });
    const root = dir ?? useTempDir("kulo-undo-");
    const prov = fauxProvider({ provider: "openai", models: [{ id: "undo-model" }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(prov));
    let respond = () => textTurn("已处理。");
    prov.setResponses(Array.from({ length: 80 }, () => () => respond()));
    const hub = await openTestHub({
      models,
      config: {
        stateDir: path.join(root, "state"), identityDir: path.join(root, "id"), localEnvRoot: path.join(root, "rt"),
        enableLocalEnv: false, memory: { enabled: false }, watchdogMinutes: 0,
        model: { defaultProvider: "openai", defaultModel: "undo-model", thinkingLevel: "off", apiKey: "" },
      },
    });
    let closed = false;
    const close = async () => {
      if (!closed) {
        closed = true;
        await hub.close();
      }
    };
    registerCleanup(close);
    let n = 0;
    const runTool = async (id: string, name: string, args: Record<string, unknown>) => {
      let phase = 0;
      respond = () => (++phase === 1 ? toolTurn("kulo_capabilities_read", {}, `r-${++n}`) : phase === 2 ? toolTurn(name, args, id) : textTurn("ok"));
      await hub.settingsAssistant.send("配置", ctx, `req-${++n}`);
      await waitFor(async () => {
        const s = await hub.settingsAssistant.getSnapshot();
        return phase >= 3 && !s.live.busy && s.actions.some((a) => a.id === id);
      });
      return (await hub.settingsAssistant.getSnapshot()).actions.find((a) => a.id === id)!;
    };
    const cfgTool = (id: string, body: Record<string, unknown>) =>
      runTool(id, "kulo_capability_configure", { config: JSON.stringify(body) });
    const mngTool = (id: string, capId: string, action: string) =>
      runTool(id, "kulo_capability_manage", { id: capId, action });
    const skTool = (id: string, skId: string, action: string, extra: Record<string, unknown> = {}) =>
      runTool(id, "kulo_skill_manage", { id: skId, action, ...extra });
    const decide = (id: string, d: "undo" | "reject" = "undo", cl = ctx.clientId) =>
      hub.settingsAssistant.decide(id, d, cl);
    const cfg = (commandId: string, extra: Partial<CapabilityConfigurationInput> = {}) =>
      hub.capabilities.configure({ commandId, name: "原名称", adapter: "openai-image", modelId: "gpt-image-2.6-flare", ...extra });
    const auth = async (id: string, secret = KEY) => {
      const inp = await hub.capabilities.requestInput(id, "secret", ctx.clientId);
      await hub.capabilities.submitInput(inp.id, ctx.clientId, { secret });
    };
    return { hub, root, close, cfgTool, mngTool, skTool, decide, cfg, auth };
  }

  it("undoes preferences/enable, blocks unsafe/foreign actions, recovers receipt gap & restart", async () => {
    const f = await undoFx();
    const cap = await f.cfg("c-prefs");
    await f.auth(cap.id);
    const conn = await f.hub.capabilities.connection(cap.connectionId);
    const edit = { id: cap.id, name: "修改后", adapter: "openai-image", modelId: cap.modelId, allowTaskGeneration: false, maxOutputs: 2 };
    expect(await f.cfgTool("prefs", edit)).toMatchObject({ status: "applied", canUndo: true, requiresConfirmation: false });
    await expect(f.decide("prefs", "undo", "foreign")).rejects.toThrow("另一台浏览器");
    await Promise.all([f.decide("prefs"), f.decide("prefs")]);
    expect((await f.hub.capabilities.snapshot()).capabilities[0]).toMatchObject({ name: "原名称", allowTaskGeneration: true, maxOutputs: 1, enabled: true });
    expect([await f.hub.capabilities.connection(cap.connectionId), await f.hub.capabilities.apiKey(cap.connectionId)]).toEqual([conn, KEY]);
    const rev = (await f.hub.capabilities.snapshot()).revision;
    expect(await f.cfgTool("prefs", edit)).toMatchObject({ status: "undone", canUndo: false });
    expect((await f.hub.capabilities.snapshot()).revision).toBe(rev);
    expect(JSON.stringify(await f.hub.harness.snapshot(SettingsAssistantDoc, BG))).not.toContain(KEY);

    const sec = await f.cfg("c-sec", { name: "备用", enabled: false });
    expect(await f.mngTool("en-sec", sec.id, "enable")).toMatchObject({ canUndo: true });
    await f.decide("en-sec");
    expect((await f.hub.capabilities.snapshot()).capabilities.find((c) => c.id === sec.id)).toMatchObject({ enabled: false, isDefault: false });
    expect(await f.mngTool("dis-pri", cap.id, "disable")).toMatchObject({ canUndo: false });
    const unsafe: Array<[string, Record<string, unknown>]> = [
      ["mod-ch", { id: sec.id, name: "m", adapter: "openai-image", modelId: "gpt-image-1.5" }],
      ["org-ch", { id: sec.id, name: "o", adapter: "openai-image", modelId: "gpt-image-1.5", baseUrl: "https://other.example/v1" }],
      ["def-ch", { id: sec.id, name: "d", adapter: "openai-image", modelId: "gpt-image-1.5", baseUrl: "https://other.example/v1", isDefault: true }],
      ["new-c", { name: "新增", adapter: "gemini-image", modelId: "gemini-2.5-flash-image" }],
    ];
    for (const [id, body] of unsafe) expect(await f.cfgTool(id, body)).toMatchObject({ status: "applied", canUndo: false });
    expect(await f.mngTool("rem-c", cap.id, "remove")).toMatchObject({ status: "pending", canUndo: false, requiresConfirmation: true });
    await f.decide("rem-c", "reject");

    const f2 = await undoFx();
    await f2.cfg("ack-1");
    const s2 = await f2.cfg("ack-2");
    const origSet = f2.hub.capabilities.setEnabled.bind(f2.hub.capabilities);
    vi.spyOn(f2.hub.capabilities, "setEnabled").mockImplementationOnce(async (...a) => {
      await origSet(...a);
      throw new Error("receipt gap");
    });
    expect(await f2.mngTool("ack-gap", s2.id, "disable")).toMatchObject({ status: "failed", canUndo: false });
    expect(await f2.mngTool("ack-gap", s2.id, "disable")).toMatchObject({ status: "applied", canUndo: true });
    await f2.decide("ack-gap");
    expect((await f2.hub.capabilities.snapshot()).capabilities.find((c) => c.id === s2.id)?.enabled).toBe(true);

    expect(await f2.cfgTool("ed-rst", { id: s2.id, name: "重启前", adapter: "openai-image", modelId: s2.modelId })).toMatchObject({ canUndo: true });
    await f2.close();
    const re = await undoFx(f2.root);
    re.hub.settingsAssistant.updateContext(ctx);
    await re.decide("ed-rst");
    expect((await re.hub.capabilities.snapshot()).capabilities.find((c) => c.id === s2.id)?.name).toBe("原名称");

    const foreign = { ...ctx, clientId: "foreign" };
    re.hub.settingsAssistant.updateContext(foreign);
    await re.hub.harness.commit(async (tx) => {
      (await tx.doc(SettingsAssistantDoc)).turnContext = foreign;
    }, BG);
    const fn = vi.fn();
    await expect(re.hub.settingsAssistant.workspaceAction("ed-rst", "覆盖", [], fn)).rejects.toThrow("另一台浏览器");
    expect(fn).not.toHaveBeenCalled();
  });

  it("enforces stale CAS on target/catalog/credential changes & skill undo/builtin guards", async () => {
    for (const ch of ["target", "catalog", "credential"] as const) {
      const f = await undoFx();
      const cap = await f.cfg(`stale-${ch}`);
      await f.auth(cap.id);
      expect(await f.cfgTool("ed-s", { id: cap.id, name: "改", adapter: "openai-image", modelId: cap.modelId })).toMatchObject({ canUndo: true });
      if (ch === "target") {
        const rev = (await f.hub.capabilities.snapshot()).capabilities[0]!.revision;
        await f.cfg("later", { id: cap.id, expectedRevision: rev, name: "并发" });
      } else if (ch === "catalog") await f.cfg("later-cat", { name: "新增" });
      else await f.auth(cap.id, "synthetic-replacement-key");
      const later = await f.hub.capabilities.snapshot();
      await expect(f.decide("ed-s")).rejects.toMatchObject({ status: 409, code: "capability_revision_conflict" });
      expect(await f.hub.capabilities.snapshot()).toEqual(later);
    }

    const s = await undoFx();
    expect(await s.skTool("dis-sk", "interactive-html", "disable")).toMatchObject({ status: "applied", canUndo: true });
    await Promise.all([s.decide("dis-sk"), s.decide("dis-sk")]);
    expect((await s.hub.skills.snapshot()).skills.find((x) => x.id === "interactive-html")?.enabled).toBe(true);
    expect(await s.skTool("dis-sk2", "interactive-html", "disable")).toMatchObject({ canUndo: true });
    const rev = (await s.hub.skills.snapshot()).revision;
    await s.hub.skills.manage({ commandId: "conc", id: "genui-cards", action: "disable", expectedRevision: rev });
    await expect(s.decide("dis-sk2")).rejects.toMatchObject({ status: 409, code: "skill_revision_conflict" });
    expect(await s.skTool("sc-sk", "interactive-html", "enable", { audiences: ["chat"] })).toMatchObject({ status: "applied", canUndo: false });
    expect(await s.skTool("hid-sk", "image-generation", "disable")).toMatchObject({ status: "failed", canUndo: false });
    const rev2 = (await s.hub.skills.snapshot()).revision;
    await expect(s.hub.skills.manage({ id: "genui-cards", action: "remove", commandId: "rm-bi", expectedRevision: rev2 }))
      .rejects.toMatchObject({ code: "builtin_skill_managed" });
  });
});
