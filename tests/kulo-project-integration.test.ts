import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import type {
  CapabilityConfigurationInput, ProjectView, RolePreset, SettingsAssistantContext,
  StagedWorkspaceDiffSummary,
} from "@kulo/protocol";
import { processFingerprint } from "../packages/env/src/worker-supervisor.js";
import { ExecutionFileError, writeExecutionFile } from "../packages/hub/src/execution-files.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { materializeSkill, type SkillToolsOptions } from "../packages/hub/src/tools-capability-setup.js";
import {
  createHubFixture, isOrchestratorContext, seedKuloTicket, textTurn, toolTurn,
} from "./helpers/hub-harness.js";
import { saveFixtureMember, fixtureStagedDir } from "./helpers/fixture-member.js";
import {
  defaultMockExternalRole, defaultMockRolesAndClients, installMockExternalWorker,
  type MockExternalRunHelpers,
} from "./helpers/mock-external-worker.js";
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

const waitSig = (p: Promise<void>, sig?: AbortSignal) =>
  Promise.race([p, new Promise<void>((r) => (sig?.aborted ? r() : sig?.addEventListener("abort", () => r(), { once: true })))]);
const REAL_EXISTS_SYNC = fs.existsSync;
function spyClose(
  hub: KuloHub,
  onClose: (run: () => ReturnType<KuloHub["envManager"]["requestExternalAgent"]>, envId: string, req: Parameters<KuloHub["envManager"]["requestExternalAgent"]>[1]) => ReturnType<KuloHub["envManager"]["requestExternalAgent"]>,
) {
  const cur = hub.envManager.requestExternalAgent;
  const orig = (vi.isMockFunction(cur) ? cur.getMockImplementation()! : cur).bind(hub.envManager);
  const spy = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation((envId, req, sig) =>
    req.operation === "close" ? onClose(() => orig(envId, req, sig), envId, req) : orig(envId, req, sig));
  return { spy, orig };
}
type ExtWorkerFn = (h: MockExternalRunHelpers, hub: KuloHub) => Promise<void> | void;
type ExtWorkerOpts = {
  envId?: string;
  onRun: ExtWorkerFn;
  onDiff?: (taskId: string) => StagedWorkspaceDiffSummary | undefined;
  onApply?: (taskId: string, paths?: string[]) => { appliedAdded: string[]; appliedModified: string[]; appliedDeleted: string[]; cleanedUp: boolean };
};
const mkExtRoles = (envId = "local"): Record<string, RolePreset> => {
  const base = defaultMockRolesAndClients({ envId, includeReadOnly: true });
  return {
    ...base.roles,
    architect: { ...defaultMockExternalRole({ id: "architect", envId, allowSubagents: true }), label: "External Architect" },
  };
};
async function projectHubFx(workerOrOpts: ExtWorkerFn | ExtWorkerOpts, overrides: KuloHubConfigOverrides & { envId?: string } = {}) {
  const extOpts: ExtWorkerOpts = typeof workerOrOpts === "function" ? { onRun: workerOrOpts } : workerOrOpts;
  const { envId: optEnvId, ...cfgOver } = overrides;
  const envId = extOpts.envId ?? optEnvId ?? (cfgOver.workerEnvIds?.[0] ?? "local");
  const workerReqs: string[] = [];
  const abortSignals = new Map<string, AbortController>();
  const baseCfg = (fx?: { stateDir: string; identityDir: string; localEnvRoot: string }): KuloHubConfigOverrides => ({
    maxConcurrentWorkers: 2,
    ...(fx ? { stateDir: fx.stateDir, identityDir: fx.identityDir, localEnvRoot: fx.localEnvRoot } : {}),
    roles: cfgOver.roles ?? mkExtRoles(envId),
    ...cfgOver,
  });
  let fx = await createHubFixture({
    prefix: "kulo-pint-", modelId: "gpt-4o", enableLocalEnv: cfgOver.enableLocalEnv ?? true, config: baseCfg(),
    respond: async (ctx) => isOrchestratorContext(ctx) ? textTurn("收到。") : textTurn("ok"),
  });
  const coder = await saveFixtureMember(fx.hub, "Coder", "opencode", envId);
  const install = () => installMockExternalWorker(fx.hub, {
    envId,
    onRun: async (x) => {
      const ac = new AbortController();
      abortSignals.set(x.run.id, ac);
      workerReqs.push(x.req.prompt);
      try {
        await extOpts.onRun(x, fx.hub);
      } finally {
        abortSignals.delete(x.run.id);
      }
    },
    onCancel: (r) => abortSignals.get(r.id)?.abort(),
    onDiff: extOpts.onDiff,
    onApply: extOpts.onApply,
  });
  install();
  const reopen = async () => {
    fx = await createHubFixture({ modelId: "gpt-4o", models: fx.models, enableLocalEnv: cfgOver.enableLocalEnv ?? true, config: baseCfg(fx) });
    install();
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
    fx.hub.dispatchTicket({ commandId, title: commandId, goal: commandId, scope: "p", memberId: coder.id, ...over });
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
    abortSignals,
    startHttp: () => fx.startHttpServer(), close: () => fx.close(), workerReqs, project, state, ticket, dispatch, waitTicket, reopen, restart,
  };
}

