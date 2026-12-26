import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY, WORKSPACE_CHECKPOINT_CAPABILITY } from "@kulo/protocol";
import { describe, expect, it } from "vitest";
import { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { buildWorkerSandboxProfile, createWorkerSandbox } from "../packages/env/src/isolation.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { runShadowCheckpoint } from "../packages/env/src/shadow-checkpoints.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import {
  GoalConvergenceDoc, auditConvergenceInvariantsInTx, createGoalWavePlanInTx,
  executeGoalWaveStep, invalidateWorkspaceGoals, reserveGoalWaveStepInTx,
  settleGoalWaveStepInTx,
} from "../packages/hub/src/goal-convergence.js";
import { MainBrainAcpRunner, MainBrainStateDoc } from "../packages/hub/src/main-brain-acp-runner.js";
import { PersonalityDoc } from "../packages/hub/src/personality.js";
import { KuloProjectsDoc } from "../packages/hub/src/projects.js";
import { pollExternalWorkerRun, startExternalWorkerRun } from "../packages/hub/src/scheduler-external-settle.js";
import { KuloStateDoc, ensureDefaultRootTopic } from "../packages/hub/src/state.js";
import { BuiltinMemoryDoc } from "../packages/hub/src/summary-source-doc.js";
import { WorkContinuityDoc, createGoalInTx } from "../packages/hub/src/work-continuity.js";
import { WorkHandoffDoc } from "../packages/hub/src/work-handoff.js";
import { reconcileWorkspaceRestores, workspaceCheckpoints } from "../packages/hub/src/workspace-checkpoints.js";
import { createFakeAcpPipe } from "./helpers/acp-harness.js";
import { makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import {
  createHubFixture, createScriptedModels, setExecutionTrustMode,
  textTurn, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { startEnvAgent } from "./helpers/net-ws-harness.js";
import { createGate, registerCleanup, stubEnv, useTempDir, waitFor, writeTree } from "./helpers/temp-env.js";

describe("Wave 5 Seatbelt", () => {
  it.skipIf(process.platform !== "darwin")("initializes Git with a locked empty template and protects sensitive ancestors", async () => {
    const root = useTempDir(), workspaceDir = path.join(root, "work");
    writeTree(workspaceDir, { ".env": "local", "app/config/.env": "private", "nested/.env.local": "local", "readonly/nested/file": "locked" });
    const protectedPaths = [path.join(workspaceDir, "app/config/.env")];
    const writeDeniedPaths = [path.join(workspaceDir, "readonly/nested/file"), path.join(workspaceDir, "copy/.git/hooks")];
    const profile = buildWorkerSandboxProfile({ writablePaths: [workspaceDir], executable: process.execPath, protectedPaths, writeDeniedPaths });
    for (const rel of ["app", "app/config", "readonly", "readonly/nested"]) {
      expect(profile).toContain(`(deny file-write-unlink (literal ${JSON.stringify(path.join(workspaceDir, rel))}))`);
    }
    const sandbox = createWorkerSandbox({ workspaceDir, protectedPaths, writeDeniedPaths });
    const connection = new Connection({ command: sandbox.command });
    const env = new RemoteExecutionEnv({ connection, id: "wave5:git", cwd: workspaceDir, shellPath: "/bin/bash" });
    const run = async (command: string) => {
      const result = await env.exec(command, { timeout: 10 }, BACKGROUND_CONTEXT);
      if (!result.ok) throw new Error(result.error.message);
      return result.value.exitCode;
    };
    try {
      expect(await run("/usr/bin/git init -q")).toBe(0);
      expect(fs.existsSync(path.join(workspaceDir, ".git/hooks"))).toBe(false);
      expect(await run("/usr/bin/git clone -q . copy")).toBe(0);
      expect(fs.existsSync(path.join(workspaceDir, "copy/.git/hooks"))).toBe(false);
      expect(await run('test -d "$GIT_TEMPLATE_DIR" && test -z "$(ls -A "$GIT_TEMPLATE_DIR")"')).toBe(0);
      for (const command of [
        'chmod u+w "$GIT_TEMPLATE_DIR"', 'touch "$GIT_TEMPLATE_DIR/file"', 'rmdir "$GIT_TEMPLATE_DIR"',
        "mkdir .git/hooks", "cat .env", "rm .env", "cat nested/.env.local", "cat app/config/.env", "rm app/config/.env", "touch readonly/nested/file",
        "mv app moved", "mv app/config moved", "mv readonly moved", "mv readonly/nested moved", "mv .git moved",
      ]) expect(await run(command), command).toBeGreaterThan(0);
      expect(await run("cat readonly/nested/file && touch ordinary")).toBe(0);
    } finally {
      connection.close();
      await sandbox.cleanup();
    }
  });
});

it("starts a fresh Worker with the restore event and drops obsolete offline reports", async ({ onTestFinished }) => {
  const ctx = BACKGROUND_CONTEXT, { models } = createScriptedModels();
  const h = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
  onTestFinished(() => h.close(ctx));
  const rt = { now: Date.now, snapshot: h.snapshot.bind(h), commit: h.commit.bind(h) };
  const event = { kind: "workspace_restored", workspaceEpoch: 1, checkpointId: "before", changedFiles: 2, previousVerificationInvalidated: true } as const;
  await h.commit(async tx => {
    (await tx.doc(KuloProjectsDoc)).projects.p = {
      id: "p", name: "project", notes: "", deviceId: "mac", directoryId: "dir", workspaceDir: "/repo",
      revision: 1, grantRevision: 1, createdAt: 1, updatedAt: 1,
    };
    (await tx.doc(KuloStateDoc)).tickets.T1 = {
      id: "T1", commandId: "one", title: "edit", goal: "write code", scope: "repo", role: "dev",
      status: "running", envId: "mac", workerConversationId: 20, workspaceDir: "/repo",
      projectId: "p", projectRevision: 1, grantRevision: 1, directoryId: "dir", checkpointParentRequestId: "brain",
      externalExecution: { binding: { kind: "antigravity", envId: "mac" }, workspaceMode: "direct" },
      runEpoch: 1, workspaceEpoch: 0, createdAt: 1, updatedAt: 1,
    };
  }, ctx);
  type Run = Extract<import("@kulo/protocol").ExternalAgentRequest, {operation: "run"}>;
  const calls: Run[] = [];
  let consumed = false;
  const deps = {
    consumeExternalPendingReports: async () => { consumed = true; return []; },
    envManager: {
      localEnvId: "mac", getEnvDescriptor: () => ({ online: true, capabilities: ["workspace-checkpoint-v1"] }),
      requestExternalAgent: async (_env: string, req: Run | {operation: "inspect"}) => {
        if (req.operation === "run") calls.push(req);
        const active = calls.at(-1)!;
        return { type: "run", run: {
          id: active.requestId, taskId: active.taskId, runEpoch: active.runEpoch, kind: active.binding.kind,
          sessionId: active.sessionId ?? "new-" + active.runEpoch, state: "running", events: [], permissions: [], text: "", nextSequence: 1,
          workspaceEpoch: req.operation === "run" ? active.workspaceEpoch : 0,
          pendingReports: req.operation === "inspect" ? [{reportId: "stale"}] : undefined,
        }};
      },
    },
  };
  const start = async (runEpoch: number) => {
    const t = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
    await startExternalWorkerRun(deps as never, t, { ticketId: "T1", runEpoch, promptOverride: "check" }, rt as never, ctx);
  };
  await start(1);
  expect(calls[0]).toMatchObject({ workspaceEpoch: 0, checkpointParentRequestId: "brain" });
  await h.commit(async tx => {
    Object.assign((await tx.doc(KuloProjectsDoc)).projects.p!, { workspaceEpoch: 1, workspaceRestored: event });
    Object.assign((await tx.doc(KuloStateDoc)).tickets.T1!, { workspaceEpoch: 1, runEpoch: 2 });
  }, ctx);
  await start(2);
  expect(calls[1]?.sessionId).toBeUndefined();
  expect(calls[1]?.workspaceEpoch).toBe(1);
  expect(calls[1]?.prompt).toContain(JSON.stringify(event));
  const before = (await h.snapshot(KuloStateDoc, ctx))!.tickets.T1!;
  await pollExternalWorkerRun(deps as never, { ticketId: "T1", runEpoch: 2, promptOverride: null }, 0, rt as never, ctx);
  expect(consumed).toBe(false);
  expect((await h.snapshot(KuloStateDoc, ctx))!.tickets.T1).toEqual(before);
});

it.each(["worker", "federated_os"])("seals the trusted %s snapshot only after process cleanup", async executor => {
  const root = useTempDir(), cwd = path.join(root, "project");
  const registry = new ProjectDirectoryRegistry({
    deviceId: "local", filePath: path.join(root, "private/grants.json"), scratchRoot: path.join(root, "scratch"),
    getExecutionTrustMode: () => "trusted",
  });
  const grant = registry.authorize({ projectId: "project", operationId: "grant", path: cwd, create: true });
  execFileSync("git", ["init", "-q"], {cwd});
  const scope = { projectId: grant.projectId, directoryId: grant.directoryId, grantRevision: grant.revision, workspaceDir: cwd, workspaceEpoch: 0 };
  const filename = path.join(cwd, "source");
  fs.writeFileSync(filename, "before");
  const acp = createFakeAcpPipe({ onTurn: turn => {
    if (turn.promptText === "edit") fs.writeFileSync(filename, "during");
    turn.emitText("done");
    turn.finish();
  } });
  const gate = createGate();
  let waiting = false;
  const env = new ExternalAgentService({
    envId: "local", rootDir: root, projectRegistry: registry, getExecutionTrustMode: () => "trusted",
    pipeFactory: async options => ({ ...await acp.pipeFactory(options), cleanup: async () => {
      if (options.cwd === cwd) { waiting = true; await gate.promise; fs.writeFileSync(filename, "after"); }
      return true;
    }}),
  });
  try {
    const req: Extract<import("@kulo/protocol").ExternalAgentRequest, {operation: "run"}> = {
      operation: "run", binding: {kind: "antigravity", envId: "local", executable: process.execPath},
      taskId: executor === "worker" ? "ticket" : "main-brain-conv-1", requestId: "first", runEpoch: 1, prompt: "edit",
      cwd, readOnly: false, allowSubagents: false, timeoutMs: 20_000, workspaceMode: "direct", workspaceEpoch: 0,
      projectId: grant.projectId, directoryId: grant.directoryId, grantRevision: grant.revision,
      mainBrain: executor === "worker" ? undefined : {mode: "main_brain", conversationId: 1, agentName: "Kulo", turnToken: "turn", posture: "federated_os"},
    };
    await env.request(req);
    await waitFor(() => waiting, 8_000);
    await expect(env.request(req)).resolves.toMatchObject({ type: "run", run: { id: "first", quiescent: false } });
    expect(acp.seenPrompts).toHaveLength(1);
    const list = async () => (await runShadowCheckpoint(registry, { ...scope, action: "checkpoint_list" })).checkpoints!;
    const [open] = await list();
    expect(open).toMatchObject({ requestId: "first", state: "open" });
    gate.resolve();
    const settled = (runId: string) => waitFor(async () => {
      const result = await env.request({ operation: "inspect", runId });
      return result.type === "run" && result.run.quiescent && result.run;
    }, 8_000);
    expect((await settled(req.requestId)).state).toBe("completed");
    expect(await list()).toEqual([expect.objectContaining({checkpointId: open!.checkpointId, state: "sealed"})]);
    const preview = await runShadowCheckpoint(registry, { ...scope, action: "checkpoint_preview", checkpointId: open!.checkpointId });
    expect(preview.changes).toContainEqual({path: "source", action: "replace"});
    await expect(env.request({...req, runEpoch: 2, requestId: "new", workspaceEpoch: 1, sessionId: acp.latestSessionId})).rejects.toThrow(/session/);
    if (executor === "worker") {
      for (const mode of ["staged", "read_only"] as const) {
        await env.request({ ...req, taskId: mode, requestId: mode, workspaceMode: mode, readOnly: mode === "read_only", prompt: "inspect" });
        const result = await settled(mode);
        expect(result.state).toBe("completed");
        expect(result.stagedCwd).not.toBe(cwd);
      }
      expect(await list()).toHaveLength(1);
    }
  } finally {
    gate.resolve();
    await env.close();
  }
});

it.each(["federated_os", "isolated_brain"] as const)("rotates %s ACP sessions after restore and sends the event once", async posture => {
  const root = useTempDir(), cwd = path.join(root, "workspace");
  writeTree(cwd, { file: "before" });
  execFileSync("git", ["init", "-q"], { cwd });
  const registry = new ProjectDirectoryRegistry({
    deviceId: "local", filePath: path.join(root, "private", "grants.json"), scratchRoot: path.join(root, "scratch"),
    getExecutionTrustMode: () => "trusted",
  });
  const grant = registry.authorize({ projectId: "one", path: cwd, operationId: "authorize" });
  const scope = { projectId: grant.projectId, directoryId: grant.directoryId, workspaceDir: grant.workspaceDir, grantRevision: grant.revision, workspaceEpoch: 0 };
  const project: import("@kulo/protocol").ProjectView = { ...scope, id: grant.projectId, name: "one", deviceId: "local", deviceName: "Mac",
    availability: "ready", revision: 1, createdAt: 1, updatedAt: 1, notes: "" };
  const acp = createFakeAcpPipe({ onTurn(turn) {
    if (posture === "federated_os" && acp.seenPrompts.length === 2) writeTree(cwd, { file: "agent" });
    turn.emitText("ok");
    turn.finish();
  } });
  const env = makeEnvDescriptor({ capabilities: [WORKSPACE_CHECKPOINT_CAPABILITY, EXTERNAL_AGENT_PROJECT_BRAIN_CAPABILITY] });
  const service = new ExternalAgentService({ envId: env.id, rootDir: root, projectRegistry: registry,
    pipeFactory: acp.pipeFactory, getExecutionTrustMode: () => "trusted" });
  registerCleanup(() => service.close());
  const models = createScriptedModels({ provider: "test-api" }).models;
  const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  registerCleanup(() => harness.close(BACKGROUND_CONTEXT));
  const conv = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "test-api", modelId: "test-model" } } });
  const cid = Number(conv.id);
  await harness.commit(async tx => {
    (await tx.doc(KuloProjectsDoc)).projects[project.id] = project;
    ensureDefaultRootTopic(await tx.doc(KuloStateDoc)).projectId = project.id;
  }, BACKGROUND_CONTEXT);
  const readProject = async () => (await harness.snapshot(KuloProjectsDoc, BACKGROUND_CONTEXT))!.projects[project.id]!;
  const checkpointsHub: Parameters<typeof workspaceCheckpoints>[0] = {
    harness, projects: { ensureAuthorized: readProject },
    envManager: { getEnvDescriptor: () => env, getExecutionTrustMode: () => "trusted",
      workspaceCheckpoint: (_, request) => runShadowCheckpoint(registry, request) },
  };
  let requestId = "";
  const runner = new MainBrainAcpRunner({
    harness, pollIntervalMs: 5, onLiveChange: () => {}, listProjects: async () => [{ ...project, ...await readProject() }],
    getTopicMeta: async () => ({ projectId: project.id, conversationId: cid }),
    envManager: {
      localEnvId: env.id, getEnvDescriptor: () => env, listEnvs: () => [env],
      requestExternalAgent: async (_, request) => {
        if (request.operation === "run") requestId = request.requestId;
        return service.request(request);
      },
    },
    getSettings: () => ({
      executor: { executionTrustMode: "trusted" },
      model: { defaultProvider: "test-api", defaultModel: "test-model", mainBrain: { provider: "acp:antigravity", modelId: "gemini-4-neon", posture, postureExplicit: true } },
      externalClients: { test: { id: "test", kind: "antigravity", envId: env.id, executable: process.execPath,
        models: [{ id: "gemini-4-neon", name: "Neon" }], updatedAt: 1, verifiedAt: 1 } },
    }),
  });
  registerCleanup(() => runner.close());
  const run = async () => {
    const before = acp.seenPrompts.length;
    await runner.enqueueTurn({ topicId: "root", conversationId: cid, promptText: "continue" }).done;
    expect(acp.seenPrompts).toHaveLength(before + 1);
    await waitFor(async () => {
      const result = await service.request({ operation: "inspect", runId: requestId });
      return result.type === "run" && result.run.quiescent;
    }, 8_000);
    return acp.latestSessionId;
  };
  const first = await run();
  expect(await run()).toBe(first);
  const checkpoints = (await runShadowCheckpoint(registry, { ...scope, action: "checkpoint_list" })).checkpoints ?? [];
  if (posture === "isolated_brain") {
    expect(checkpoints).toHaveLength(0);
    expect(acp.pipes).toHaveLength(1);
    await runShadowCheckpoint(registry, { ...scope, action: "checkpoint_begin", requestId: "worker", ticketId: "ticket", runEpoch: 1 });
    writeTree(cwd, { file: "agent" });
    const sealed = await runShadowCheckpoint(registry, { ...scope, action: "checkpoint_seal", requestId: "worker" });
    checkpoints.push(sealed.checkpoint!);
  } else {
    expect(checkpoints).toContainEqual(expect.objectContaining({ state: "sealed", conversationId: cid, requestId }));
  }
  const checkpointId = checkpoints.find(c => c.requestId === (posture === "isolated_brain" ? "worker" : requestId))!.checkpointId;
  const bindings = await harness.snapshot(MainBrainStateDoc, BACKGROUND_CONTEXT);
  expect(Object.values(bindings?.byAssistant ?? {})).toContainEqual(expect.objectContaining({ sessionId: first }));
  const preview = await workspaceCheckpoints(checkpointsHub, project.id, { action: "preview", checkpointId });
  const result = await workspaceCheckpoints(checkpointsHub, project.id, {
    action: "restore", checkpointId, expectedDigest: preview.digest!, confirmSaved: true,
  });
  expect(fs.readFileSync(path.join(cwd, "file"), "utf8")).toBe("before");
  expect(result.workspaceEpoch).toBe(1);
  const forgotten = await harness.snapshot(MainBrainStateDoc, BACKGROUND_CONTEXT);
  expect(forgotten?.sessions[cid]).toBeUndefined();
  expect(forgotten?.byAssistant).toEqual({});
  // A stale assistant binding arriving after the transaction must not re-enable resume.
  if (posture === "federated_os") await harness.commit(async tx => {
    (await tx.doc(MainBrainStateDoc)).sessions[cid] = structuredClone(bindings!.sessions[cid]!);
  }, BACKGROUND_CONTEXT);
  const next = await run();
  expect(next).not.toBe(first);
  if (posture === "isolated_brain") expect(acp.pipes).toHaveLength(2);
  expect(result.restored).toMatchObject({ kind: "workspace_restored", checkpointId, changedFiles: 1, previousVerificationInvalidated: true });
  const event = acp.seenPrompts[2]!.split("\n").find(line => line.includes("workspace_restored"));
  expect(JSON.parse(event!)).toEqual(result.restored);
  expect(await run()).toBe(next);
  expect(acp.seenPrompts[3]).not.toContain("workspace_restored");
  const updated = await harness.snapshot(MainBrainStateDoc, BACKGROUND_CONTEXT);
  expect(updated?.sessions[cid]?.workspaceEpoch).toBe(1);
  expect(Object.values(updated?.byAssistant ?? {})).toContainEqual(expect.objectContaining({ sessionId: next }));
});

