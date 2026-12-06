import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager, type ExternalAgentToolHandler } from "@kulo/env";
import type {
  AgentDispatchPolicy, AgentTaskKind, ExternalAgentDetection, ExternalAgentKind,
  ExternalAgentQuickConnectResult, ExternalAgentRequest, ExternalAgentResponse,
  ExternalAgentRun, ExternalAgentScanResult, KuloSettingsView, RolePreset,
} from "@kulo/protocol";
import { AgentConfigurationDoc, KuloAgentConfiguration, type AgentConfigurationOptions } from "../packages/hub/src/agent-configuration.js";
import { SettingsAssistant, SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { allUserText, collectContextTools, createHubFixture, reportTurn, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

const SECRET = "test-only-native-secret-42";
const CAPS = {
  resume: true, cancel: true, models: true, permissions: true,
  collaboration: true, terminalEvidence: "native" as const,
};
const rej = (p: Promise<unknown>, m: object) => expect(p).rejects.toMatchObject(m);
type NativeRun = Extract<ExternalAgentRequest, { operation: "run" }>;
interface Action { name: "kulo_dispatch" | "kulo_steer"; args: Record<string, unknown> }
interface Plan { needle: string; steps: Array<Action | (() => Action)>; used?: number }
const models = createModels();
models.setProvider(fauxProvider({ provider: "setup", models: [{ id: "chat" }] }).provider);

function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  registerCleanup(resolve);
  return { promise, release: resolve };
}
const extRole = (id: string, kind: ExternalAgentKind, x: Partial<RolePreset> = {}): RolePreset => makeRolePreset({
  id, label: kind === "codex" ? "Codex" : kind === "claude-code" ? "Claude Code" : kind,
  whenToUse: "Use configured native client", prompt: "Return evidence.", readOnly: true,
  provider: "native-only", modelId: `${kind}-native-model`,
  external: { kind, envId: "computer-a", verifiedAt: 1_700_000_000_000 }, ...x,
});
const cx = (x?: Partial<RolePreset>) => extRole("codex", "codex", x);
const cc = (x?: Partial<RolePreset>) => extRole("claude-code", "claude-code", x);
const pol = (d: AgentTaskKind[], projectIds?: string[]) =>
  ({ dispatchPolicy: { defaultFor: d, ...(projectIds ? { projectIds } : {}) } });
const act = (commandId: string, taskKind: AgentTaskKind = "coding", x: Record<string, unknown> = {}): Action => ({
  name: "kulo_dispatch",
  args: { command_id: commandId, title: "任务", goal: "Done.", scope: "workspace", role: "coder", task_kind: taskKind, ...x },
});
const toolRes = (ctxs: TranscriptContext[], name = "kulo_dispatch") =>
  ctxs.at(-1)?.messages.filter((m) => m.role === "toolResult" && m.toolName === name) ?? [];

beforeEach(() => {
  const ex = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : ex(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "",
  });
});
afterEach(() => vi.restoreAllMocks());

async function cfgFixture() {
  const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, BG);
  await harness.root(BG, { agent: { model: { provider: "setup", modelId: "chat" } } });
  registerCleanup(() => harness.close(BG));
  const state = {
    active: true, committed: 0, failAfterCommit: false,
    settings: { blocks: { roles: { revision: 1, value: {} } } } as KuloSettingsView,
  };
  const env = makeEnvDescriptor({
    id: "local", name: "Work Mac", platform: "darwin", arch: "arm64", rootDir: "/tmp/work", capabilities: ["fs", "bash"],
  });
  const projects = [
    { id: "project-local", name: "Local", envId: "local" },
    { id: "project-remote", name: "Remote", envId: "other" },
  ];
  const listProjects = vi.fn<NonNullable<AgentConfigurationOptions["projects"]>>(async () => structuredClone(projects));
  const detection: ExternalAgentDetection = {
    kind: "codex", installed: true, executable: "/usr/local/bin/codex",
    version: "1.0.0", authenticated: null, models: [], capabilities: CAPS,
  };
  const request = vi.fn<AgentConfigurationOptions["request"]>(async (_e, inp) => ({
    type: "detection",
    detection: {
      ...detection,
      kind: inp.operation === "detect" ? inp.kind : inp.operation === "probe" ? inp.binding.kind : "codex",
    },
  }));
  const verifyRoundtrip = vi.fn<NonNullable<AgentConfigurationOptions["verifyRoundtrip"]>>(
    async () => ({ sessionId: "s1", version: "1.0.0" }),
  );
  async function mutRole(
    key: string, expectedRev: number, field: "commits" | "removals", commitObj: unknown, apply: () => void, errMsg: string,
  ) {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(AgentConfigurationDoc);
      const map = (doc[field] ??= {});
      if (map[key]) return;
      if (state.settings.blocks.roles.revision !== expectedRev) throw new Error("stale roles");
      apply();
      state.settings.blocks.roles.revision += 1;
      map[key] = commitObj as never;
    }, BG);
    if (state.failAfterCommit) {
      state.failAfterCommit = false;
      throw new Error(errMsg);
    }
    return structuredClone(state.settings);
  }
  const saveRole = vi.fn<AgentConfigurationOptions["saveRole"]>((inp) => mutRole(
    inp.operationKey, inp.expectedRevision, "commits", inp.commit,
    () => {
      state.settings.blocks.roles.value[inp.role.id] = structuredClone(inp.role);
      state.committed += 1;
    }, "apply failed",
  ));
  const removeRole = vi.fn<NonNullable<AgentConfigurationOptions["removeRole"]>>((inp) => mutRole(
    inp.operationKey, inp.expectedRevision, "removals", inp.commit,
    () => { delete state.settings.blocks.roles.value[inp.agentId]; }, "remove apply failed",
  ));
  const options: AgentConfigurationOptions = {
    harness, settings: () => state.settings, envs: () => [env], projects: listProjects,
    request, verifyRoundtrip, saveRole, removeRole,
    assertContext: async () => { if (!state.active) throw new Error("inactive page"); },
    redact: (v) => v.split(SECRET).join("[hidden]"),
  };
  const service = new KuloAgentConfiguration(options);
  const prepare = (kind: ExternalAgentKind = "codex", clientId = "window-a", agentId?: string) =>
    service.prepare({ clientId, agentId, kind, envId: "local" });
  const probed = async (kind: ExternalAgentKind = "codex", clientId = "window-a") => {
    const d = await prepare(kind, clientId);
    return service.probe(d.clientId, d.revision);
  };
  const upd = (d: { clientId: string; revision: number }, patch: unknown) =>
    service.updateDraft({ clientId: d.clientId, expectedRevision: d.revision, patch: patch as never });
  const save = (d: { clientId: string; revision: number }, commandId: string) =>
    service.save({ clientId: d.clientId, expectedRevision: d.revision, commandId });
  const verify = (d: { clientId: string; revision: number }, commandId: string, runTest = true) =>
    service.verify({ clientId: d.clientId, expectedRevision: d.revision, commandId, runTest: runTest as true });
  return {
    harness, state, roles: state.settings.blocks.roles.value, options, service, env,
    projects, listProjects, detection, request, verifyRoundtrip, prepare, probed, upd, save, verify,
  };
}

