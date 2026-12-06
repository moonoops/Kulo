import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager } from "@kulo/env";
import type { ExternalAgentToolHandler } from "../packages/env/src/external-agents.js";
import type {
  AgentDispatchPolicy, AgentTaskKind, ExternalAgentDetection, ExternalAgentKind,
  ExternalAgentQuickConnectResult, ExternalAgentRequest, ExternalAgentResponse,
  ExternalAgentRun, ExternalAgentScanResult, KuloSettingsView, RolePreset,
} from "@kulo/protocol";
import { AgentConfigurationDoc, KuloAgentConfiguration, type AgentConfigurationOptions } from "../packages/hub/src/agent-configuration.js";
import { SettingsAssistant, SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { allToolResults, allUserText, createHubFixture, createScriptedModels, reportTurn, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { createGate, registerCleanup, stubEnv, waitFor } from "./helpers/temp-env.js";

const SECRET = "test-only-native-secret-42";
const [CX, CC, CA, CB, PL] = ["codex", "claude-code", "computer-a", "computer-b", "project-local"] as const;
const CAPS = { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" as const };
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const ok = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(true);
};
const no = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(false);
};
const rej = (p: Promise<unknown>, m: object | RegExp | string) =>
  (typeof m === "string" || m instanceof RegExp ? expect(p).rejects.toThrow(m) : expect(p).rejects.toMatchObject(m));

type NativeRun = Extract<ExternalAgentRequest, { operation: "run" }>;
interface Action { name: "kulo_dispatch" | "kulo_steer"; args: Record<string, unknown> }
interface Plan { needle: string; steps: Array<Action | (() => Action)>; used?: number }
const { models } = createScriptedModels({ provider: "setup", modelId: "chat" });

const detRes = (kind: ExternalAgentKind, x: Partial<ExternalAgentDetection> = {}): ExternalAgentResponse => ({
  type: "detection",
  detection: { kind, installed: true, authenticated: null, models: [], capabilities: CAPS, ...x },
});
const runRes = (
  id: string, taskId: string, runEpoch: number, kind: ExternalAgentKind, x: Partial<ExternalAgentRun> = {},
): ExternalAgentResponse => ({
  type: "run",
  run: { id, taskId, runEpoch, kind, state: "completed", text: "", events: [], permissions: [], nextSequence: 1, quiescent: true, ...x },
});
const extRole = (id: string, kind: ExternalAgentKind, x: Partial<RolePreset> = {}): RolePreset => makeRolePreset({
  id, label: kind === CX ? "Codex" : kind === CC ? "Claude Code" : kind,
  whenToUse: "ext", prompt: "p", readOnly: true, provider: "native-only", modelId: `${kind}-m`,
  external: { kind, envId: CA, verifiedAt: 1_700_000_000_000 }, ...x,
});
const cx = (x?: Partial<RolePreset>) => extRole(CX, CX, x);
const cc = (x?: Partial<RolePreset>) => extRole(CC, CC, x);
const pol = (defaultFor: AgentTaskKind[], projectIds?: string[]) =>
  ({ dispatchPolicy: { defaultFor, ...(projectIds ? { projectIds } : {}) } });
const act = (commandId: string, taskKind: AgentTaskKind = "coding", x: Record<string, unknown> = {}): Action => ({
  name: "kulo_dispatch",
  args: { command_id: commandId, title: "t", goal: "g", scope: "w", role: "coder", task_kind: taskKind, ...x },
});
const toolRes = (ctxs: TranscriptContext[], name = "kulo_dispatch") => (ctxs.at(-1) ? allToolResults(ctxs.at(-1)!, name) : []);
const gates = () => [createGate(), createGate()] as const;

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
  const st = { active: true, committed: 0, failAfter: false, settings: { blocks: { roles: { revision: 1, value: {} } } } as KuloSettingsView };
  const env = makeEnvDescriptor({ id: "local", name: "Work Mac", rootDir: "/tmp/work", capabilities: ["fs", "bash"] });
  const projects = [{ id: PL, name: "Local", envId: "local" }, { id: "project-remote", name: "Remote", envId: "other" }];
  const listProjects = vi.fn<NonNullable<AgentConfigurationOptions["projects"]>>(async () => structuredClone(projects));
  const request = vi.fn<AgentConfigurationOptions["request"]>(async (_e, i) =>
    detRes(i.operation === "detect" ? i.kind : i.operation === "probe" ? i.binding.kind : CX, { executable: "/usr/local/bin/codex", version: "1.0.0" }),
  );
  const verifyRoundtrip = vi.fn<NonNullable<AgentConfigurationOptions["verifyRoundtrip"]>>(async () => ({ sessionId: "s1", version: "1.0.0" }));
  const mut = async (key: string, rev: number, field: "commits" | "removals", rec: unknown, fn: () => void, err: string) => {
    await harness.commit(async (tx) => {
      const map = ((await tx.doc(AgentConfigurationDoc))[field] ??= {});
      if (map[key]) return;
      if (st.settings.blocks.roles.revision !== rev) throw new Error("stale roles");
      fn();
      st.settings.blocks.roles.revision += 1;
      map[key] = rec as never;
    }, BG);
    if (st.failAfter) {
      st.failAfter = false;
      throw new Error(err);
    }
    return structuredClone(st.settings);
  };
  const options: AgentConfigurationOptions = {
    harness, settings: () => st.settings, envs: () => [env], projects: listProjects, request, verifyRoundtrip,
    saveRole: vi.fn((i) => mut(i.operationKey, i.expectedRevision, "commits", i.commit, () => {
      st.settings.blocks.roles.value[i.role.id] = structuredClone(i.role);
      st.committed += 1;
    }, "apply failed")),
    removeRole: vi.fn((i) => mut(i.operationKey, i.expectedRevision, "removals", i.commit, () => {
      delete st.settings.blocks.roles.value[i.agentId];
    }, "remove apply failed")),
    assertContext: async () => { if (!st.active) throw new Error("inactive page"); },
    redact: (v) => v.split(SECRET).join("[hidden]"),
  };
  const service = new KuloAgentConfiguration(options);
  type DraftRef = { clientId: string; revision: number };
  const prepare = (kind: ExternalAgentKind = CX, clientId = "win-a", agentId?: string) => service.prepare({ clientId, agentId, kind, envId: "local" });
  const probe = (d: DraftRef) => service.probe(d.clientId, d.revision);
  const detect = (d: DraftRef) => service.detect(d.clientId, d.revision);
  const probed = async (kind: ExternalAgentKind = CX, clientId = "win-a") => probe(await prepare(kind, clientId));
  const upd = (d: DraftRef, patch: unknown) => service.updateDraft({ clientId: d.clientId, expectedRevision: d.revision, patch: patch as never });
  const save = (d: DraftRef, commandId: string) => service.save({ clientId: d.clientId, expectedRevision: d.revision, commandId });
  const verify = (d: DraftRef, commandId: string, runTest = true) =>
    service.verify({ clientId: d.clientId, expectedRevision: d.revision, commandId, runTest: runTest as true });
  return {
    harness, st, roles: st.settings.blocks.roles.value, options, service, env, projects, listProjects, request,
    verifyRoundtrip, prepare, probe, detect, probed, upd, save, verify, fresh: () => new KuloAgentConfiguration(options),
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
    orchestrator: async (c) => {
      routerContexts.push({ ...c, messages: [...c.messages] });
      const last = JSON.stringify(c.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
      let a: Action | undefined;
      if (last.includes("[KULO_WORKER_RELAY]") || last.includes("[KULO_WORKER_RECOVERY]")) {
        if (!relayUsed && opts.relayAction) {
          relayUsed = true;
          a = opts.relayAction;
        }
      } else {
        const text = allUserText(c);
        const plan = [...opts.plans].reverse().find((p) => text.includes(p.needle));
        const step = plan?.steps[plan.used ?? 0];
        if (plan && step) {
          plan.used = (plan.used ?? 0) + 1;
          a = typeof step === "function" ? step() : step;
        }
      }
      if (a) await opts.beforeAction?.(a);
      return a ? toolTurn(a.name, a.args) : "ok";
    },
    worker: (c) => (allToolResults(c, "kulo_report").length ? "done" : reportTurn("Builtin", { deliverable: "ok" })),
    config: {
      workerEnvIds: opts.workerEnvIds ?? [CA], maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 3,
      roles: {
        coder: makeRolePreset({ id: "coder", label: "内置", readOnly: true, provider: "openai", modelId: "assign-m" }),
        ...(opts.roles ?? { [CX]: cx(), [CC]: cc() }),
      },
    },
  });
  const devices = [CA, CB].map((id) =>
    makeEnvDescriptor({ id, name: id, kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: path.join(base.dir, id) }),
  );
  const em = base.hub.envManager;
  const execution = vi.spyOn(em, "createWorkerExecutionEnv").mockImplementation((_i, cwd) => new NodeExecutionEnv({ cwd }));
  const stubs: Record<string, (...a: any[]) => any> = {
    getEnvDescriptor: (id: string) => devices.find((d) => d.id === id),
    listEnvs: () => structuredClone(devices),
    pickDefaultWorkerEnvId: () => CA,
    pickDefaultEnvId: () => CA,
    createExecutionEnv: (_i: string, cwd: string) => new NodeExecutionEnv({ cwd }),
    releaseWorkerExecutionEnv: async () => ({ cleanupPending: false }),
    authorizeProjectDirectory: async (_i: string, inp: any) => ({
      projectId: inp.projectId, workspaceDir: inp.path, directoryId: `dir:${inp.path}`,
      revision: inp.revision ?? 1, scratchRoot: path.join(base.dir, "scratch"), platform: "linux",
    }),
  };
  for (const [m, fn] of Object.entries(stubs)) vi.spyOn(em, m as any).mockImplementation(fn);
  const runs = new Map<string, ExternalAgentRun>();
  const native = vi.spyOn(em, "requestExternalAgent").mockImplementation(async (_i, req): Promise<ExternalAgentResponse> => {
    if (req.operation === "probe") {
      const mId = `${req.binding.kind}-m`;
      return detRes(req.binding.kind, { models: [{ id: mId, name: mId }] });
    }
    if (req.operation === "detect") throw new Error("unexpected");
    if (req.operation === "run") {
      const r = runRes(req.requestId, req.taskId, req.runEpoch, req.binding.kind, {
        sessionId: req.sessionId ?? `session:${req.taskId}`, state: "running", quiescent: false,
      });
      runs.set(req.requestId, (r as Extract<ExternalAgentResponse, { type: "run" }>).run);
      return r;
    }
    const run = runs.get(req.runId)!;
    const held = req.operation === "inspect" && Boolean(opts.holdNative?.has(run.kind));
    const state = req.operation === "inspect" ? (held ? "running" : "completed") : "cancelled";
    return { type: "run", run: { ...run, state, text: "Native", quiescent: !held } };
  });
  const tickets = async () => Object.values((await base.hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {})
    .sort((a, b) => a.id.localeCompare(b.id));
  const ready = (n: number) => waitFor(async () => {
    const all = await tickets();
    return all.length === n && all.every((t) => t.status === "ready" && !t.cleanupPending) ? all : false;
  }, 12_000);
  const idle = (topicId = "root") => waitForTopicSettled(base.hub, topicId, () => true, 8_000);
  const runCalls = () => native.mock.calls.filter((c): c is [string, NativeRun] => c[1].operation === "run");
  const configureAgent = async (agentId: string, patch: { dispatchPolicy?: AgentDispatchPolicy; modelId?: string }) => {
    const role = base.hub.getSettingsView().blocks.roles.value[agentId]!;
    const ac = base.hub.agentConfiguration;
    const clientId = `p-${agentId}`;
    let d = await ac.prepare({ clientId, agentId, kind: role.external!.kind, envId: role.external!.envId });
    d = await ac.probe(clientId, (await ac.updateDraft({ clientId, expectedRevision: d.revision, patch })).revision);
    return ac.save({ clientId, expectedRevision: d.revision, commandId: `s-${agentId}-${Date.now()}` });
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
    eq([await tickets(), native.mock.calls.length, execution.mock.calls.length], [[], 0, 0]);
  };
  const send = base.hub.sendUserMessage.bind(base.hub);
  const sendReady = async (text: string, reqId: string, n: number, topicId?: string) => {
    await send(text, { requestId: reqId, ...(topicId ? { topicId } : {}) });
    const list = await ready(n);
    await idle(topicId);
    return list;
  };
  return { ...base, devices, native, execution, routerContexts, tickets, ready, idle, runCalls, configureAgent, taskTool, expectRejected, send, sendReady };
}

describe("agent configuration & direct HTTP", () => {
  it("manages drafts, defaults, metadata/policy & validation", async () => {
    const f = await cfgFixture();
    const { service: s, roles, upd, save, verify } = f;
    let d = await f.prepare();
    mo(d, { label: "Codex", allowSubagents: false, binding: { kind: CX, envId: "local" } });
    eq([d.modelId, d.thinkingLevel, d.dispatchPolicy, (await s.workspace("win-b")).draft], [undefined, undefined, undefined, undefined]);
    mo(await f.fresh().workspace("win-a"), { draft: d, projects: f.projects });
    await rej(f.prepare(CC), { code: "agent_draft_exists" });

    d = await f.probe(d);
    eq(d.verification?.level, "protocol");
    d = await upd(d, { modelId: '["deepseek","native"]', allowSubagents: true });
    eq([d.modelId, d.verification, d.detection], ['["deepseek","native"]', undefined, undefined]);
    await rej(s.updateDraft({ clientId: d.clientId, expectedRevision: d.revision - 1, patch: { label: "s" } }), { code: "agent_configuration_conflict" });

    const badUpds: Array<[unknown, object]> = [
      ...[null, false, "high --unsafe", "../high", "high\nother", "a".repeat(65)].map((thinkingLevel): [unknown, object] => [{ thinkingLevel }, { status: 400 }]),
      ...[null, [], { defaultFor: ["unsupported"] }, { defaultFor: ["coding"], hidden: "x" }].map((dispatchPolicy): [unknown, object] => [{ dispatchPolicy }, { status: 400 }]),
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
    const sDef = await save(await f.probe(d), "def-save");
    const rDef = roles[sDef.agentId]!;
    no(Object.hasOwn(rDef, "modelId"), Object.hasOwn(rDef, "thinkingLevel"), sDef.enabled);

    let d2 = await f.probe(await upd(await f.prepare(CX, "wt"), { thinkingLevel: "native.high:2" }));
    await rej(verify(d2, "no-c", false), { code: "agent_test_consent_required" });
    const vIn = { clientId: d2.clientId, expectedRevision: d2.revision, commandId: "t-once", runTest: true as const };
    d2 = await s.verify(vIn);
    eq([await s.verify(vIn), f.verifyRoundtrip.mock.calls[0]?.[0].thinkingLevel], [d2, "native.high:2"]);
    expect(f.verifyRoundtrip.mock.calls[0]?.[1]).toMatch(/^KULO_AGENT_VERIFY_[a-f0-9]{24}$/);

    const verBefore = structuredClone(d2.verification);
    d2 = await upd(d2, { whenToUse: "proj", prompt: "inspect", readOnly: true, allowSubagents: true, ...pol(["coding", "review"], [PL]) });
    eq(d2.verification, verBefore);
    const sIn = { clientId: d2.clientId, expectedRevision: d2.revision, commandId: "save-once" };
    const saved = await s.save(sIn);
    eq([await s.save(sIn), roles[saved.agentId]?.thinkingLevel], [saved, "native.high:2"]);
    ok(saved.enabled);

    let d3 = await f.prepare(CX, "wt", saved.agentId);
    eq([d3.thinkingLevel, d3.dispatchPolicy?.projectIds], ["native.high:2", [PL]]);
    d3 = await upd(await f.detect(d3), { label: "Reviewer", dispatchPolicy: { projectIds: [] } });
    eq(d3.dispatchPolicy, { defaultFor: ["coding", "review"] });
    const edited = await save(await upd(d3, { dispatchPolicy: { defaultFor: [] } }), "clear-pol");
    ok(edited.enabled);
    eq([roles[saved.agentId]?.dispatchPolicy, f.verifyRoundtrip.mock.calls.length], [undefined, 1]);

    const d4 = await upd(await f.prepare(CX, "wt", saved.agentId), { thinkingLevel: "auto" });
    eq([d4.thinkingLevel, d4.verification], [undefined, undefined]);
  });

  it("enforces conflicts, recovery, adapters, manuals, page authority & HTTP", async () => {
    const f = await cfgFixture();
    f.roles["ext-dis"] = extRole("ext-dis", CC, { enabled: false, external: { kind: CC, envId: "local" }, ...pol(["coding"]) });
    let d = await f.probed();
    await rej(f.upd(d, pol(["coding"])), { status: 409 });
    d = await f.upd(d, pol(["coding"], [PL]));
    f.projects.splice(0, 1);
    await rej(f.save(d, "del-proj"), { code: "agent_default_project_not_found" });
    f.projects.push({ id: PL, name: "Local", envId: "local" });

    f.listProjects.mockClear();
    const waitP = Promise.withResolvers<typeof f.projects>();
    f.listProjects.mockImplementationOnce(() => waitP.promise);
    const pUpd = f.upd(d, pol(["research"], [PL]));
    await waitFor(() => f.listProjects.mock.calls.length === 1);
    f.st.active = false;
    waitP.resolve(f.projects);
    await rej(pUpd, "inactive page");
    f.st.active = true;

    for (const kind of ["dots", "muse", "grok-bot"] as const) {
      await rej(f.probe(await f.prepare(kind, `w-${kind}`)), { code: kind === "grok-bot" ? "agent_experimental_opt_in" : "agent_adapter_reserved" });
    }
    let dg = await f.prepare("grok-bot", "w-grok");
    for (const cdpUrl of [
      "http://remote.example:9333", "http://127.0.0.1:9333?m=1", "http://localhost:9333",
      "ws://127.0.0.1:9333", "https://127.0.0.1:9333", "http://127.0.0.1:9333/p",
    ]) await rej(f.upd(dg, { cdpUrl }), { code: "invalid_agent_debug_endpoint" });
    dg = await f.probe(await f.upd(dg, { experimental: true, cdpUrl: "http://127.0.0.1:9333", agentRef: "kulo-bot" }));
    await rej(f.verify(dg, "g-test"), { code: "agent_roundtrip_unsupported" });
    const sg = await f.save(dg, "g-save");
    no(sg.enabled);
    ok(f.roles[sg.agentId]?.external?.experimental);
    f.roles[sg.agentId]!.external!.verifiedAt = 1;
    eq((await f.prepare("grok-bot", "w-grok", sg.agentId)).binding.verifiedAt, undefined);

    const d0 = await f.prepare(CX, "w-rec");
    await rej(f.save(d0, "unverified"), { code: "agent_connection_not_verified" });
    f.request.mockImplementationOnce(async () => {
      f.st.active = false;
      return detRes(CX, { executable: "/usr/local/bin/codex", version: "1.0.0" });
    });
    await rej(f.probe(d0), "inactive page");
    f.st.active = true;

    const dp = await f.probe(d0);
    f.verifyRoundtrip.mockRejectedValueOnce(new Error("conn lost"));
    await rej(f.verify(dp, "ambig"), "conn lost");
    await rej(f.fresh().verify({ clientId: dp.clientId, expectedRevision: dp.revision, commandId: "ambig", runTest: true }), { code: "agent_test_unconfirmed" });

    const prevCommitted = f.st.committed;
    f.st.failAfter = true;
    await rej(f.save(dp, "rec-save"), "apply failed");
    const resSave = await f.fresh().save({ clientId: dp.clientId, expectedRevision: dp.revision, commandId: "rec-save" });
    eq(f.st.committed, prevCommitted + 1);

    f.st.failAfter = true;
    const rmIn = { clientId: dp.clientId, agentId: resSave.agentId, expectedRevision: f.st.settings.blocks.roles.revision, commandId: "rm-1" };
    await rej(f.service.remove(rmIn), "remove apply failed");
    const resumed = f.fresh();
    ok((await resumed.remove(rmIn)).removed, (await resumed.remove(rmIn)).removed);

    const ds = await f.probed(CX, "w-stale");
    f.st.settings.blocks.roles.revision += 1;
    await rej(f.save(ds, "stale-set"), { code: "agent_settings_changed" });
    f.env.online = false;
    await rej(f.detect(ds), { code: "agent_device_offline" });

    for (const [k, sub] of [
      [undefined, "Only for the active Settings -> Agents assistant"],
      ["dsh", "returning success does not prove"], ["grok-bot", "without sending"], ["muse", "distinct from Muse Code"],
    ] as Array<[ExternalAgentKind | undefined, string]>) expect(await f.service.readGuide(k)).toContain(sub);
    await rej(f.service.readGuide("../../secrets" as never), { code: "unknown_external_agent" });

    const sCtx = { module: "workers" as const, active: true, pageGeneration: 1, clientId: "pc", appearance: "light" as const, hasUnsavedChanges: false };
    const asst = new SettingsAssistant({ harness: f.harness } as ConstructorParameters<typeof SettingsAssistant>[0]);
    await f.harness.commit(async (tx) => {
      const doc = await tx.doc(SettingsAssistantDoc);
      doc.conversationId = 7;
      doc.turnContext = sCtx;
    }, BG);
    asst.updateContext(sCtx);
    eq((await asst.configurationContext("workers", 7)).clientId, "pc");
    for (const bad of [{ ...sCtx, active: false }, { ...sCtx, pageGeneration: 2 }, { ...sCtx, target: { kind: "external-agent" as const, id: "x" } }]) {
      asst.updateContext(bad);
      await rej(asst.configurationContext("workers", 7), "已切换");
    }
    asst.updateContext(sCtx);
    await rej(asst.configurationContext("workers", 8), "已切换");
    await asst.close();

    const hf = await createHubFixture({ prefix: "kulo-dir-http-", http: true, enableLocalEnv: false, config: { model: { defaultModel: "", apiKey: "" } } });
    const mac = makeEnvDescriptor({ id: "mac-local", name: "Mac", capabilities: ["external-agents", "flow-browser", "worker-isolation"] });
    vi.spyOn(hf.hub.envManager, "listEnvs").mockImplementation(() => [structuredClone(mac)]);
    vi.spyOn(hf.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === mac.id ? structuredClone(mac) : undefined));
    eq((await hf.api!.post("/api/external-clients/scan", {}, { token: null })).status, 401);
    eq((await hf.api!.post("/api/external-clients/scan", { bad: true })).status, 400);
    vi.spyOn(hf.hub.envManager, "requestExternalAgent").mockImplementation(async (_e, req): Promise<ExternalAgentResponse> => {
      if (req.operation === "detect") {
        const inst = req.kind === CX || req.kind === "antigravity";
        return detRes(req.kind, inst ? { executable: `/bin/${req.kind}`, version: `${req.kind}-2.0` } : { installed: false, error: "missing" });
      }
      if (req.operation === "probe") {
        return detRes(req.binding.kind, {
          executable: `/bin/${req.binding.kind}`, version: `${req.binding.kind}-2.0`,
          authenticated: true, models: [{ id: "n1", name: "N1", isDefault: true }],
        });
      }
      if (req.operation === "run") {
        const text = req.prompt.match(/KULO_AGENT_VERIFY_[a-f0-9]+/)?.[0] ?? "";
        return runRes(req.requestId, req.taskId, req.runEpoch, req.binding.kind, { sessionId: "v1", text });
      }
      return runRes(req.runId, "v", 1, CX);
    });
    const scan = await hf.api!.post<ExternalAgentScanResult>("/api/external-clients/scan", {});
    eq(scan.data.candidates.filter((c) => c.installed).map((c) => c.kind), [CX, "antigravity"]);
    const conn = await hf.api!.post<ExternalAgentQuickConnectResult>("/api/external-clients/connect", {
      clientId: "tab", kind: CX, envId: "mac-local", commandId: "dc-1", runTest: true,
    });
    mo(conn.data, { kind: CX, envId: "mac-local", enabled: true, verificationLevel: "roundtrip", modelsCount: 1 });
    eq([conn.data.agentId, hf.hub.getSettingsView().blocks.roles.value.codex], [undefined, undefined]);
    expect(hf.hub.getSettingsView().externalClients?.[conn.data.clientId]?.verifiedAt).toBeTypeOf("number");
    const after = await hf.api!.post<ExternalAgentScanResult>("/api/external-clients/scan", {});
    mo(after.data.candidates.find((c) => c.kind === CX), { alreadyConnected: true, connectedVerified: true });
  });
});

describe("Hub Agent assignment", () => {
  it("binds explicit Codex, routes defaults & preserves builtin", async () => {
    const f = await hubFixture({
      roles: { [CX]: cx(), [CC]: cc(pol(["coding"])) },
      plans: [{ needle: "named", steps: [act("named-codex", "coding", { goal: "Use builtin coder." })] }],
    });
    const [t] = await f.sendReady("[named] 让 Codex 改。", "named", 1);
    mo(t, { role: CX, agentAssignment: { agentId: CX, source: "explicit", taskKind: "coding" }, externalExecution: { binding: { kind: CX } } });
    const src = await f.hub.harness.commit((tx) => tx.entry(t!.agentAssignment!.sourceEntryId as never), BG);
    expect(JSON.stringify(src?.data.agentDispatchIntent)).toMatch(/codex/i);

    const legacy = act("pol-code");
    delete legacy.args.task_kind;
    const fd = await hubFixture({
      roles: { [CX]: cx(pol(["coding"])), [CC]: cc(pol(["review"])) },
      plans: [{ needle: "def-c", steps: [legacy] }, { needle: "def-r", steps: [act("pol-rev", "review")] }],
    });
    await fd.sendReady("[def-c] 实现功能。", "def-c", 1);
    await fd.sendReady("[def-r] 审查修改。", "def-r", 2);
    eq(fd.runCalls().map(([, r]) => r.binding.kind), [CX, CC]);

    const fp = await hubFixture({ plans: [{ needle: "sc1", steps: [act("p-scoped")] }, { needle: "sc2", steps: [act("p-global")] }] });
    const mkProj = (id: string, name: string) => fp.hub.projects.create({ commandId: id, name, deviceId: CA, workspaceDir: path.join(fp.dir, id) });
    const [p1, p2] = [await mkProj("p1", "S"), await mkProj("p2", "G")];
    await fp.configureAgent(CX, pol(["coding"]));
    await fp.configureAgent(CC, pol(["coding"], [p1.id]));
    fp.native.mockClear();
    const [top1, top2] = [await fp.hub.createTopic("S", BG, p1.id), await fp.hub.createTopic("G", BG, p2.id)];
    await fp.sendReady("[sc1] 改项目。", "sc1", 1, top1.id);
    const ts = await fp.sendReady("[sc2] 改另一项目。", "sc2", 2, top2.id);
    eq(ts, expect.arrayContaining([
      expect.objectContaining({ commandId: "p-scoped", projectId: p1.id, role: CC }),
      expect.objectContaining({ commandId: "p-global", projectId: p2.id, role: CX }),
    ]));

    const ordPrompts = ["普通任务：整理说明。", "介绍：\n> 让 Codex 修复\n\n```text\n让 Codex 修改\n```", "请解释 `codex app-server` 命令。"];
    const fo = await hubFixture({ plans: ordPrompts.map((_, i) => ({ needle: `ord${i}`, steps: [act(`ord-${i}`, "writing")] })) });
    for (const [i, content] of ordPrompts.entries()) {
      const list = await fo.sendReady(`[ord${i}] ${content}`, `ord-${i}`, i + 1);
      eq([list[i]?.role, list[i]?.externalExecution, fo.runCalls().length], ["coder", undefined, 0]);
    }
    expect(fo.execution).toHaveBeenCalled();
  });

  it.each([
    ["offline", /离线|offline/i], ["disabled", /停用|禁用|disabled/i],
    ["unverified", /验证|verif/i], ["missing", /未配置|不存在|找不到|尚未接入|not configured|not.*found/i],
  ] as const)("refuses unavailable Codex (%s)", async (avail, reasonRx) => {
    const codex = cx(avail === "disabled" ? { enabled: false } : avail === "unverified" ? { external: { kind: CX, envId: CA } } : {});
    const f = await hubFixture({
      roles: { ...(avail === "missing" ? {} : { [CX]: codex }), [CC]: cc() },
      plans: [{ needle: "unav", steps: [act("u1"), act("u2", "coding", { goal: "use builtin coder" })] }],
    });
    if (avail === "offline") f.devices[0]!.online = false;
    await f.send("[unav] 让 Codex 改。", { requestId: `u-${avail}` });
    await f.expectRejected(2, /codex/i);
    expect(JSON.stringify(toolRes(f.routerContexts))).toMatch(reasonRx);
  });

  it("refuses ambiguous candidates, resumes bound, relays & blocks queued", async () => {
    for (const mode of ["explicit", "default"] as const) {
      const p = mode === "default" ? pol(["coding"]) : {};
      const fa = await hubFixture({
        roles: { c1: extRole("c1", CX, p), c2: extRole("c2", CX, { ...p, external: { kind: CX, envId: CB, verifiedAt: 1_700_000_000_000 } }) },
        plans: [{ needle: "amb", steps: [act("amb")] }],
      });
      await fa.send(mode === "explicit" ? "[amb] 让 Codex 改。" : "[amb] 帮我改。", { requestId: `a-${mode}` });
      await fa.expectRejected(1, /多个|不唯一|歧义|冲突|ambig|明确/i);
    }

    const fr = await hubFixture({ plans: [{ needle: "rel", steps: [act("r1")] }], relayAction: act("r2", "review", { role: "coder" }) });
    await fr.send("[rel] 让 Codex 改并核实。", { requestId: "rel" });
    ok((await fr.ready(2)).every((t) => t.role === CX));

    let tid = "";
    const steer = (command_id: string): Action => ({ name: "kulo_steer", args: { command_id, ticket_id: tid, text: "继续" } });
    const fb = await hubFixture({
      plans: [{ needle: "b1", steps: [act("b1")] }, { needle: "b2", steps: [() => steer("s1")] }, { needle: "b3", steps: [() => steer("s2")] }],
    });
    tid = (await fb.sendReady("[b1] 让 Codex 改。", "b1", 1))[0]!.id;
    await fb.send("[b2] 继续原任务。", { requestId: "b2" });
    await waitFor(() => fb.runCalls().length === 2, 10_000);
    await fb.ready(1);
    await fb.idle();
    eq(fb.runCalls()[1]?.[1].sessionId, fb.runCalls()[0]?.[1].sessionId ?? `session:${tid}`);
    await fb.send("[b3] 让 Claude Code 接着处理。", { requestId: "b3" });
    await waitFor(() => toolRes(fb.routerContexts, "kulo_steer").length === 2);
    expect(JSON.stringify(toolRes(fb.routerContexts, "kulo_steer"))).toMatch(/agent_binding_conflict|绑定|固定由|更换执行者|换.*智能体|another.*agent/i);

    const held = new Set<ExternalAgentKind>([CX]);
    const fq = await hubFixture({
      maxConcurrentWorkers: 1, holdNative: held,
      plans: [{ needle: "q1", steps: [act("slot-1")] }, { needle: "q2", steps: [act("slot-2")] }],
    });
    await fq.send("[q1] 让 Codex 改。", { requestId: "q1" });
    await waitFor(() => fq.runCalls().length === 1);
    await fq.idle();
    await fq.send("[q2] 让 Claude Code 改。", { requestId: "q2" });
    await waitFor(async () => (await fq.tickets()).find((t) => t.commandId === "slot-2")?.status === "queued");
    await fq.idle();
    no((await fq.configureAgent(CC, { modelId: "new-unverified" })).enabled);
    held.clear();
    await waitFor(async () => {
      const ts = await fq.tickets();
      return ts.find((t) => t.commandId === "slot-1")?.status === "ready" && ts.find((t) => t.commandId === "slot-2")?.status === "waiting";
    }, 10_000);
    expect(JSON.stringify((await fq.tickets()).find((t) => t.commandId === "slot-2")!.latestReport)).toMatch(/停用|验证|配置.*改变/);
  });

  it("handles followUp binding, policy race, collab & device scope", async () => {
    const [ent1, rel1] = gates();
    const fi = await hubFixture({
      plans: [{ needle: "inf1", steps: [act("inf1")] }, { needle: "inf2", steps: [] }],
      beforeAction: async (a) => {
        if (a.args.command_id !== "inf1") return;
        ent1.resolve();
        await rel1.promise;
      },
    });
    await fi.send("[inf1] 让 Codex 改。", { requestId: "inf1" });
    await ent1.promise;
    await fi.send("[inf2] 让 Claude Code 改。", { requestId: "inf2", whenBusy: "followUp" });
    mo((await fi.hub.getTopicView("root")).messages.find((m) => m.requestId === "inf2"), { delivery: "queued" });
    rel1.resolve();
    const [ft] = await fi.ready(1);
    const src = await fi.hub.harness.commit((tx) => tx.entry(ft!.agentAssignment!.sourceEntryId as never), BG);
    eq(ft?.role, CX);
    ok(src?.data.text.includes("inf1"));
    no(src?.data.text.includes("inf2"));

    const [ent2, rel2] = gates();
    const fr = await hubFixture({ roles: { [CX]: cx(pol(["coding"])), [CC]: cc() }, plans: [{ needle: "race", steps: [act("race")] }] });
    const proj = await fr.hub.projects.create({ commandId: "pr", name: "Race", deviceId: CA, workspaceDir: path.join(fr.dir, "pr") });
    const top = await fr.hub.createTopic("Race", BG, proj.id);
    const authSpy = vi.mocked(fr.hub.envManager.authorizeProjectDirectory);
    const origAuth = authSpy.getMockImplementation()!;
    authSpy.mockImplementation(async (e, i) => {
      if (i.projectId === proj.id && i.operationId.startsWith("project:authorize:")) {
        ent2.resolve();
        await rel2.promise;
      }
      return origAuth(e, i);
    });
    await fr.send("[race] 实现项目。", { topicId: top.id, requestId: "race" });
    await ent2.promise;
    await fr.configureAgent(CX, pol(["review"]));
    rel2.resolve();
    await waitFor(() => toolRes(fr.routerContexts).length === 1);
    expect(JSON.stringify(toolRes(fr.routerContexts))).toMatch(/派单期间|承接范围.*改变|配置.*改变|重新指派/);
    eq(await fr.tickets(), []);

    const held = new Set<ExternalAgentKind>([CX]);
    const fc = await hubFixture({
      holdNative: held, roles: { [CX]: cx({ allowSubagents: true }), [CC]: cc() },
      plans: [{ needle: "collab", steps: [act("cp")] }],
    });
    await fc.send("[collab] 让 Codex 改。", { requestId: "collab" });
    await waitFor(() => fc.runCalls().length === 1);
    const pRun = fc.runCalls()[0]![1];
    mo(await fc.taskTool(pRun, "kulo_request_collaboration", { request_id: "ch1", agent_id: CC, goal: "Review" }), { requiresParentYield: true });
    held.clear();
    const ct = await fc.ready(2);
    mo(ct.find((t) => t.parentTicketId === pRun.taskId), { role: CC, readOnly: false, agentAssignment: { agentId: CC, source: "manual" } });
    eq(fc.runCalls().map(([, r]) => r.binding.kind), [CX, CC]);

    const fdev = await hubFixture({
      workerEnvIds: [CA, CB], roles: { [CX]: cx(pol(["coding"])) },
      plans: [{ needle: "mdev", steps: [act("d-bad", "coding", { env_id: CB })] }, { needle: "udev", steps: [act("d-ok", "coding", { env_id: CB })] }],
    });
    await fdev.send("[mdev] 改代码。", { requestId: "mdev" });
    await fdev.expectRejected(1, /codex|computer-a|绑定.*设备|agent.*device/i);
    await fdev.idle();
    await fdev.send("[udev] 在选定设备改代码。", { requestId: "udev", targetDeviceId: CB });
    const [dt] = await fdev.ready(1);
    eq([dt?.role, dt?.envId, fdev.runCalls().length], ["coder", CB, 0]);
    ok(fdev.execution.mock.calls.every(([e]) => e === CB));
  });
});