it("invalidates only restored project evidence, keeps historical success and discards stale verification", async () => {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "wave5-goals", docs: [
    KuloProjectsDoc, KuloStateDoc, AssistantDoc, WorkContinuityDoc, GoalConvergenceDoc, WorkHandoffDoc, BuiltinMemoryDoc, PersonalityDoc,
  ] }));
  const harness = await Harness.open(new MemoryStorage(), { registry, models: createModels() }, BACKGROUND_CONTEXT);
  try {
    const conversationId = Number((await harness.root(BACKGROUND_CONTEXT)).id);
    const target = { goalId: "test-goal", waveId: "code", stepId: "verify" };
    await harness.commit(async (tx) => {
      ensureDefaultRootTopic(await tx.doc(KuloStateDoc));
      (await tx.doc(KuloProjectsDoc)).projects.p = {
        id: "p", name: "p", workspaceDir: "/work", directoryId: "dir", deviceId: "local",
        grantRevision: 1, revision: 1, createdAt: 1, updatedAt: 1, notes: "",
      };
      await createGoalInTx(tx, {
        id: target.goalId, projectId: "p", topicId: "root", conversationId, userWords: "检查回归测试",
        assistantDistillation: "检查回归测试", stopCondition: "回归测试通过", deliveryTarget: "root",
      });
      await createGoalWavePlanInTx(tx, {
        goalId: target.goalId, authorizedSources: ["local"],
        waves: [{ id: target.waveId, waveSteps: [{ id: target.stepId, title: "验证代码", primarySource: "local", evidenceIds: ["epoch0"], assetIds: ["att_epoch0"] }] }],
      });
    }, BACKGROUND_CONTEXT);
    const reserve = () => harness.commit((tx) => reserveGoalWaveStepInTx(tx, target), BACKGROUND_CONTEXT);
    const settle = async (reserved: Awaited<ReturnType<typeof reserve>>) => {
      const executed = await executeGoalWaveStep({ reserved, runStep: async () => ({ summary: "回归测试 8 项全部通过", deliverable: "8 tests passed" }) });
      return harness.commit((tx) => settleGoalWaveStepInTx(tx, { ...target, reservationId: reserved.reservation.reservationId, executed }), BACKGROUND_CONTEXT);
    };
    expect((await settle(await reserve())).goalCompleted).toBe(true);
    const restore = (epoch: number) => harness.commit(async (tx) => {
      (await tx.doc(KuloProjectsDoc)).projects.p!.workspaceEpoch = epoch;
      await invalidateWorkspaceGoals(tx, "p", epoch);
      expect(await auditConvergenceInvariantsInTx(tx)).toEqual([]);
    }, BACKGROUND_CONTEXT);
    await harness.commit(async (tx) => {
      await invalidateWorkspaceGoals(tx, "other", 1);
      expect((await tx.doc(WorkContinuityDoc)).goals[target.goalId]?.status).toBe("completed");
    }, BACKGROUND_CONTEXT);
    await restore(1);
    const plan = (await harness.snapshot(GoalConvergenceDoc, BACKGROUND_CONTEXT))!.plans[target.goalId]!;
    expect(plan.waves[0]!.waveSteps[0]).toMatchObject({
      status: "rework_pending", workspaceEpoch: 0, verifiedEvidenceRefs: [],
      invalidatedReceipts: [{ workspaceEpoch: 0, evidenceIds: ["epoch0"], assetIds: ["att_epoch0"], receipt: { verdict: "accepted" } }],
    });
    const stale = await reserve();
    expect(stale.reservation.workspaceEpoch).toBe(1);
    await restore(2);
    expect((await settle(stale)).outcome).toBe("discarded_stale_generation");
    const fresh = await settle(await reserve());
    expect(fresh.goalCompleted).toBe(true);
    expect(fresh.plan.waves[0]!.waveSteps[0]!.workspaceEpoch).toBe(2);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});