describe.skipIf(!SANDBOX)("Hub project integration, boot & recovery races", () => {
  it("binds project & ordinary-topic work, handles timed pause & soft-delete/restore", async () => {
    const stages = new Map<string, number>();
    let dl = 0;
    let resAt = 0;
    let delReqs = 0;
    const stagedDirs = new Map<string, { stagedDir: string; targetDir: string; file: string }>();
    const f = await projectHubFx({
      onRun: async (x, hub) => {
        const txt = x.req.prompt;
        if (txt.includes("TIMED")) {
          const s = stages.get("t") ?? 0;
          stages.set("t", s + 1);
          if (s === 0) {
            dl = Date.now() + 900;
            await hub.harness.commit(async (tx) => {
              const t = (await tx.doc(KuloStateDoc)).tickets[x.req.taskId];
              if (t) t.waiting = { reason: "time", since: Date.now(), until: dl, detail: "定时" };
            }, BG);
            x.finish("completed");
            return;
          }
          resAt = Date.now();
          await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "定时继续" });
          x.finish("completed");
          return;
        }
        if (txt.includes("DELWAIT")) {
          delReqs++;
          await hub.harness.commit(async (tx) => {
            const t = (await tx.doc(KuloStateDoc)).tickets[x.req.taskId];
            if (t) t.waiting = { reason: "user", since: Date.now(), detail: "确认" };
          }, BG);
          x.finish("completed");
          return;
        }
        const key = txt.includes("ORD") ? "ordinary" : "project";
        const file = `${key}.txt`;
        const tk = await f.ticket(x.req.taskId);
        const sDir = await fixtureStagedDir(hub, x.req.taskId);
        writeFile(j(sDir, file), `${key}\n`);
        stagedDirs.set(x.req.taskId, { stagedDir: sDir, targetDir: tk.workspaceDir, file });
        x.setStagedDiff({
          hasChanges: true, added: [file], modified: [], deleted: [], conflictFiles: [],
          unifiedPreview: `+${key}\n`, truncated: false,
        }, sDir);
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "done" });
        x.finish("completed");
      },
      onApply: (taskId) => {
        const rec = stagedDirs.get(taskId)!;
        writeFile(j(rec.targetDir, rec.file), rd(j(rec.stagedDir, rec.file)));
        return { appliedAdded: [rec.file], appliedModified: [], appliedDeleted: [], cleanedUp: true };
      },
    });

    const p1 = await f.project("owned");
    eq(p1.workspaceDir.startsWith(f.localEnvRoot), false);
    const [top, ord] = [await f.hub.createTopic("项目", BG, p1.id), await f.hub.createTopic("普通", BG)];
    const c1 = await f.dispatch("P-W", { originConversationId: top.conversationId, workspaceMode: "staged" });
    await f.waitTicket(c1.id, "ready");
    eq(fs.existsSync(j(p1.workspaceDir, "project.txt")), false);
    await f.hub.applyStagedChanges({ commandId: "ap-1", ticketId: c1.id });
    eq(rd(j(p1.workspaceDir, "project.txt")), "project\n");

    const c2 = await f.dispatch("ORD", { originConversationId: ord.conversationId, projectId: p1.id, workspaceMode: "staged" });
    await f.waitTicket(c2.id, "ready");
    await f.hub.applyStagedChanges({ commandId: "ap-2", ticketId: c2.id });
    eq(rd(j(p1.workspaceDir, "ordinary.txt")), "ordinary\n");
    const det = await f.ticket(c1.id);
    eq([det.directoryId, det.scratchDir?.startsWith(p1.workspaceDir)], [p1.directoryId, false]);
    await failCode(f.dispatch("cd", { projectId: p1.id, envId: "other" }), "agent_device_conflict");
    await failCode(f.dispatch("unbound-path", { originConversationId: ord.conversationId, workspaceDir: f.dir }), "project_required");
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
    let remStagedDir = "";
    let remWsDir = "";
    const holdGate = createGate();
    let holdStarted = false;
    const f = await projectHubFx({
      envId: "remote",
      onRun: async (x, hub) => {
        if (x.req.prompt.includes("off-hold")) {
          holdStarted = true;
          await waitSig(holdGate.promise, f.abortSignals.get(x.run.id)?.signal);
          if (f.abortSignals.get(x.run.id)?.signal.aborted) return;
          await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "hold done" });
          x.finish("completed");
          return;
        }
        const tk = await f.ticket(x.req.taskId);
        remWsDir = tk.workspaceDir;
        remStagedDir = await fixtureStagedDir(hub, x.req.taskId);
        writeFile(j(remStagedDir, "resumed.txt"), "remote ok\n");
        x.setStagedDiff({
          hasChanges: true, added: ["resumed.txt"], modified: [], deleted: [], conflictFiles: [],
          unifiedPreview: "+remote ok\n", truncated: false,
        }, remStagedDir);
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "ok" });
        x.finish("completed");
      },
      onApply: () => {
        writeFile(j(remWsDir, "resumed.txt"), rd(j(remStagedDir, "resumed.txt")));
        return { appliedAdded: ["resumed.txt"], appliedModified: [], appliedDeleted: [], cleanedUp: true };
      },
    }, { enableLocalEnv: false, envTokens: { remote: "rem-tok" }, workerEnvIds: ["remote"], maxConcurrentWorkers: 1 });
    const remRoot = j(f.dir, "rem-rt");
    const startRem = async () => {
      const { server } = await f.startHttp();
      return startEnvAgent({ hubUrl: server.envWsUrl, envId: "remote", rootDir: remRoot, authToken: "rem-tok", reconnect: false });
    };
    const rem = await startRem();
    const [pA, pB] = [await f.project("gone-A", "remote"), await f.project("ok-B", "remote")];
    await f.dispatch("off-hold");
    await waitFor(() => holdStarted);
    const [cA, cB] = [await f.dispatch("off-A", { projectId: pA.id }), await f.dispatch("off-B", { projectId: pB.id, workspaceMode: "staged" })];
    await rem.stop();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor("remote")?.online);
    holdGate.resolve();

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
    const f1 = await projectHubFx(async (x, hub) => {
      await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "重启完成" });
      x.finish("completed");
    }, { maxConcurrentWorkers: 1 });
    const p1 = await f1.project("boot-p");
    const t1 = await f1.hub.createTopic("等待", BG, p1.id);
    const c1 = await f1.dispatch("boot-w", {
      originConversationId: t1.conversationId, executeAt: new Date(Date.now() + 1000).toISOString(),
    });
    const desc = f1.hub.envManager.getEnvDescriptor.bind(f1.hub.envManager);
    const off = vi.spyOn(f1.hub.envManager, "getEnvDescriptor").mockImplementation((id) => {
      const v = desc(id);
      return v && id === "local" ? { ...v, online: false } : v;
    });
    await failCode(f1.dispatch("offline", { originConversationId: t1.conversationId }), "agent_device_offline");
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

    let pid = 0;
    let restarting = false;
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
    const resumed: Array<{ alive: boolean }> = [];
    const f2 = await projectHubFx(async (x, hub) => {
      const sig = f2.abortSignals.get(x.run.id)?.signal;
      if (restarting) {
        const a = alive();
        a && execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid=,stat="], { encoding: "utf8" });
        resumed.push({ alive: a });
        await waitSig(resumeGate.promise, sig);
        const sDir = await fixtureStagedDir(hub, x.req.taskId);
        writeFile(j(sDir, "resumed.txt"), "ok\n");
        x.setStagedDiff({
          hasChanges: true, added: ["resumed.txt"], modified: [], deleted: [], conflictFiles: [],
          unifiedPreview: "+ok\n", truncated: false,
        }, sDir);
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "核对完成" });
        x.finish("completed");
        return;
      }
      await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "ok" });
      x.finish("completed");
    }, { maxConcurrentWorkers: 2 });
    registerCleanup(f2.hub.envManager.close.bind(f2.hub.envManager));
    const p2 = await f2.project("run-boot");
    const legId = "T-9001";
    const legStaged = j(f2.localEnvRoot, "scratch", legId);
    fs.mkdirSync(legStaged, { recursive: true });
    const wEnv = await f2.hub.envManager.createWorkerExecutionEnv("local", p2.workspaceDir, {
      scratchDir: legStaged, projectId: p2.id, grantRevision: p2.grantRevision, executionKey: legId, trustMode: "sandboxed",
    });
    void wEnv.exec([
      "/bin/bash", "-c",
      "echo $$ > old-writer.pid; while :; do printf x >> old-writer.log; /bin/sleep 0.05; done </dev/null >/dev/null 2>&1",
    ], { cwd: legStaged }, BG).catch(() => {});
    const pidFile = j(legStaged, "old-writer.pid");
    await waitFor(() => fs.existsSync(pidFile));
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
    const legConv = await f2.hub.harness.createConversation(
      { ownership: { kind: "ownerless" }, agent: { model: { provider: "openai", modelId: "gpt-4o" } } }, BG,
    );
    await seedKuloTicket(f2.hub, "local", legId, {
      status: "running", role: "coder", readOnly: false, projectId: p2.id, grantRevision: p2.grantRevision,
      directoryId: p2.directoryId, workerConversationId: Number(legConv.id),
      originConversationId: Number(f2.hub.rootConversation.id), originTopicId: "root",
      workspaceDir: p2.workspaceDir, scratchDir: legStaged,
    });
    await f2.hub.harness.commit(async (tx) => {
      const st = await tx.doc(KuloStateDoc);
      st.conversationToTicket[String(legConv.id)] = legId;
      st.slots.holders.push(legId);
      (st.slots.writeHolders ??= []).push(legId);
      st.subagents = {
        "sub-leg": {
          id: "sub-leg", ticketId: legId, name: "writer", role: "coder", goal: "写",
          conversationId: Number(legConv.id), state: "running", createdAt: Date.now(),
        } as never,
      };
    }, BG);

    const keepEnv = vi.spyOn(f2.hub.envManager, "close").mockResolvedValue();
    await f2.close();
    keepEnv.mockRestore();
    eq(alive(), true);
    restarting = true;
    await f2.reopen();
    await waitFor(async () => {
      const tk = (await f2.state())?.tickets[legId];
      return tk?.status === "waiting" && tk.cleanupPending === false;
    });
    eq([alive(), resumed.length], [false, 0]);
    const held = (await f2.state())!;
    mo(held.tickets[legId], { status: "waiting", cleanupPending: false, waiting: { reason: "user" } });
    eq(Object.values(held.subagents ?? {}).every((s) => s.state !== "running"), true);
    const cExt = await f2.dispatch("staged-ext", { projectId: p2.id, workspaceMode: "staged" });
    await waitFor(() => resumed.length > 0);
    eq(resumed.every((r) => !r.alive), true);
    resumeGate.resolve();
    await f2.waitTicket(cExt.id, "ready");
    await f2.hub.closeTicket({ commandId: "disc", ticketId: cExt.id, kind: "obsolete", reason: "丢弃" });
    expect((await f2.state())?.slots.writeHolders).not.toContain(cExt.id);
    await f2.hub.steerTicket({ commandId: "cont-leg", ticketId: legId, text: "继续。", decisionOptionId: "restart-continue" });
    const fLeg = await f2.waitTicket(legId, "failed");
    expect(fLeg.latestReport).toMatchObject({ state: "failed", summary: expect.stringContaining("旧任务没有可核对的执行者") });
    expect(fLeg.memberExecution).toBeUndefined();
  });

  it("serializes members writing to one project while allowing independent readers", async () => {
    const names = ["write-one", "write-two", "read-one", "read-two"] as const;
    const gates = new Map(names.map((n) => [n, createGate()]));
    const [started, active] = [new Set<string>(), new Set<string>()];
    let [maxW, maxR] = [0, 0];
    let nextStarted = false;
    const f = await projectHubFx(async (x, hub) => {
      if (x.req.prompt.includes("NEXT")) {
        nextStarted = true;
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "next ok" });
        x.finish("completed");
        return;
      }
      const name = names.find((n) => x.req.prompt.includes(`Goal: G:${n}`))!;
      started.add(name);
      active.add(name);
      maxW = Math.max(maxW, [...active].filter((k) => k.startsWith("write")).length);
      maxR = Math.max(maxR, [...active].filter((k) => k.startsWith("read")).length);
      try {
        const sig = f.abortSignals.get(x.run.id)?.signal;
        await waitSig(gates.get(name)!.promise, sig);
        if (sig?.aborted || hub._rt.closed) return;
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: `${name} ok` });
        x.finish("completed");
      } finally {
        active.delete(name);
      }
    }, { maxConcurrentWorkers: 4, roles: {}, externalClients: {} });
    const p = await f.project("team");
    const coder = await saveFixtureMember(f.hub, "Developer");
    const checker = await saveFixtureMember(f.hub, "Checker");
    const dispatch = (memberId: string, name: string, readOnly = false) => f.hub.dispatchTicket({
      commandId: name, title: name, goal: `G:${name}`, scope: "p", memberId, projectId: p.id,
      workspaceMode: readOnly ? "read_only" : "staged",
    });
    const w1Id = (await dispatch(coder.id, "write-one")).id;
    await waitFor(() => started.has("write-one"));
    const w2Id = (await dispatch(checker.id, "write-two")).id;
    const r1 = await dispatch(checker.id, "read-one", true);
    const r2 = await dispatch(checker.id, "read-two", true);
    await waitFor(() => ["write-one", "read-one", "read-two"].every((n) => started.has(n)));
    const nxt = await dispatch(coder.id, "NEXT");
    const st = (await f.state())!;
    const readers = [st.tickets[r1.id]!, st.tickets[r2.id]!];
    expect(readers.every(t => t.memberExecution?.memberId === checker.id && t.readOnly && !t.parentTicketId)).toBe(true);
    expect(readers[0]!.workerConversationId).not.toBe(readers[1]!.workerConversationId);
    eq([started.has("write-two"), (await f.ticket(w2Id)).status, nextStarted], [false, "queued", false]);
    eq([(await f.ticket(nxt.id)).status, st.slots.writeHolders, maxR], ["queued", [w1Id], 2]);
    gates.get("write-one")!.resolve();
    await waitFor(() => started.has("write-two"), {
      timeoutMs: 15_000,
      diagnose: async () => {
        const s = await f.state();
        return {
          started: [...started], active: [...active], slots: s?.slots,
          tickets: Object.values(s?.tickets ?? {}).map((t) => ({ id: t.id, goal: t.goal, status: t.status, cleanup: t.cleanupPending, w: t.waiting?.reason, rep: t.latestReport?.summary })),
        };
      },
    });
    eq([active.has("write-one"), active.has("read-one") && active.has("read-two"), maxW], [false, true, 1]);
    gates.forEach((g) => g.resolve());
    await Promise.all([w1Id, w2Id, r1.id, r2.id, nxt.id].map(id => f.waitTicket(id, "ready")));
    eq([started.size, maxW, (await f.hub.getBoardSnapshot()).slots.used], [4, 1, 0]);
  });

  it("handles pause-reply race, throwing cleanup write-lock & cleanup retries", async () => {
    let turns = 0;
    const f1 = await projectHubFx(async (x, hub) => {
      if (turns++ === 0) {
        await hub.harness.commit(async (tx) => {
          const t = (await tx.doc(KuloStateDoc)).tickets[x.req.taskId];
          if (t) t.waiting = { reason: "user", since: Date.now(), detail: "继续？" };
        }, BG);
        x.finish("completed");
        return;
      }
      await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    }, { maxConcurrentWorkers: 1 });
    await f1.project("pause-race");
    const cg = createGate();
    let gated = true;
    spyClose(f1.hub, async (run) => {
      const r = await run();
      gated && await cg.promise;
      return r;
    });
    const c1 = await f1.dispatch("pr", { projectId: (await f1.hub.projects.list())[0]!.id });
    await f1.waitTicket(c1.id, "pausing");
    await f1.hub.steerTicket({ commandId: "reply1", ticketId: c1.id, text: "resume-needle：同意" });
    gated = false;
    cg.resolve();
    await f1.waitTicket(c1.id, "ready");
    eq([turns, f1.workerReqs.filter((r) => r.includes("resume-needle")).length], [2, 1]);

    const f2 = await projectHubFx(
      async (x, hub) => {
        if (x.req.prompt.includes("THROW") && !x.req.prompt.includes("retry-needle")) {
          await hub.harness.commit(async (tx) => {
            const t = (await tx.doc(KuloStateDoc)).tickets[x.req.taskId];
            if (t) t.waiting = { reason: "user", since: Date.now(), detail: "等待" };
          }, BG);
          x.finish("completed");
          return;
        }
        await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "done" });
        x.finish("completed");
      },
      { maxConcurrentWorkers: 1 },
    );
    const [pA, pB] = [await f2.project("cl-throw"), await f2.project("cl-ind")];
    const r2 = spyClose(f2.hub, async (run, _e, req) => {
      const tid = (await f2.state())?.tickets;
      const cTMatch = Object.values(tid ?? {}).find((t) => t.projectId === pA.id && t.externalExecution?.runId === req.runId);
      return cTMatch ? Promise.reject(new Error("transport fail")) : run();
    });
    const cT = await f2.dispatch("THROW", { projectId: pA.id });
    await f2.waitTicket(cT.id, "waiting");
    await waitFor(async () => !(await f2.state())?.slots.holders.includes(cT.id));
    const stT = (await f2.state())!;
    eq([stT.tickets[cT.id]?.cleanupPending, stT.slots.holders.includes(cT.id), stT.slots.writeHolders?.includes(cT.id)], [true, false, true]);
    const [cS, cI] = [await f2.dispatch("cs", { projectId: pA.id }), await f2.dispatch("ci", { projectId: pB.id })];
    await f2.waitTicket(cI.id, "ready");
    eq((await f2.ticket(cS.id)).status, "queued");
    r2.spy.mockImplementation((...a) => r2.orig(...a));
    await f2.hub.steerTicket({ commandId: "ret", ticketId: cT.id, text: "retry-needle" });
    await Promise.all([f2.waitTicket(cS.id, "ready"), f2.waitTicket(cT.id, "ready")]);
    eq([(await f2.ticket(cT.id)).cleanupPending, f2.workerReqs.filter((r) => r.includes("retry-needle")).length], [false, 1]);

    let [tDl, blocked] = [0, true];
    const f3 = await projectHubFx(async (x, hub) => {
      if (x.req.prompt.includes("TWAIT") && tDl === 0) {
        tDl = Date.now() + 350;
        await hub.harness.commit(async (tx) => {
          const t = (await tx.doc(KuloStateDoc)).tickets[x.req.taskId];
          if (t) t.waiting = { reason: "time", since: Date.now(), until: tDl, detail: "清" };
        }, BG);
        x.finish("completed");
        return;
      }
      await x.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    }, { maxConcurrentWorkers: 1, envTokens: { obs: "obs-tok" } });
    const p3 = await f3.project("cl-retry");
    spyClose(f3.hub, async (run) => {
      const res = await run();
      if (blocked && res.type === "run") return { type: "run", run: { ...res.run, quiescent: false } };
      return res;
    });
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