async function hubFixture(opts: {
  roles?: Record<string, RolePreset>; plans: Plan[]; relayAction?: Action;
  maxConcurrentWorkers?: number; workerEnvIds?: string[]; holdNative?: Set<ExternalAgentKind>;
  beforeAction?: (action: Action) => Promise<void>;
}) {
  const routerContexts: TranscriptContext[] = [];
  let relayUsed = false;
  let taskHandler: ExternalAgentToolHandler | undefined;
  const origInstall = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) taskHandler = h;
    origInstall.call(this, h);
  });
  const base = await createHubFixture({
    prefix: "kulo-assign-", modelId: "assign-m", enableLocalEnv: false,
    respond: async (ctx) => {
      const names = collectContextTools(ctx);
      if (names.has("kulo_dispatch")) {
        routerContexts.push({ ...ctx, messages: [...ctx.messages] });
        const last = JSON.stringify(ctx.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
        let a: Action | undefined;
        if (last.includes("[KULO_WORKER_RELAY]") || last.includes("[KULO_WORKER_RECOVERY]")) {
          if (!relayUsed && opts.relayAction) {
            relayUsed = true;
            a = opts.relayAction;
          }
        } else {
          const text = allUserText(ctx);
          const plan = [...opts.plans].reverse().find((c) => text.includes(c.needle));
          const step = plan?.steps[plan.used ?? 0];
          if (plan && step) {
            plan.used = (plan.used ?? 0) + 1;
            a = typeof step === "function" ? step() : step;
          }
        }
        if (a) await opts.beforeAction?.(a);
        return a ? toolTurn(a.name, a.args) : textTurn("已处理。");
      }
      if (names.has("kulo_report") && !ctx.messages.some((m) => m.role === "toolResult" && m.toolName === "kulo_report")) {
        return reportTurn("Builtin evidence", { deliverable: "Synthetic result" });
      }
      return textTurn("完成");
    },
    config: {
      workerEnvIds: opts.workerEnvIds ?? ["computer-a"], maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 3,
      model: { defaultProvider: "openai", defaultModel: "assign-m", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1", apiKey: "" },
      roles: {
        coder: makeRolePreset({ id: "coder", label: "内置", readOnly: true, provider: "openai", modelId: "assign-m" }),
        ...(opts.roles ?? { codex: cx(), "claude-code": cc() }),
      },
    },
  });
  const devices = ["computer-a", "computer-b"].map((id) =>
    makeEnvDescriptor({ id, name: id, kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: path.join(base.dir, id) }),
  );
  const em = base.hub.envManager;
  vi.spyOn(em, "getEnvDescriptor").mockImplementation((id) => devices.find((d) => d.id === id));
  vi.spyOn(em, "listEnvs").mockImplementation(() => structuredClone(devices));
  vi.spyOn(em, "pickDefaultWorkerEnvId").mockReturnValue("computer-a");
  vi.spyOn(em, "pickDefaultEnvId").mockReturnValue("computer-a");
  vi.spyOn(em, "createExecutionEnv").mockImplementation((_i, cwd) => new NodeExecutionEnv({ cwd }));
  const execution = vi.spyOn(em, "createWorkerExecutionEnv").mockImplementation((_i, cwd) => new NodeExecutionEnv({ cwd }));
  vi.spyOn(em, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });
  vi.spyOn(em, "authorizeProjectDirectory").mockImplementation(async (_i, inp) => ({
    projectId: inp.projectId, workspaceDir: inp.path, directoryId: `dir:${inp.path}`,
    revision: inp.revision ?? 1, scratchRoot: path.join(base.dir, "scratch"), platform: "linux",
  }));
  const runs = new Map<string, ExternalAgentRun>();
  const native = vi.spyOn(em, "requestExternalAgent").mockImplementation(async (_i, req): Promise<ExternalAgentResponse> => {
    if (req.operation === "run") {
      const run: ExternalAgentRun = {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
        sessionId: req.sessionId ?? `session:${req.taskId}`, state: "running",
        text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
      };
      runs.set(run.id, run);
      return { type: "run", run };
    }
    if (req.operation === "probe" || req.operation === "detect") throw new Error("unexpected");
    const run = runs.get(req.runId)!;
    const held = req.operation === "inspect" && Boolean(opts.holdNative?.has(run.kind));
    const state = req.operation === "inspect" ? (held ? "running" : "completed") : "cancelled";
    return { type: "run", run: { ...run, state, text: "Native evidence", quiescent: !held } };
  });
  const tickets = async () => Object.values((await base.hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {})
    .sort((a, b) => a.id.localeCompare(b.id));
  const ready = (n: number) => waitFor(async () => {
    const all = await tickets();
    return all.length === n && all.every((t) => t.status === "ready" && !t.cleanupPending) ? all : false;
  }, 12_000);
  const idle = (topicId = "root") => waitFor(async () => !(await base.hub.getTopicView(topicId)).live.busy, 8_000);
  const runCalls = () => native.mock.calls.filter((c): c is [string, NativeRun] => c[1].operation === "run");
  const configureAgent = async (agentId: string, patch: { dispatchPolicy?: AgentDispatchPolicy; modelId?: string }) => {
    const role = base.hub.getSettingsView().blocks.roles.value[agentId]!;
    const ac = base.hub.agentConfiguration;
    const clientId = `p-${agentId}`;
    let d = await ac.prepare({ clientId, agentId, kind: role.external!.kind, envId: role.external!.envId });
    d = await ac.updateDraft({ clientId, expectedRevision: d.revision, patch });
    const prev = native.getMockImplementation()!;
    native.mockImplementation(async (e, r) => (r.operation === "probe"
      ? {
        type: "detection",
        detection: {
          kind: r.binding.kind, installed: true, authenticated: null,
          models: [{ id: role.modelId!, name: role.modelId! }], capabilities: CAPS,
        },
      }
      : prev(e, r)));
    try {
      d = await ac.probe(clientId, d.revision);
      return await ac.save({ clientId, expectedRevision: d.revision, commandId: `s-${agentId}-${Date.now()}` });
    } finally {
      native.mockImplementation(prev);
    }
  };
  const taskTool = (run: NativeRun, name: string, args: Record<string, unknown>) => taskHandler!({
    envId: run.binding.envId, runId: run.requestId, taskId: run.taskId,
    runEpoch: run.runEpoch, cwd: run.cwd, allowSubagents: run.allowSubagents, name, args,
  });
  const expectRejected = async (attempts: number, reason: RegExp) => {
    await waitFor(() => {
      const res = toolRes(routerContexts);
      return res.length === attempts && res.every((r) => "isError" in r && r.isError) ? res : false;
    });
    expect(JSON.stringify(toolRes(routerContexts))).toMatch(reason);
    expect([await tickets(), native.mock.calls.length, execution.mock.calls.length]).toEqual([[], 0, 0]);
  };
  const send = base.hub.sendUserMessage.bind(base.hub);
  return { ...base, devices, native, execution, routerContexts, tickets, ready, idle, runCalls, configureAgent, taskTool, expectRejected, send };
}

describe("external agent configuration & direct scan/connect HTTP", () => {
  it("manages drafts, native model/thinking defaults, metadata/policy rules & validation", async () => {
    const f = await cfgFixture();
    const { service: s, roles, upd, save, verify } = f;
    let d = await f.prepare();
    expect(d).toMatchObject({ label: "Codex", allowSubagents: false, binding: { kind: "codex", envId: "local" } });
    expect([d.modelId, d.thinkingLevel, d.dispatchPolicy, (await s.workspace("window-b")).draft]).toEqual([undefined, undefined, undefined, undefined]);
    expect(await new KuloAgentConfiguration(f.options).workspace("window-a")).toMatchObject({ draft: d, projects: f.projects });
    await rej(f.prepare("claude-code"), { code: "agent_draft_exists" });

    d = await s.probe(d.clientId, d.revision);
    expect(d.verification?.level).toBe("protocol");
    d = await upd(d, { modelId: '["deepseek","native"]', allowSubagents: true });
    expect([d.modelId, d.verification, d.detection]).toEqual(['["deepseek","native"]', undefined, undefined]);
    await rej(s.updateDraft({ clientId: d.clientId, expectedRevision: d.revision - 1, patch: { label: "s" } }), { code: "agent_configuration_conflict" });

    const badUpds: Array<[unknown, object]> = [
      ...[null, false, "high --unsafe", "../high", "high\nother", "a".repeat(65)]
        .map((thinkingLevel): [unknown, object] => [{ thinkingLevel }, { status: 400 }]),
      ...[null, [], { defaultFor: ["unsupported"] }, { defaultFor: ["coding"], hidden: "x" }]
        .map((dispatchPolicy): [unknown, object] => [{ dispatchPolicy }, { status: 400 }]),
      [{ apiKey: SECRET }, { code: "invalid_agent_configuration_field" }],
      [{ prompt: `cred ${SECRET}` }, { code: "agent_configuration_contains_secret" }],
      [{ executable: "codex --bad" }, { code: "invalid_agent_executable" }],
      [{ allowSubagents: "yes" }, { code: "invalid_agent_configuration" }],
      [pol(["coding"], ["missing"]), { code: "agent_default_project_not_found" }],
      [pol(["coding"], ["project-remote"]), { code: "agent_default_project_device_mismatch" }],
    ];
    for (const [patch, m] of badUpds) await rej(upd(d, patch), m);
    expect(JSON.stringify(await f.harness.snapshot(AgentConfigurationDoc, BG))).not.toContain(SECRET);

    d = await upd(d, { modelId: "", thinkingLevel: " auto " });
    d = await s.probe(d.clientId, d.revision);
    const sDef = await save(d, "def-save");
    const rDef = roles[sDef.agentId]!;
    expect([Object.hasOwn(rDef, "modelId"), Object.hasOwn(rDef, "thinkingLevel"), sDef.enabled]).toEqual([false, false, false]);

    let d2 = await f.prepare("codex", "win-think");
    d2 = await upd(d2, { thinkingLevel: "native.high:2" });
    d2 = await s.probe(d2.clientId, d2.revision);
    await rej(verify(d2, "no-c", false), { code: "agent_test_consent_required" });
    const vIn = { clientId: d2.clientId, expectedRevision: d2.revision, commandId: "t-once", runTest: true as const };
    d2 = await s.verify(vIn);
    expect(await s.verify(vIn)).toEqual(d2);
    expect(f.verifyRoundtrip.mock.calls[0]?.[0].thinkingLevel).toBe("native.high:2");
    expect(f.verifyRoundtrip.mock.calls[0]?.[1]).toMatch(/^KULO_AGENT_VERIFY_[a-f0-9]{24}$/);

    const verBefore = structuredClone(d2.verification);
    d2 = await upd(d2, {
      whenToUse: "Only project", prompt: "Inspect only.", readOnly: true, allowSubagents: true,
      ...pol(["coding", "review"], ["project-local"]),
    });
    expect(d2.verification).toEqual(verBefore);
    const sIn = { clientId: d2.clientId, expectedRevision: d2.revision, commandId: "save-once" };
    const saved = await s.save(sIn);
    expect(await s.save(sIn)).toEqual(saved);
    expect([saved.enabled, roles[saved.agentId]?.thinkingLevel]).toEqual([true, "native.high:2"]);

    let d3 = await f.prepare("codex", "win-think", saved.agentId);
    expect([d3.thinkingLevel, d3.dispatchPolicy?.projectIds]).toEqual(["native.high:2", ["project-local"]]);
    d3 = await s.detect(d3.clientId, d3.revision);
    d3 = await upd(d3, { label: "Reviewer", dispatchPolicy: { projectIds: [] } });
    expect(d3.dispatchPolicy).toEqual({ defaultFor: ["coding", "review"] });
    d3 = await upd(d3, { dispatchPolicy: { defaultFor: [] } });
    const edited = await save(d3, "clear-pol");
    expect([edited.enabled, roles[saved.agentId]?.dispatchPolicy, f.verifyRoundtrip.mock.calls.length]).toEqual([true, undefined, 1]);

    let d4 = await f.prepare("codex", "win-think", saved.agentId);
    d4 = await upd(d4, { thinkingLevel: "auto" });
    expect([d4.thinkingLevel, d4.verification]).toEqual([undefined, undefined]);
  });

  it("enforces conflicts, recovery, adapters, manuals, Grok opt-in, page authority & direct HTTP", async () => {
    const f = await cfgFixture();
    f.roles["ext-dis"] = extRole("ext-dis", "claude-code", {
      enabled: false, external: { kind: "claude-code", envId: "local" }, ...pol(["coding"]),
    });
    let d = await f.probed();
    await rej(f.upd(d, pol(["coding"])), { status: 409 });
    d = await f.upd(d, pol(["coding"], ["project-local"]));
    f.projects.splice(0, 1);
    await rej(f.save(d, "del-proj"), { code: "agent_default_project_not_found" });
    f.projects.push({ id: "project-local", name: "Local", envId: "local" });

    f.listProjects.mockClear();
    const waitP = Promise.withResolvers<typeof f.projects>();
    f.listProjects.mockImplementationOnce(() => waitP.promise);
    const pUpd = f.upd(d, pol(["research"], ["project-local"]));
    await waitFor(() => f.listProjects.mock.calls.length === 1);
    f.state.active = false;
    waitP.resolve(f.projects);
    await expect(pUpd).rejects.toThrow("inactive page");
    f.state.active = true;

    for (const kind of ["dots", "muse", "grok-bot"] as const) {
      const dr = await f.prepare(kind, `w-${kind}`);
      const code = kind === "grok-bot" ? "agent_experimental_opt_in" : "agent_adapter_reserved";
      await rej(f.service.probe(dr.clientId, dr.revision), { code });
    }
    let dg = await f.prepare("grok-bot", "w-grok");
    const badCdp = [
      "http://remote.example:9333", "http://127.0.0.1:9333?m=1", "http://localhost:9333",
      "ws://127.0.0.1:9333", "https://127.0.0.1:9333", "http://127.0.0.1:9333/p",
    ];
    for (const cdpUrl of badCdp) await rej(f.upd(dg, { cdpUrl }), { code: "invalid_agent_debug_endpoint" });
    dg = await f.upd(dg, { experimental: true, cdpUrl: "http://127.0.0.1:9333", agentRef: "kulo-bot" });
    dg = await f.service.probe(dg.clientId, dg.revision);
    await rej(f.verify(dg, "g-test"), { code: "agent_roundtrip_unsupported" });
    const sg = await f.save(dg, "g-save");
    expect([sg.enabled, f.roles[sg.agentId]?.external?.experimental]).toEqual([false, true]);
    f.roles[sg.agentId]!.external!.verifiedAt = 1;
    expect((await f.prepare("grok-bot", "w-grok", sg.agentId)).binding.verifiedAt).toBeUndefined();

    const f2 = await cfgFixture();
    const d0 = await f2.prepare();
    await rej(f2.save(d0, "unverified"), { code: "agent_connection_not_verified" });
    f2.request.mockImplementationOnce(async () => {
      f2.state.active = false;
      return { type: "detection", detection: f2.detection };
    });
    await expect(f2.service.probe(d0.clientId, d0.revision)).rejects.toThrow("inactive page");
    f2.state.active = true;

    const dp = await f2.service.probe(d0.clientId, d0.revision);
    f2.verifyRoundtrip.mockRejectedValueOnce(new Error("conn lost"));
    await expect(f2.verify(dp, "ambig")).rejects.toThrow("conn lost");
    const vDup = { clientId: dp.clientId, expectedRevision: dp.revision, commandId: "ambig", runTest: true as const };
    await rej(new KuloAgentConfiguration(f2.options).verify(vDup), { code: "agent_test_unconfirmed" });

    f2.state.failAfterCommit = true;
    await expect(f2.save(dp, "rec-save")).rejects.toThrow("apply failed");
    const resSave = await new KuloAgentConfiguration(f2.options).save({ clientId: dp.clientId, expectedRevision: dp.revision, commandId: "rec-save" });
    expect(f2.state.committed).toBe(1);

    f2.state.failAfterCommit = true;
    const rmIn = { clientId: dp.clientId, agentId: resSave.agentId, expectedRevision: f2.state.settings.blocks.roles.revision, commandId: "rm-1" };
    await expect(f2.service.remove(rmIn)).rejects.toThrow("remove apply failed");
    const resumed = new KuloAgentConfiguration(f2.options);
    expect([(await resumed.remove(rmIn)).removed, (await resumed.remove(rmIn)).removed]).toEqual([true, true]);

    const ds = await f2.probed("codex", "w-stale");
    f2.state.settings.blocks.roles.revision += 1;
    await rej(f2.save(ds, "stale-set"), { code: "agent_settings_changed" });
    f2.env.online = false;
    await rej(f2.service.detect(ds.clientId, ds.revision), { code: "agent_device_offline" });

    const guides: Array<[ExternalAgentKind | undefined, string]> = [
      [undefined, "Only for the active Settings -> Agents assistant"],
      ["dsh", "returning success does not prove"], ["grok-bot", "without sending"], ["muse", "distinct from Muse Code"],
    ];
    for (const [k, sub] of guides) expect(await f2.service.readGuide(k)).toContain(sub);
    await rej(f2.service.readGuide("../../secrets" as never), { code: "unknown_external_agent" });

    const ctx = { module: "workers" as const, active: true, pageGeneration: 1, clientId: "pc", appearance: "light" as const, hasUnsavedChanges: false };
    const asst = new SettingsAssistant({ harness: f2.harness } as ConstructorParameters<typeof SettingsAssistant>[0]);
    await f2.harness.commit(async (tx) => {
      const doc = await tx.doc(SettingsAssistantDoc);
      doc.conversationId = 7;
      doc.turnContext = ctx;
    }, BG);
    asst.updateContext(ctx);
    expect((await asst.configurationContext("workers", 7)).clientId).toBe("pc");
    for (const bad of [{ ...ctx, active: false }, { ...ctx, pageGeneration: 2 }, { ...ctx, target: { kind: "external-agent" as const, id: "x" } }]) {
      asst.updateContext(bad);
      await expect(asst.configurationContext("workers", 7)).rejects.toThrow("已切换");
    }
    asst.updateContext(ctx);
    await expect(asst.configurationContext("workers", 8)).rejects.toThrow("已切换");
    await asst.close();

    const hf = await createHubFixture({
      prefix: "kulo-dir-http-", http: true,
      config: { enableLocalEnv: false, model: { defaultProvider: "openai", defaultModel: "", apiKey: "" } },
    });
    const mac = makeEnvDescriptor({ id: "mac-local", name: "Mac", capabilities: ["external-agents", "flow-browser", "worker-isolation"] });
    vi.spyOn(hf.hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(mac)]);
    vi.spyOn(hf.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === mac.id ? structuredClone(mac) : undefined));
    expect((await hf.api!.post("/api/external-clients/scan", {}, { token: null })).status).toBe(401);
    expect((await hf.api!.post("/api/external-clients/scan", { bad: true })).status).toBe(400);
    const baseRun = { state: "completed" as const, quiescent: true, events: [], permissions: [], nextSequence: 1 };
    vi.spyOn(hf.hub.envManager, "requestExternalAgent").mockImplementation(async (_e, req): Promise<ExternalAgentResponse> => {
      if (req.operation === "detect") {
        const inst = req.kind === "codex" || req.kind === "antigravity";
        const extra = inst ? { executable: `/bin/${req.kind}`, version: `${req.kind}-2.0` } : { error: "missing" };
        return { type: "detection", detection: { kind: req.kind, installed: inst, authenticated: null, models: [], capabilities: CAPS, ...extra } };
      }
      if (req.operation === "probe") {
        return {
          type: "detection",
          detection: {
            kind: req.binding.kind, installed: true, executable: `/bin/${req.binding.kind}`, version: `${req.binding.kind}-2.0`,
            authenticated: true, models: [{ id: "n1", name: "N1", isDefault: true }], capabilities: CAPS,
          },
        };
      }
      if (req.operation === "run") {
        const text = req.prompt.match(/KULO_AGENT_VERIFY_[a-f0-9]+/)?.[0] ?? "";
        return {
          type: "run",
          run: { ...baseRun, id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind, sessionId: "v1", text },
        };
      }
      return { type: "run", run: { ...baseRun, id: req.runId, taskId: "v", runEpoch: 1, kind: "codex", text: "" } };
    });
    const scan = await hf.api!.post<ExternalAgentScanResult>("/api/external-clients/scan", {});
    expect(scan.data.candidates.filter((c) => c.installed).map((c) => c.kind)).toEqual(["codex", "antigravity"]);
    const conn = await hf.api!.post<ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
      clientId: "tab", kind: "codex", envId: "mac-local", commandId: "dc-1", runTest: true,
    });
    expect(conn.data).toMatchObject({ kind: "codex", envId: "mac-local", enabled: true, verificationLevel: "roundtrip", modelsCount: 1 });
    expect([conn.data.agentId, hf.hub.getSettingsView().blocks.roles.value.codex]).toEqual([undefined, undefined]);
    expect(hf.hub.getSettingsView().externalClients?.[conn.data.clientId]?.verifiedAt).toBeTypeOf("number");
    const after = await hf.api!.post<ExternalAgentScanResult>("/api/external-clients/scan", {});
    expect(after.data.candidates.find((c) => c.kind === "codex")).toMatchObject({ alreadyConnected: true, connectedVerified: true });
  });
});