function shadow(gitRepo = true) {
  const root = useTempDir(), cwd = path.join(root, "work");
  const reopen = () => new ProjectDirectoryRegistry({
    deviceId: "local", filePath: path.join(root, "private/grants.json"), scratchRoot: path.join(root, "scratch"),
    getExecutionTrustMode: () => "trusted",
  });
  let registry = reopen();
  const g = registry.authorize({ projectId: "p", operationId: "grant", path: cwd, create: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd });
  if (gitRepo) git("init", "-q", "-b", "main");
  const dir = path.join(registry.privateDirectory, "checkpoints", g.directoryId), state = path.join(dir, "state.json");
  const file = (name: string) => path.join(cwd, name);
  const write = (name: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), data);
  };
  const scope = { projectId: "p", directoryId: g.directoryId, grantRevision: g.revision, workspaceDir: cwd, workspaceEpoch: 0 };
  const run = (req: import("@kulo/protocol").WorkspaceCheckpointRequest) => runShadowCheckpoint(registry, req);
  const begin = (requestId = "writer", parentRequestId?: string) => run({ ...scope, action: "checkpoint_begin", requestId, parentRequestId });
  const seal = (requestId = "writer") => run({ ...scope, action: "checkpoint_seal", requestId });
  const preview = (checkpointId: string, throughId?: string) => run({ ...scope, action: "checkpoint_preview", checkpointId, throughId });
  const restore = async (checkpointId: string, digest?: string, throughId?: string) => run({
    ...scope, action: "checkpoint_restore", checkpointId, throughId, expectedDigest: digest ?? (await preview(checkpointId, throughId)).digest!,
  });
  return { root, dir, state, file, write, git, scope, run, begin, seal, preview, restore, registry, restart: () => { registry = reopen(); } };
}