describe("execution transfers (attachment & skill materialization)", () => {
  async function txFx() {
    const dir = useTempDir("kulo-tx-");
    const [ws, scratch] = [j(dir, "ws"), j(dir, "scratch")];
    [ws, scratch].forEach((d) => fs.mkdirSync(d));
    const env = new NodeExecutionEnv({ cwd: ws });
    const h = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, BG);
    registerCleanup(() => h.close(BG));
    const bytes = Buffer.alloc(700_000, "x");
    const hash = createHash("sha256").update(bytes).digest("hex");
    let active = true;
    const assertActive = async () => {
      if (!active) throw new ExecutionFileError(403, "execution_revoked", "已撤销");
    };
    const transfer = (target: string, overwrite = false, content = bytes) => writeExecutionFile({
      env, root: ws, target, hash, size: bytes.length, overwrite, assertActive, context: BG,
      chunks: (async function* () { yield content; })(),
    });
    const api = { env, conversationId: 12, callId: "skill-1" } as unknown as ToolExecutionApi;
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
    return { dir, ws, scratch, env, bytes, api, transfer, skills, skillOpts, skillSrc, revoke: () => void (active = false) };
  }

  it("transfers bounded chunks, verifies data, and guards overwrites, paths and revocation", async () => {
    const f = await txFx();
    const app = vi.spyOn(f.env, "appendFile");
    const out = "assets/out.txt";
    const r1 = await f.transfer(out);
    eq([r1.path, r1.path.includes("hub-uploads"), fs.readFileSync(r1.path).equals(f.bytes)], [j(f.ws, out), false, true]);
    eq([app.mock.calls.map((c) => (c[1] as Uint8Array).length), (await f.transfer(out)).reused, app.mock.calls.length], [[262_144, 262_144, 175_712], true, 3]);
    writeFile(r1.path, "edited");
    await failCode(f.transfer(out), "execution_file_exists");
    const changed = Buffer.from(f.bytes);
    changed[0] = 1;
    await failCode(f.transfer(out, true, changed), "execution_source_changed");
    is(rd(r1.path), "edited");

    writeFile(j(f.ws, "ex.txt"), "keep");
    await failCode(f.transfer("ex.txt"), "execution_file_exists");
    await f.transfer("ex.txt", true);
    eq(fs.readFileSync(j(f.ws, "ex.txt")).equals(f.bytes), true);

    const flush = f.env.flushFile.bind(f.env);
    const spyFlush = (after: () => void) => vi.spyOn(f.env, "flushFile").mockImplementationOnce(async (...a) => {
      const res = await flush(...a);
      after();
      return res;
    });
    spyFlush(() => writeFile(j(f.ws, "race.txt"), "conc"));
    await failCode(f.transfer("race.txt"), "execution_file_exists");
    eq(fs.readdirSync(f.ws).filter((n) => n.endsWith(".partial")), []);

    fs.symlinkSync(f.dir, j(f.ws, "lnk"));
    await failCode(f.transfer("../out.txt"), "invalid_execution_path");
    await failCode(f.transfer("lnk/o.txt"), "execution_symlink_denied");
    is(fs.existsSync(j(f.dir, "o.txt")), false);

    const fdSpy = vi.spyOn(f.env, "flushDir");
    fdSpy.mockResolvedValueOnce({ ok: false, error: new FileError("not_supported", "old daemon") });
    eq((await f.transfer("compat.txt")).reused, false);
    eq([fdSpy.mock.calls.at(-1)?.[0], fs.readFileSync(j(f.ws, "compat.txt")).equals(f.bytes)], [f.ws, true]);

    const rmSpy = vi.spyOn(f.env, "remove");
    fdSpy.mockResolvedValueOnce({ ok: false, error: new FileError("io_error", "dir fsync failed") });
    await failCode(f.transfer("dirfail.txt"), "io_error");
    eq([rmSpy.mock.calls.length, fs.readFileSync(j(f.ws, "dirfail.txt")).equals(f.bytes)], [0, true]);
    fdSpy.mockRestore();
    rmSpy.mockRestore();
    is((await f.transfer("dirfail.txt")).reused, true);

    spyFlush(() => f.revoke());
    await failCode(f.transfer("stop.txt"), "execution_revoked");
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
    vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : REAL_EXISTS_SYNC(p)));
    stubEnv({ KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "", OPENAI_API_KEY: "" });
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
      const snapshot = await waitFor(async () => {
        const s = await hub.settingsAssistant.getSnapshot();
        return phase >= 3 && !s.live.busy ? s : undefined;
      });
      return snapshot.actions.find(a => a.id === id);
    };
    const approveTool = async (id: string, name: string, args: Record<string, unknown>) => {
      const proposed = await runTool(id, name, args);
      if (proposed?.status !== "pending" || args.action === "remove") return proposed;
      expect(proposed.requiresConfirmation).toBe(true);
      await hub.settingsAssistant.decide(id, "confirm", ctx.clientId);
      return (await hub.settingsAssistant.getSnapshot()).actions.find(a => a.id === id);
    };
    const cfgTool = (id: string, body: Record<string, unknown>) => approveTool(id, "kulo_capability_configure", { config: JSON.stringify(body) });
    const editCap = (id: string, capId: string, name: string, extra: Record<string, unknown> = {}) =>
      cfgTool(id, { id: capId, name, adapter: ADAPTER, modelId: "gpt-image-2.6-flare", ...extra });
    const mngTool = (id: string, capId: string, action: string) => approveTool(id, "kulo_capability_manage", { id: capId, action });
    const skTool = (id: string, skId: string, action: string, extra: Record<string, unknown> = {}) => approveTool(id, "kulo_skill_manage", { id: skId, action, ...extra });
    const decide = (id: string, d: "confirm" | "undo" | "reject" = "undo", cl = ctx.clientId) => hub.settingsAssistant.decide(id, d, cl);
    const cfg = (commandId: string, extra: Partial<CapabilityConfigurationInput> = {}) =>
      hub.capabilities.configure({ commandId, name: "原名称", adapter: ADAPTER, modelId: "gpt-image-2.6-flare", ...extra });
    const auth = async (id: string, secret = KEY) => {
      const inp = await hub.capabilities.requestInput(id, "secret", ctx.clientId);
      await hub.capabilities.submitInput(inp.id, ctx.clientId, { secret });
    };
    const capSnap = () => hub.capabilities.snapshot();
    const capBy = async (id: string) => (await capSnap()).capabilities.find((c) => c.id === id);
    const skSnap = () => hub.skills.snapshot();
    return { hub, root, close: fx.close, runTool, cfgTool, editCap, mngTool, skTool, decide, cfg, auth, capSnap, capBy, skSnap };
  }

  it("P2.1 / waits for the original user's approval before saving media connections and changing Skill access", async () => {
    const f = await undoFx();
    const cap = await f.cfg("original");
    const edit = await f.runTool("edit", "kulo_capability_configure", { config: JSON.stringify({
      id: cap.id, name: "改动", adapter: ADAPTER, modelId: "gpt-image-2.6-flare", allowTaskGeneration: false,
    }) });
    mo(edit, { status: "pending", requiresConfirmation: true });
    mo(await f.capBy(cap.id), { name: "原名称" });
    await f.decide("edit", "reject");
    await f.decide("edit", "confirm");
    mo(await f.capBy(cap.id), { name: "原名称" });
    const before = await f.skSnap();
    const skill = await f.runTool("disable", "kulo_skill_manage", { id: SK_HTML, action: "disable" });
    mo(skill, { status: "pending", requiresConfirmation: true });
    eq(await f.skSnap(), before);
    await expect(f.decide("disable", "confirm", "foreign")).rejects.toThrow();
    await Promise.all([f.decide("disable", "confirm"), f.decide("disable", "confirm")]);
    eq((await f.skSnap()).revision, before.revision + 1);
    await f.decide("disable");
    eq((await f.skSnap()).skills.find(s => s.id === SK_HTML)?.enabled, true);
  });

  it("P2.1 / refuses stale image routing and cannot replay a live proposal after restart", async () => {
    const f = await undoFx();
    const original = await f.hub.capabilities.routingSettings();
    const settings = { ...original.settings, instructions: "低成本优先" };
    const input = { settings: JSON.stringify(settings) };
    const stale = await f.runTool("routing", "kulo_image_routing", input);
    mo(stale, { status: "pending", requiresConfirmation: true });
    eq(await f.hub.capabilities.routingSettings(), original);
    const manual = await f.hub.capabilities.configureRouting({
      settings: { ...original.settings, instructions: "手动修改" }, expectedRevision: original.revision, commandId: "manual",
    });
    await expect(f.decide("routing", "confirm")).rejects.toThrow(/已更新/);
    eq(await f.hub.capabilities.routingSettings(), manual);
    await f.runTool("restart", "kulo_image_routing", input);
    await f.close();
    const reopened = await undoFx(f.root);
    reopened.hub.settingsAssistant.updateContext(ctx, { principalId: "local" });
    await expect(reopened.decide("restart", "confirm")).rejects.toThrow(/失效/);
    eq(await reopened.hub.capabilities.routingSettings(), manual);
  });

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
    await expect(f2.mngTool("ack-gap", s2.id, "disable")).rejects.toThrow("receipt gap");
    mo(await f2.mngTool("ack-gap", s2.id, "disable"), { status: "failed", canUndo: false });
    eq((await f2.capBy(s2.id))?.enabled, false);
    mo(await f2.mngTool("repair", s2.id, "enable"), { status: "applied", canUndo: true });
    eq((await f2.capBy(s2.id))?.enabled, true);

    mo(await f2.editCap("ed-rst", s2.id, "重启前"), { canUndo: true });
    await f2.close();
    const re = await undoFx(f2.root);
    re.hub.settingsAssistant.updateContext(ctx, { principalId: "local" });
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
    expect(await s.skTool("hid-sk", "image-generation", "disable")).toBeUndefined();
    await failCode(s.hub.skills.manage({ id: "genui-cards", action: "remove", commandId: "rm-bi", expectedRevision: (await s.skSnap()).revision }), "builtin_skill_managed");
  });
});