describe("user-bound & policy-based Hub Agent assignment", () => {
  it("binds explicit Codex, routes global/project defaults & preserves builtin on ordinary prompts", async () => {
    const f = await hubFixture({
      roles: { codex: cx(), "claude-code": cc(pol(["coding"])) },
      plans: [{ needle: "named", steps: [act("named-codex", "coding", { goal: "Use builtin coder." })] }],
    });
    await f.send("[named] 让 Codex 修改这个模块。", { requestId: "named" });
    const [t] = await f.ready(1);
    expect(t).toMatchObject({
      role: "codex", agentAssignment: { agentId: "codex", source: "explicit", taskKind: "coding" },
      externalExecution: { binding: { kind: "codex" } },
    });
    const src = await f.hub.harness.commit((tx) => tx.entry(t!.agentAssignment!.sourceEntryId as never), BG);
    expect(JSON.stringify(src?.data.agentDispatchIntent)).toMatch(/codex/i);

    const legacy = act("pol-code");
    delete legacy.args.task_kind;
    const fd = await hubFixture({
      roles: { codex: cx(pol(["coding"])), "claude-code": cc(pol(["review"])) },
      plans: [{ needle: "def-c", steps: [legacy] }, { needle: "def-r", steps: [act("pol-rev", "review")] }],
    });
    await fd.send("[def-c] 帮我实现功能。", { requestId: "def-c" });
    await fd.ready(1);
    await fd.idle();
    await fd.send("[def-r] 帮我审查修改。", { requestId: "def-r" });
    await fd.ready(2);
    expect(fd.runCalls().map(([, r]) => r.binding.kind)).toEqual(["codex", "claude-code"]);

    const fp = await hubFixture({ plans: [{ needle: "sc1", steps: [act("p-scoped")] }, { needle: "sc2", steps: [act("p-global")] }] });
    const p1 = await fp.hub.projects.create({ commandId: "p1", name: "S", deviceId: "computer-a", workspaceDir: path.join(fp.dir, "p1") });
    const p2 = await fp.hub.projects.create({ commandId: "p2", name: "G", deviceId: "computer-a", workspaceDir: path.join(fp.dir, "p2") });
    await fp.configureAgent("codex", pol(["coding"]));
    await fp.configureAgent("claude-code", pol(["coding"], [p1.id]));
    fp.native.mockClear();
    const top1 = await fp.hub.createTopic("S", BG, p1.id);
    const top2 = await fp.hub.createTopic("G", BG, p2.id);
    await fp.send("[sc1] 完成当前项目修改。", { topicId: top1.id, requestId: "sc1" });
    await fp.ready(1);
    await fp.idle(top1.id);
    await fp.send("[sc2] 完成另一个项目修改。", { topicId: top2.id, requestId: "sc2" });
    const ts = await fp.ready(2);
    expect(ts).toEqual(expect.arrayContaining([
      expect.objectContaining({ commandId: "p-scoped", projectId: p1.id, role: "claude-code" }),
      expect.objectContaining({ commandId: "p-global", projectId: p2.id, role: "codex" }),
    ]));

    const ordPrompts = [
      "普通任务：整理说明。", "介绍：\n> 让 Codex 修复\n\n```text\n让 Codex 修改\n```", "请解释 `codex app-server` 命令。",
    ];
    const fo = await hubFixture({ plans: ordPrompts.map((_, i) => ({ needle: `ord${i}`, steps: [act(`ord-${i}`, "writing")] })) });
    for (const [i, content] of ordPrompts.entries()) {
      await fo.send(`[ord${i}] ${content}`, { requestId: `ord-${i}` });
      const list = await fo.ready(i + 1);
      await fo.idle();
      expect([list[i]?.role, list[i]?.externalExecution, fo.runCalls().length]).toEqual(["coder", undefined, 0]);
    }
    expect(fo.execution).toHaveBeenCalled();
  });

  it.each(["offline", "disabled", "unverified", "missing"] as const)(
    "refuses unavailable named Codex (%s) including retry",
    async (avail) => {
      const codex = cx(
        avail === "disabled" ? { enabled: false }
          : avail === "unverified" ? { external: { kind: "codex", envId: "computer-a" } } : {},
      );
      const f = await hubFixture({
        roles: { ...(avail === "missing" ? {} : { codex }), "claude-code": cc() },
        plans: [{ needle: "unav", steps: [act("u1"), act("u2", "coding", { goal: "use builtin coder" })] }],
      });
      if (avail === "offline") f.devices[0]!.online = false;
      await f.send("[unav] 让 Codex 完成修改。", { requestId: `u-${avail}` });
      await f.expectRejected(2, /codex/i);
      const re = {
        offline: /离线|offline/i, disabled: /停用|禁用|disabled/i, unverified: /验证|verif/i,
        missing: /未配置|不存在|找不到|尚未接入|not configured|not.*found/i,
      };
      expect(JSON.stringify(toolRes(f.routerContexts))).toMatch(re[avail]);
    },
  );

  it("refuses ambiguous candidates, resumes bound tickets, relays & blocks unverified queued tasks", async () => {
    for (const mode of ["explicit", "default"] as const) {
      const p = mode === "default" ? pol(["coding"]) : {};
      const fa = await hubFixture({
        roles: {
          c1: extRole("c1", "codex", p),
          c2: extRole("c2", "codex", { ...p, external: { kind: "codex", envId: "computer-b", verifiedAt: 1_700_000_000_000 } }),
        },
        plans: [{ needle: "amb", steps: [act("amb")] }],
      });
      await fa.send(mode === "explicit" ? "[amb] 让 Codex 修改。" : "[amb] 帮我修改。", { requestId: `a-${mode}` });
      await fa.expectRejected(1, /多个|不唯一|歧义|冲突|ambig|明确/i);
    }

    const fr = await hubFixture({ plans: [{ needle: "rel", steps: [act("r1")] }], relayAction: act("r2", "review", { role: "coder" }) });
    await fr.send("[rel] 让 Codex 完成修改并继续核实。", { requestId: "rel" });
    expect((await fr.ready(2)).every((t) => t.role === "codex")).toBe(true);

    let tid = "";
    const steer = (command_id: string, text: string): Action => ({ name: "kulo_steer", args: { command_id, ticket_id: tid, text } });
    const fb = await hubFixture({
      plans: [
        { needle: "b1", steps: [act("b1")] },
        { needle: "b2", steps: [() => steer("s1", "继续原任务")] },
        { needle: "b3", steps: [() => steer("s2", "继续")] },
      ],
    });
    await fb.send("[b1] 让 Codex 完成修改。", { requestId: "b1" });
    tid = (await fb.ready(1))[0]!.id;
    await fb.idle();
    await fb.send("[b2] 继续原来的任务。", { requestId: "b2" });
    await waitFor(() => fb.runCalls().length === 2, 10_000);
    await fb.ready(1);
    await fb.idle();
    expect(fb.runCalls()[1]?.[1].sessionId).toBe(fb.runCalls()[0]?.[1].sessionId ?? `session:${tid}`);
    await fb.send("[b3] 让 Claude Code 接着处理这个已有任务。", { requestId: "b3" });
    await waitFor(() => toolRes(fb.routerContexts, "kulo_steer").length === 2);
    expect(JSON.stringify(toolRes(fb.routerContexts, "kulo_steer")))
      .toMatch(/agent_binding_conflict|绑定|固定由|更换执行者|换.*智能体|another.*agent/i);

    const held = new Set<ExternalAgentKind>(["codex"]);
    const fq = await hubFixture({
      maxConcurrentWorkers: 1, holdNative: held,
      plans: [{ needle: "q1", steps: [act("slot-1")] }, { needle: "q2", steps: [act("slot-2")] }],
    });
    await fq.send("[q1] 让 Codex 完成第一个任务。", { requestId: "q1" });
    await waitFor(() => fq.runCalls().length === 1);
    await fq.idle();
    await fq.send("[q2] 让 Claude Code 完成第二个任务。", { requestId: "q2" });
    await waitFor(async () => (await fq.tickets()).find((t) => t.commandId === "slot-2")?.status === "queued");
    await fq.idle();
    expect((await fq.configureAgent("claude-code", { modelId: "new-unverified" })).enabled).toBe(false);
    held.clear();
    await waitFor(async () => {
      const ts = await fq.tickets();
      return ts.find((t) => t.commandId === "slot-1")?.status === "ready" && ts.find((t) => t.commandId === "slot-2")?.status === "waiting";
    }, 10_000);
    expect(JSON.stringify((await fq.tickets()).find((t) => t.commandId === "slot-2")!.latestReport)).toMatch(/停用|验证|配置.*改变/);
  });

  it("handles in-flight followUp binding, policy race, parent collaboration & device scope", async () => {
    const ent1 = gate();
    const rel1 = gate();
    const fi = await hubFixture({
      plans: [{ needle: "inf1", steps: [act("inf1")] }, { needle: "inf2", steps: [] }],
      beforeAction: async (a) => {
        if (a.args.command_id === "inf1") {
          ent1.release();
          await rel1.promise;
        }
      },
    });
    await fi.send("[inf1] 让 Codex 完成当前任务。", { requestId: "inf1" });
    await ent1.promise;
    await fi.send("[inf2] 让 Claude Code 处理另一个任务。", { requestId: "inf2", whenBusy: "followUp" });
    expect((await fi.hub.getTopicView("root")).messages.find((m) => m.requestId === "inf2")).toMatchObject({ delivery: "queued" });
    rel1.release();
    const [ft] = await fi.ready(1);
    const src = await fi.hub.harness.commit((tx) => tx.entry(ft!.agentAssignment!.sourceEntryId as never), BG);
    expect([ft?.role, src?.data.text.includes("inf1"), src?.data.text.includes("inf2")]).toEqual(["codex", true, false]);

    const ent2 = gate();
    const rel2 = gate();
    const fr = await hubFixture({ roles: { codex: cx(pol(["coding"])), "claude-code": cc() }, plans: [{ needle: "race", steps: [act("race")] }] });
    const proj = await fr.hub.projects.create({ commandId: "pr", name: "Race", deviceId: "computer-a", workspaceDir: path.join(fr.dir, "pr") });
    const top = await fr.hub.createTopic("Race", BG, proj.id);
    const authSpy = vi.mocked(fr.hub.envManager.authorizeProjectDirectory);
    const origAuth = authSpy.getMockImplementation()!;
    authSpy.mockImplementation(async (e, i) => {
      if (i.projectId === proj.id && i.operationId.startsWith("project:authorize:")) {
        ent2.release();
        await rel2.promise;
      }
      return origAuth(e, i);
    });
    await fr.send("[race] 完成当前项目的实现任务。", { topicId: top.id, requestId: "race" });
    await ent2.promise;
    await fr.configureAgent("codex", pol(["review"]));
    rel2.release();
    await waitFor(() => toolRes(fr.routerContexts).length === 1);
    expect(JSON.stringify(toolRes(fr.routerContexts))).toMatch(/派单期间|承接范围.*改变|配置.*改变|重新指派/);
    expect(await fr.tickets()).toEqual([]);

    const held = new Set<ExternalAgentKind>(["codex"]);
    const fc = await hubFixture({
      holdNative: held, roles: { codex: cx({ allowSubagents: true }), "claude-code": cc() },
      plans: [{ needle: "collab", steps: [act("cp")] }],
    });
    await fc.send("[collab] 让 Codex 完成修改，需要协作时可请求其他智能体。", { requestId: "collab" });
    await waitFor(() => fc.runCalls().length === 1);
    const pRun = fc.runCalls()[0]![1];
    expect(await fc.taskTool(pRun, "kulo_request_collaboration", { request_id: "ch1", agent_id: "claude-code", goal: "Review" }))
      .toMatchObject({ requiresParentYield: true });
    held.clear();
    const ct = await fc.ready(2);
    expect(ct.find((t) => t.parentTicketId === pRun.taskId)).toMatchObject({
      role: "claude-code", readOnly: false, agentAssignment: { agentId: "claude-code", source: "manual" },
    });
    expect(fc.runCalls().map(([, r]) => r.binding.kind)).toEqual(["codex", "claude-code"]);

    const fdev = await hubFixture({
      workerEnvIds: ["computer-a", "computer-b"], roles: { codex: cx(pol(["coding"])) },
      plans: [
        { needle: "mdev", steps: [act("d-bad", "coding", { env_id: "computer-b" })] },
        { needle: "udev", steps: [act("d-ok", "coding", { env_id: "computer-b" })] },
      ],
    });
    await fdev.send("[mdev] 帮我实现这项代码修改。", { requestId: "mdev" });
    await fdev.expectRejected(1, /codex|computer-a|绑定.*设备|agent.*device/i);
    await fdev.idle();
    await fdev.send("[udev] 在当前选择的设备上完成代码修改。", { requestId: "udev", targetDeviceId: "computer-b" });
    const [dt] = await fdev.ready(1);
    expect([dt?.role, dt?.envId, fdev.runCalls().length]).toEqual(["coder", "computer-b", 0]);
    expect(fdev.execution.mock.calls.every(([e]) => e === "computer-b")).toBe(true);
  });
});