describe("Wave 5 independent native Git store", () => {
  it("retains exact filtered bytes and modes after deleting the only original branch and pruning the source", async () => {
    const { dir, state, git, write, file, begin, seal, restore, restart } = shadow();
    write("base", "initial");
    git("add", "--", "base");
    git("commit", "-qm", "initial");
    write("base", "saved in stash");
    git("stash", "push", "-q");
    git("switch", "-qc", "ephemeral");
    const bytes = Buffer.from("$Id$\nfirst\r\nsecond\r\nlast");
    write("raw.txt", bytes);
    git("add", "--", "raw.txt");
    git("commit", "-qm", "temporary");
    git("switch", "-q", "main");
    write("raw.txt", bytes);
    fs.chmodSync(file("raw.txt"), 0o755);
    write(".gitattributes", "*.txt text eol=crlf ident filter=trap\n");
    git("config", "filter.trap.clean", "touch filter-ran && cat");
    write(".git/info/exclude", "docs/\ndev/\nAGENTS.md\n");
    write(".gitignore", "local/\n");
    for (const p of ["docs/a", "dev/b", "AGENTS.md", ".env", ".env.dev", "local/foreign", "kulo.sqlite", "a/id_ed25519"]) write(p, "private-only-" + p);
    const odd = "nested/--file\t\n:(glob)*";
    write(odd, Buffer.from([0, 254, 13, 10]));
    const original = () => [fs.readFileSync(file(".git/index")), git("show-ref"), git("stash", "list"), git("rev-parse", "HEAD")];
    const initial = original();
    const id = (await begin()).checkpoint!.checkpointId;
    expect(original()).toEqual(initial);
    write("raw.txt", "edited");
    fs.chmodSync(file("raw.txt"), 0o644);
    fs.unlinkSync(file(odd));
    restart();
    expect((await begin()).checkpoint?.checkpointId).toBe(id);
    expect((await seal()).checkpoint?.coverage).toBe("complete");
    expect(original()).toEqual(initial);
    git("branch", "-D", "ephemeral");
    git("reflog", "expire", "--expire=now", "--all");
    git("gc", "--prune=now");
    const afterGC = original();
    const meta = fs.readFileSync(state, "utf8");
    expect(meta).not.toContain("first");
    const tree = JSON.parse(meta).entries[0].beforeTree;
    const names = git("--git-dir=" + path.join(dir, "git"), "ls-tree", "-rz", "--name-only", tree).toString().split("\0").filter(Boolean);
    expect(names.sort()).toEqual([".gitattributes", ".gitignore", "base", odd, "raw.txt"].sort());
    expect(fs.existsSync(path.join(dir, "git/objects/info/alternates"))).toBe(false);
    expect(fs.readFileSync(path.join(dir, "git/info/attributes"), "utf8")).toContain("* -text -ident -filter -working-tree-encoding -eol");
    expect((await restore(id)).workspaceEpoch).toBe(1);
    expect(fs.readFileSync(file("raw.txt"))).toEqual(bytes);
    expect(fs.statSync(file("raw.txt")).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(file(odd))).toEqual(Buffer.from([0, 254, 13, 10]));
    expect(fs.existsSync(file("filter-ran"))).toBe(false);
    expect(original()).toEqual(afterGC);
  });

  it("aborts the entire batch on conflicts, preserves unrelated paths and can undo exactly the actual writes", async () => {
    const { write, file, scope, begin, seal, preview, restore } = shadow();
    write("a", "old"); write("b", "deleted"); write("skip", "old"); write("unrelated", "initial");
    const id = (await begin()).checkpoint!.checkpointId;
    write("a", "agent"); write("new", "created"); write("skip", "agent");
    fs.unlinkSync(file("b"));
    await seal();
    write("personal", "outside"); write("unrelated", "updated"); write("skip", "old");
    const inode = fs.statSync(file("skip")).ino;
    const digest = (await preview(id)).digest;
    write("a", "external");
    expect(await restore(id, digest)).toMatchObject({ code: "checkpoint_conflict", conflicts: ["a"] });
    expect(fs.readFileSync(file("a"), "utf8")).toBe("external");
    expect(fs.existsSync(file("b"))).toBe(false);
    expect(fs.existsSync(file("new"))).toBe(true);
    write("a", "agent");
    const first = await restore(id, digest);
    expect(first.restored).toMatchObject({ changedFiles: 3, workspaceEpoch: 1 });
    expect(await restore(id, digest)).toMatchObject({ digest, workspaceEpoch: 1, undoId: first.undoId });
    expect(fs.readFileSync(file("a"), "utf8")).toBe("old");
    expect(fs.readFileSync(file("b"), "utf8")).toBe("deleted");
    expect(fs.existsSync(file("new"))).toBe(false);
    scope.workspaceEpoch = 1;
    write("personal", "later");
    expect((await restore(first.undoId!)).workspaceEpoch).toBe(2);
    expect(fs.readFileSync(file("a"), "utf8")).toBe("agent");
    expect(fs.existsSync(file("b"))).toBe(false);
    expect(fs.readFileSync(file("new"), "utf8")).toBe("created");
    expect(fs.readFileSync(file("unrelated"), "utf8")).toBe("updated");
    expect(fs.readFileSync(file("personal"), "utf8")).toBe("later");
    expect(fs.statSync(file("skip")).ino).toBe(inode);
  });
});

it("surfaces unsupported, partial and unsafe paths without following symlinks or inherited Git configuration", async () => {
  expect((await shadow(false).begin()).code).toBe("checkpoint_unsupported_non_git");
  const { write, file, root, begin, seal, dir, restore, registry } = shadow();
  write("large", Buffer.alloc(8 * 1024 * 1024 + 1));
  write("ok", "before");
  fs.symlinkSync(root, file("link"));
  write("inner/file", "nested-only");
  execFileSync("git", ["init", "-q"], { cwd: file("inner") });
  const bogus = path.join(root, "missing");
  stubEnv({ GIT_CONFIG_COUNT: "8", GIT_OBJECT_DIRECTORY: bogus, GIT_ALTERNATE_OBJECT_DIRECTORIES: bogus,
    GIT_INDEX_FILE: bogus, GIT_DIR: bogus, GIT_COMMON_DIR: bogus, GIT_WORK_TREE: bogus });
  const entry = (await begin()).checkpoint!;
  expect(entry.coverage).toBe("partial");
  expect(entry.excludedCount).toBeGreaterThanOrEqual(3);
  write("ok", "after");
  await seal();
  expect((await restore(entry.checkpointId)).code).toBe("checkpoint_partial");
  expect(fs.readFileSync(file("ok"), "utf8")).toBe("after");
  expect(fs.existsSync(bogus)).toBe(false);
  registry.revoke("p");
  expect(fs.existsSync(dir)).toBe(false);
  await expect(begin()).rejects.toThrow("revoked");
});

it("refuses a replaced parent, missing objects and stale grants before writing anything", async () => {
  const { file, write, root, dir, scope, begin, seal, run, restore } = shadow();
  write("other", "old"); write("sub/file", "a");
  const id = (await begin()).checkpoint!.checkpointId;
  write("other", "new"); write("sub/file", "b");
  await seal();
  await expect(run({ ...scope, grantRevision: 2, action: "checkpoint_list" })).rejects.toThrow("stale");
  fs.renameSync(file("sub"), path.join(root, "outside"));
  fs.symlinkSync(path.join(root, "outside"), file("sub"));
  expect((await restore(id)).conflicts).toContain("sub/file");
  expect(fs.readFileSync(file("other"), "utf8")).toBe("new");
  fs.unlinkSync(file("sub"));
  fs.renameSync(path.join(root, "outside"), file("sub"));
  const h = execFileSync("git", ["hash-object", "--stdin"], { input: "a", encoding: "utf8" }).trim();
  fs.unlinkSync(path.join(dir, "git/objects", h.slice(0, 2), h.slice(2)));
  await expect(restore(id)).rejects.toThrow("checkpoint_missing_object");
  expect(fs.readFileSync(file("other"), "utf8")).toBe("new");
});

it("checks intervening edits across multiple turns and distinguishes handoff from mixed writers", async () => {
  const { write, begin, seal, preview, restore } = shadow();
  write("code", "v1");
  const first = (await begin("parent")).checkpoint!.checkpointId;
  await begin("child", "parent");
  expect((await preview(first)).code).toBe("checkpoint_busy");
  write("code", "v2");
  expect((await seal("child")).checkpoint?.mixed).toBeUndefined();
  expect((await seal("parent")).checkpoint?.mixed).toBeUndefined();
  write("code", "manual");
  const second = (await begin("next")).checkpoint!.checkpointId;
  write("code", "v3");
  await seal("next");
  expect(await restore(first, undefined, second)).toMatchObject({ code: "checkpoint_conflict", conflicts: ["code"] });
  const mixed = (await begin("a")).checkpoint!.checkpointId;
  await begin("b");
  await seal("a"); await seal("b");
  expect((await preview(mixed)).code).toBe("checkpoint_mixed");
});

it("cleans interrupted private copies and prunes only expired trees while retaining the next turn", async () => {
  const { run, write, file, state, scope, dir, begin, seal, restore, restart } = shadow();
  write("code", "first");
  await begin("old");
  write("code", "second");
  await seal("old");
  const kept = (await begin("recent")).checkpoint!;
  write("code", "third");
  await seal("recent");
  const saved = JSON.parse(fs.readFileSync(state, "utf8"));
  saved.entries[0].createdAt = 1;
  fs.writeFileSync(state, JSON.stringify(saved));
  const incoming = path.join(dir, "incoming");
  fs.mkdirSync(incoming);
  fs.writeFileSync(path.join(incoming, "partial"), "interrupted");
  restart();
  const res = await run({ ...scope, action: "checkpoint_list" });
  expect(res.checkpoints?.map(c => c.checkpointId)).toEqual([kept.checkpointId]);
  expect(fs.existsSync(incoming)).toBe(false);
  expect((await restore(kept.checkpointId)).workspaceEpoch).toBe(1);
  expect(fs.readFileSync(file("code"), "utf8")).toBe("second");
});

it("replays only journal targets after a crash and expires old unreachable blobs", async () => {
  const { run, write, file, state, scope, dir, begin, seal, restore, restart } = shadow();
  write("a", "1"); write("b", "1");
  const id = (await begin()).checkpoint!.checkpointId;
  write("a", "2"); write("b", "2");
  await seal();
  const result = await restore(id);
  const saved = JSON.parse(fs.readFileSync(state, "utf8"));
  const undo = saved.entries.pop();
  saved.journal = { undo, digest: saved.digest, checkpointId: id };
  saved.epoch = 0;
  delete saved.restored; delete saved.digest; delete saved.undoId;
  fs.writeFileSync(state, JSON.stringify(saved));
  write("b", "2"); write("personal", "keep");
  restart();
  const replay = await run({ ...scope, action: "checkpoint_list" });
  expect(replay.restored).toEqual(result.restored);
  expect(fs.readFileSync(file("b"), "utf8")).toBe("1");
  expect(fs.readFileSync(file("personal"), "utf8")).toBe("keep");
  expect(replay.checkpoints).toHaveLength(2);
  const expired = JSON.parse(fs.readFileSync(state, "utf8"));
  expect(expired.journal).toBeUndefined();
  for (const entry of expired.entries) entry.createdAt = 1;
  fs.writeFileSync(state, JSON.stringify(expired));
  expect((await run({ ...scope, action: "checkpoint_list" })).checkpoints).toEqual([]);
  const h = undo.beforeTree;
  expect(fs.existsSync(path.join(dir, "git/objects", h.slice(0, 2), h.slice(2)))).toBe(false);
});

it("brackets a real built-in member and requires an owner-confirmed, digest-bound restore over HTTP", async () => {
  const models = [{ id: "test-model" }, { id: "member-api" }];
  const f = await createHubFixture({
    enableLocalEnv: true, http: true, worker: [toolTurn("write", { path: "code", content: "new" }), textTurn("ok")],
    config: { roles: {}, externalClients: {}, model: { subscriptionModels: { openai: models } } }, scripted: { models },
  });
  const { hub } = f;
  await setExecutionTrustMode(hub, "trusted");
  const agent = await hub.collaboration.saveAgent({ name: "Coder", instructions: "编辑代码", memory: "",
    assistant: { defaultModel: "member-api", defaultProvider: "openai", thinkingLevel: "off" } });
  const cwd = path.join(f.dir, "project");
  writeTree(cwd, { code: "old" });
  execFileSync("git", ["init", "-q"], { cwd });
  const project = await hub.projects.create({ name: "test", commandId: "grant", deviceId: "local", workspaceDir: cwd });
  const card = await hub.dispatchTicket({ commandId: "edit", title: "edit", goal: "edit code", scope: "project",
    workspaceMode: "direct", projectId: project.id, memberId: agent.id });
  await waitForTicketStatus(hub, card.id, "ready", { requireClean: true, timeoutMs: 15_000 });
  const call = (body: unknown) => f.api!.post<import("@kulo/protocol").WorkspaceCheckpointResult>(
    "/api/projects/" + project.id + "/checkpoints", body, { headers: { origin: f.server!.url } });
  const list = await call({ action: "list" });
  expect(list.status, list.text).toBe(200);
  expect(list.data.checkpoints).toMatchObject([{ ticketId: card.id, state: "sealed" }]);
  const checkpointId = list.data.checkpoints![0]!.checkpointId;
  const { data } = await call({ action: "preview", checkpointId });
  expect(data.changes).toEqual([{ path: "code", action: "replace" }]);
  const confirm = { action: "restore", checkpointId, expectedDigest: data.digest };
  expect((await call(confirm)).status).toBe(400);
  expect((await call({ ...confirm, expectedDigest: "0".repeat(64), confirmSaved: true })).status).toBe(409);
  expect(fs.readFileSync(path.join(cwd, "code"), "utf8")).toBe("new");
  const accepted = await call({ ...confirm, confirmSaved: true });
  expect(accepted.status, accepted.text).toBe(200);
  expect(accepted.data.workspaceEpoch).toBe(1);
  expect(fs.readFileSync(path.join(cwd, "code"), "utf8")).toBe("old");
  expect((await hub.projects.get(project.id)).workspaceRestored).toEqual(accepted.data.restored);
}, 30_000);

it("negotiates remote checkpoint RPC and reconciles a lost restore reply exactly once", async () => {
  const deviceId = "wave5-peer", authToken = randomUUID();
  const f = await createHubFixture({ http: true, config: { envTokens: { [deviceId]: authToken } } });
  await setExecutionTrustMode(f.hub, "trusted");
  const rootDir = path.join(f.dir, "device"), cwd = path.join(f.dir, "git");
  fs.mkdirSync(rootDir);
  writeTree(cwd, { work: "original" });
  execFileSync("git", ["init", "-q"], { cwd });
  await startEnvAgent({ envId: deviceId, hubUrl: f.server!.envWsUrl, rootDir, authToken, reconnect: false });
  const env = f.hub.envManager;
  expect(env.getEnvDescriptor(deviceId)?.capabilities).toContain("workspace-checkpoint-v1");
  const p = await f.hub.projects.create({ name: "remote", commandId: "one", deviceId, workspaceDir: cwd });
  const key = { projectId: p.id, directoryId: p.directoryId, grantRevision: p.grantRevision, workspaceDir: cwd,
    workspaceEpoch: 0, requestId: "remote-run" };
  const first = await env.workspaceCheckpoint(deviceId, { ...key, action: "checkpoint_begin" });
  writeTree(cwd, { work: "change on peer" });
  await env.workspaceCheckpoint(deviceId, { ...key, action: "checkpoint_seal" });
  const checkpointId = first.checkpoint!.checkpointId;
  const preview = await workspaceCheckpoints(f.hub, p.id, { action: "preview", checkpointId });
  const disconnected: Parameters<typeof workspaceCheckpoints>[0] = {
    projects: f.hub.projects, harness: f.hub.harness, envManager: {
      getEnvDescriptor: id => env.getEnvDescriptor(id), getExecutionTrustMode: () => "trusted",
      async workspaceCheckpoint(id, request) {
        const reply = await env.workspaceCheckpoint(id, request);
        if (request.action === "checkpoint_restore") throw new Error("lost reply");
        return reply;
      },
    },
  };
  await expect(workspaceCheckpoints(disconnected, p.id, {
    action: "restore", checkpointId, expectedDigest: preview.digest!, confirmSaved: true,
  })).rejects.toMatchObject({ code: "checkpoint_unavailable" });
  expect(fs.readFileSync(path.join(cwd, "work"), "utf8")).toBe("original");
  await reconcileWorkspaceRestores(f.hub, deviceId);
  await reconcileWorkspaceRestores(f.hub, deviceId);
  expect((await f.hub.projects.get(p.id)).workspaceEpoch).toBe(1);
  const latest = await workspaceCheckpoints(f.hub, p.id, { action: "list" });
  expect(latest.checkpoints?.map(e => e.state)).toEqual(["sealed", "undo"]);
  await env.revokeProjectDirectory(deviceId, p.id);
  expect(fs.existsSync(path.join(rootDir, ".kulo-env/checkpoints", p.directoryId))).toBe(false);
});
