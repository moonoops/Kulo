import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager } from "@kulo/env";
import { ExternalAgentService, type ExternalAgentToolHandler } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import type { KuloHub } from "@kulo/hub";
import {
  defaultRolePresets, isSupportedExternalAgentKind,
  type EnvNodeDescriptor, type ExternalAgentBinding, type ExternalAgentKind,
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalAgentRun,
  type KuloSettingsView, type RolePreset, type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { KuloAgentConfiguration } from "../packages/hub/src/agent-configuration.js";
import {
  extractAgentDispatchIntent, resolveAgentDispatch,
} from "../packages/hub/src/agent-routing.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { resolveComputerEnvBinding } from "../packages/hub/src/env-routing-policy.js";
import {
  externalAgentCollaborationFingerprint as collabFp,
} from "../packages/hub/src/external-agent-tools.js";
import {
  KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID,
  syncOpenAICompatibleModels,
} from "../packages/hub/src/models.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import {
  KuloSettingsDoc, SettingsUpdateError as SUE, applySettingsBlockUpdate,
  rollbackSettingsToSnapshot, syncExternalClientsInSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, createHubFixture, createScriptedModels,
  textTurn, toolResultText, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import {
  createDeferred, registerCleanup,
  stubEnv, useTempDir,
  waitFor,
} from "./helpers/temp-env.js";

const j = path.join;
const clone = structuredClone;
const [CC, AGY, CA, CB] = ["claude-code", "antigravity", "computer-a", "computer-b"] as const;
const nativeKinds = ["codex", CC, AGY, "dsh"] as const;
const [EXT, CFG_P, COL, TS] = ["external-local-codex", "kulo_agent_configuration_", "kulo_request_collaboration", 1_700_000_000_000] as const;
const setupCtx: SettingsAssistantContext = {
  module: "workers", active: true, pageGeneration: 1, appearance: "light",
  hasUnsavedChanges: false, clientId: "ext-settings-win",
};
const STD_CAPS = {
  resume: true, cancel: true, models: true, permissions: true,
  collaboration: true, terminalEvidence: "native" as const,
};
type NativeRunReq = Extract<ExternalAgentRequest, { operation: "run" }>;

const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const thr = (fn: () => unknown, e: any) => expect(fn).toThrow(e);
const rej = (p: Promise<unknown>, e: string | RegExp | Record<string, unknown>) =>
  typeof e === "string" || e instanceof RegExp ? expect(p).rejects.toThrow(e) : expect(p).rejects.toMatchObject(e);
const tkt = async (hub: KuloHub, id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];

beforeEach(() => {
  const orig = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : orig(p)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "",
  });
});
afterEach(() => vi.restoreAllMocks());

const extRole = (b: Partial<ExternalAgentBinding> = {}): RolePreset => makeRolePreset({
  id: EXT, label: "Local Codex", thinkingLevel: "auto",
  external: { kind: "codex", envId: "local", verifiedAt: 1, ...b },
});
const makeDoc = (external?: RolePreset) => {
  const doc = KuloSettingsDoc.definition.initial();
  doc.roles = { coder: makeRolePreset({ thinkingLevel: "auto" }), ...(external ? { [EXT]: external } : {}) };
  return doc;
};
const updRoles = (d: ReturnType<typeof makeDoc>, roles: Record<string, RolePreset>, opts?: any, rev = d.revisions.roles) =>
  applySettingsBlockUpdate(d, "roles", rev, roles, opts);
const saveRoles = (d: ReturnType<typeof makeDoc>, p: Record<string, RolePreset>, opts?: any) =>
  updRoles(d, { ...d.roles, ...p }, opts);
const saveScoped = (d: ReturnType<typeof makeDoc>, p: Record<string, RolePreset>) =>
  saveRoles(d, p, { externalAgents: true });
const tryExt = (b: Partial<ExternalAgentBinding> = {}, ex: Partial<RolePreset> = {}, scoped = true) => {
  const d = makeDoc();
  (scoped ? saveScoped : saveRoles)(d, { [EXT]: { ...extRole(b), ...ex } });
  return d.roles[EXT]!;
};

const sampleModelCfg = (): KuloModelConfig => ({
  baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", apiKey: "",
  defaultProvider: KULO_GATEWAY_PROVIDER_ID, defaultModel: "pi-main-control",
  thinkingLevel: "off", contextWindow: 32_000,
  compaction: { enabled: false, reserveTokens: 4_000, keepRecentTokens: 8_000, backgroundTokens: 12_000 },
  customProviders: [],
});
const makeNativeRole = (kind: ExternalAgentKind, ex: Partial<RolePreset> = {}): RolePreset => ({
  id: kind, label: kind, whenToUse: kind, prompt: kind, enabled: true, readOnly: true, allowSubagents: false,
  provider: "native-only", modelId: `${kind}-native-model-not-in-pi`,
  external: { kind, envId: CA, verifiedAt: TS }, ...ex,
});
const mkRun = (r: NativeRunReq, ex: Partial<ExternalAgentRun> = {}): ExternalAgentRun => ({
  id: r.requestId, taskId: r.taskId, runEpoch: r.runEpoch, kind: r.binding.kind,
  sessionId: r.sessionId ?? `nat-s:${r.requestId}`, state: "running",
  text: "", events: [], permissions: [], nextSequence: 1, quiescent: false, ...ex,
});
const doneRun = (run: ExternalAgentRun): ExternalAgentRun => ({
  ...run, state: "completed", text: `Verified ${run.kind} native result`,
  nextSequence: 2, quiescent: true, events: [{ sequence: 1, at: Date.now(), type: "state", text: "completed" }],
});

function mockHubEnvs(hub: KuloHub, dir: string, devices: EnvNodeDescriptor[], defaultId?: string) {
  const em = hub.envManager;
  const listSpy = vi.spyOn(em, "listEnvs").mockImplementation(() => clone(devices));
  vi.spyOn(em, "getEnvDescriptor").mockImplementation((id) => devices.find((d) => d.id === id));
  if (defaultId) {
    vi.spyOn(em, "pickDefaultWorkerEnvId").mockReturnValue(defaultId);
    vi.spyOn(em, "pickDefaultEnvId").mockReturnValue(defaultId);
  }
  vi.spyOn(em, "createExecutionEnv").mockImplementation((_id, cwd) => new NodeExecutionEnv({ cwd }));
  vi.spyOn(em, "authorizeProjectDirectory").mockImplementation(async (_id, i) => ({
    projectId: i.projectId, workspaceDir: i.path, directoryId: `dir:${i.path}`,
    revision: i.revision ?? 1, scratchRoot: j(dir, "scratch"), platform: "linux",
  }));
  return listSpy;
}

async function hubDispatchFx(opts: {
  roles?: Record<string, RolePreset>;
  maxConcurrentWorkers?: number;
  loseRunAck?: boolean;
  ack?: (run: ExternalAgentRun) => ExternalAgentRun;
  inspect?: (run: ExternalAgentRun) => ExternalAgentRun;
} = {}) {
  let installed: ExternalAgentToolHandler | undefined;
  const origSet = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) installed = h;
    origSet.call(this, h);
  });
  const mTools: string[][] = [];
  const f = await createHubFixture({
    modelId: "hub-model",
    respond: (t) => (mTools.push([...collectContextTools(t)]), "已收到结果。"),
    config: {
      maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 2,
      roles: opts.roles ?? Object.fromEntries(nativeKinds.map((k) => [k, makeNativeRole(k)])),
    },
  });
  const devices = [
    ...[CA, CB].map((id) => makeEnvDescriptor({ id, name: id, kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: j(f.dir, id) })),
    makeEnvDescriptor({
      id: "phone", name: "phone", kind: "reverse-ws", executionKind: "native-device",
      platform: "android", arch: "arm64", rootDir: "", capabilities: ["android-device", "android-native-v1"],
    }),
  ];
  mockHubEnvs(f.hub, f.dir, devices, CB);
  const noPi = vi.fn(async () => {
    throw new Error("No Pi worker");
  });
  const wEnv = new NodeExecutionEnv({ cwd: j(f.dir, "mw") });
  vi.spyOn(wEnv, "createDir").mockImplementation(noPi);
  const execution = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv").mockReturnValue(wEnv);
  const cleanup = vi.spyOn(f.hub.envManager, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });

  const runs = new Map<string, ExternalAgentRun>();
  const admitted: TicketRecord[] = [];
  const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req) => {
    if (req.operation === "run") {
      const t = await tkt(f.hub, req.taskId);
      if (!t) throw new Error("Sent native task before persisting ticket");
      admitted.push(clone(t));
      const run = mkRun(req);
      runs.set(run.id, run);
      if (opts.loseRunAck) throw new Error("Ack lost");
      return { type: "run", run: opts.ack?.(clone(run)) ?? clone(run) };
    }
    if (req.operation === "detect" || req.operation === "probe") throw new Error("Unexpected rediscovery");
    const run = runs.get(req.runId);
    if (!run) throw new Error("Unknown native run");
    if (req.operation === "inspect") return { type: "run", run: opts.inspect?.(clone(run)) ?? doneRun(run) };
    const stop = req.operation === "cancel" || req.operation === "close";
    return { type: "run", run: { ...run, state: stop ? "cancelled" : run.state, quiescent: stop } };
  });

  const settled = (id: string, st: TicketRecord["status"] = "ready") =>
    waitForTicketStatus(f.hub, id, st, { timeoutMs: 12_000, requireClean: true });
  const dispatch = (cmd: string, ex: Partial<Parameters<KuloHub["dispatchTicket"]>[0]> = {}) =>
    f.hub.dispatchTicket({ commandId: cmd, title: cmd, goal: "g", scope: "ws", role: "codex", ...ex });
  const runCalls = () => native.mock.calls.filter((c): c is [string, NativeRunReq] => c[1].operation === "run");
  const taskTool = (
    run: NativeRunReq, name: string, args: Record<string, unknown> = {},
    scope: Partial<Parameters<ExternalAgentToolHandler>[0]> = {},
  ) => installed!({
    envId: run.binding.envId, taskId: run.taskId, runId: run.requestId, runEpoch: run.runEpoch,
    cwd: run.cwd, allowSubagents: run.allowSubagents, ...scope, name, args,
  });
  return { ...f, native, mTools, noPi, execution, cleanup, runs, admitted, settled, dispatch, runCalls, taskTool };
}

describe("External agent settings, routing & model isolation", () => {
  it("enforces scoped write boundaries, verification, capabilities, CAS & multi-persona", () => {
    const doc0 = makeDoc();
    const snap0 = clone(doc0);
    thr(() => saveRoles(doc0, { [EXT]: extRole() }), "请通过右侧对话连接外部智能体");
    eq(doc0, snap0);

    for (const op of ["edit", "remove", "convert", "enable"] as const) {
      const d = makeDoc({ ...extRole({ verifiedAt: undefined }), enabled: false });
      const before = clone(d);
      const next = clone(d.roles);
      if (op === "remove") delete next[EXT];
      else if (op === "convert") delete next[EXT]!.external;
      else if (op === "enable") next[EXT]!.enabled = true;
      else next[EXT]!.label = "Changed";
      thr(() => updRoles(d, next), "外部智能体请通过智能体页面右侧对话修改");
      eq(d, before);
    }

    const dNat = makeDoc(extRole());
    saveRoles(dNat, { coder: { ...dNat.roles.coder!, label: "Builder" } });
    eq(dNat.roles.coder?.label, "Builder");

    for (const kind of nativeKinds) {
      const r = tryExt({ kind }, { provider: "unconfigured", modelId: '["native","m"]' });
      mo(r, { enabled: true, external: { kind, envId: "local", verifiedAt: 1 }, modelId: '["native","m"]' });
      eq([r.provider, r.allowSubagents], [undefined, false]);
    }
    for (const badAt of [undefined, null, "now", Number.NaN, Number.POSITIVE_INFINITY]) {
      thr(() => tryExt({ verifiedAt: badAt as number }), SUE);
    }
    const rProto = tryExt({ verifiedAt: undefined }, { enabled: false });
    eq([rProto.enabled, rProto.external?.verifiedAt], [false, undefined]);
    for (const kind of ["grok-bot", "dots", "muse"] as const) {
      thr(() => tryExt({ kind, experimental: true }), "不能启用自动派发");
    }

    const dCas = makeDoc(extRole());
    thr(() => updRoles(dCas, dCas.roles, { externalAgents: true }, dCas.revisions.roles - 1), "已被其他操作更新");
    thr(() => updRoles(dCas, { [EXT]: { ...extRole(), enabled: false } }, { externalAgents: true }), "至少需要保留一个启用状态的 Worker");
    updRoles(dCas, { coder: dCas.roles.coder! }, { externalAgents: true });
    eq(dCas.roles[EXT], undefined);

    const caps = { ...STD_CAPS, models: false, collaboration: false, terminalEvidence: "observed" as const };
    for (const executable of ["/usr/local/bin/codex", "C:\\Apps\\Codex\\codex.exe"]) {
      mo(tryExt({ capabilities: caps, executable }).external, { capabilities: caps, executable });
    }

    const dMulti = makeDoc(extRole({ executable: "/usr/local/bin/codex", verifiedAt: 42 }));
    syncExternalClientsInSettings(dMulti, {
      "codex:local": [
        { id: "astra", name: "Astra", efforts: ["low", "high", "xhigh"], serviceTiers: [{ id: "fast", name: "Fast" }], isDefault: true },
        { id: "sol", name: "Sol", efforts: ["low", "medium"] },
      ],
    });
    saveRoles(dMulti, {
      "codex-arch": makeRolePreset({ id: "codex-arch", label: "架构师", modelId: "astra", thinkingLevel: "xhigh", serviceTier: "fast", externalClientId: "codex:local" }),
      "codex-test": makeRolePreset({ id: "codex-test", label: "测试员", modelId: "sol", thinkingLevel: "medium", externalClientId: "codex:local" }),
    });
    mo(dMulti.roles["codex-arch"], { serviceTier: "fast", external: { kind: "codex", verifiedAt: 42 } });
    thr(() => saveRoles(dMulti, { "codex-arch": { ...dMulti.roles["codex-arch"]!, serviceTier: "fast\nbad" } }), "服务档位无效");
    updRoles(dMulti, { coder: dMulti.roles.coder! });
    eq(dMulti.externalClients?.["codex:local"]?.verifiedAt, 42);
    const revBefore = dMulti.globalRevision;
    updRoles(dMulti, { coder: { ...dMulti.roles.coder!, thinkingLevel: "" } }, { externalAgents: true, removeClientIds: ["codex:local"] });
    eq([dMulti.externalClients, dMulti.roles.coder?.thinkingLevel], [undefined, "auto"]);
    rollbackSettingsToSnapshot(dMulti, revBefore, dMulti.globalRevision);
    eq(dMulti.externalClients?.["codex:local"]?.verifiedAt, 42);

    const dCl = makeDoc();
    const bundled = "/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude";
    saveScoped(dCl, {
      [CC]: makeRolePreset({
        id: CC, thinkingLevel: "adaptive", externalClientId: `${CC}:local`,
        external: { kind: CC, envId: "local", executable: bundled, verifiedAt: 1000 },
      }),
    });
    eq([dCl.roles[CC]?.thinkingLevel, dCl.roles[CC]?.external?.executable], ["adaptive", undefined]);
    saveScoped(dCl, { [CC]: { ...dCl.roles[CC]!, thinkingLevel: "disabled" } });
    eq(dCl.roles[CC]?.thinkingLevel, "disabled");
    thr(() => saveScoped(dCl, { [CC]: { ...dCl.roles[CC]!, thinkingLevel: "bad level" } }), /思考深度/);
    dCl.externalClients![`${CC}:local`]!.executable = bundled;
    syncExternalClientsInSettings(dCl);
    eq(dCl.externalClients![`${CC}:local`]!.executable, undefined);
  });

  it.each([
    { kind: "cloud-agent" }, { envId: "" }, { envId: "x".repeat(201) }, { apiKey: "no" },
    { command: "codex --x" }, { executable: "codex --x" }, { executable: "/bin/c\n--x" },
    { agentRef: "bot\ncmd" }, { version: "1\nx" }, { verifiedAt: 0 }, { capabilities: {} },
    { capabilities: { ...STD_CAPS, terminalEvidence: "complete" } },
  ])("rejects malformed external binding field %j", (b) => thr(() => tryExt(b as Partial<ExternalAgentBinding>), SUE));

  it("validates CDP loopback origins, dispatchPolicy rules, model isolation & routing", async () => {
    for (const cdpUrl of [
      "http://remote.example:9333/", "http://127.0.0.1:9333/private", "http://user:pw@127.0.0.1:9333/",
      "http://127.0.0.1:9333/?t=1", "https://127.0.0.1:9333/", "ws://127.0.0.1:9333/", "http://localhost:9333/",
    ]) thr(() => tryExt({ kind: "grok-bot", experimental: true, cdpUrl }, { enabled: false }), SUE);
    thr(() => tryExt({ cdpUrl: "http://127.0.0.1:9333/" }), SUE);
    for (const cdpUrl of ["http://127.0.0.1:9333/", "http://[::1]:9333/"]) {
      eq(tryExt({ kind: "grok-bot", verifiedAt: undefined, experimental: true, cdpUrl, agentRef: "bot" }, { enabled: false }).external?.cdpUrl, cdpUrl);
    }

    const dPol = makeDoc();
    saveScoped(dPol, { [EXT]: { ...extRole(), dispatchPolicy: { defaultFor: ["coding", "review", "coding"], projectIds: ["p-b", "p-a", "p-b"] } } });
    eq(dPol.roles[EXT]?.dispatchPolicy, { defaultFor: ["coding", "review"], projectIds: ["p-a", "p-b"] });
    thr(() => saveRoles(dPol, { [EXT]: { ...dPol.roles[EXT]!, dispatchPolicy: { defaultFor: ["review"] } } }), "外部智能体请通过智能体页面右侧对话修改");
    thr(() => saveScoped(dPol, { coder: { ...dPol.roles.coder!, dispatchPolicy: { defaultFor: ["coding"] } } }), "仅适用于外部智能体");
    for (const badPol of [null, [], {}, { defaultFor: ["unknown"] }, { defaultFor: ["coding"], projectIds: ["../bad"] }]) {
      thr(() => tryExt({}, { dispatchPolicy: badPol as never }), SUE);
    }
    const dDup = makeDoc({ ...extRole({ verifiedAt: undefined }), enabled: false, dispatchPolicy: { defaultFor: ["coding"] } });
    thr(() => saveScoped(dDup, { "ext-2": { ...extRole({ kind: CC }), dispatchPolicy: { defaultFor: ["coding"] } } }), SUE);
    saveScoped(dDup, {
      "ext-proj": { ...extRole(), dispatchPolicy: { defaultFor: ["coding"], projectIds: ["p-a"] } },
      "ext-other": { ...extRole({ envId: "other" }), dispatchPolicy: { defaultFor: ["coding"] } },
    });
    eq(dDup.roles["ext-proj"]?.dispatchPolicy?.projectIds, ["p-a"]);

    const mgr = new KuloProviderManager({ stateDir: useTempDir() });
    const natM = '["dsh-provider","native-only"]';
    const rolesMap = { coder: { ...makeRolePreset(), modelId: "pi-worker-control" }, [EXT]: { ...extRole({ kind: "dsh" }), modelId: natM } };
    mgr.syncProviders(sampleModelCfg(), rolesMap);
    expect(mgr.models.getModels(KULO_GATEWAY_PROVIDER_ID).map((m) => m.id)).not.toContain(natM);
    const anthId = mgr.models.getModels("anthropic")[0]!.id;
    mgr.syncProviders(sampleModelCfg(), { [EXT]: { ...extRole(), provider: "anthropic", modelId: anthId } });
    eq((await mgr.getProviderCatalogItem("anthropic")).configuredModels, []);
    const legM = createModels();
    syncOpenAICompatibleModels(legM, sampleModelCfg, () => rolesMap);
    expect(legM.getModels(KULO_PROVIDER_ID).map((m) => m.id)).not.toContain(natM);

    const presets = defaultRolePresets();
    for (const [p, kind] of [
      ["用 Grok 写个单元测试", "grok"], ["用 Grok Bot 查日程", "grok-bot"],
      ["让 Cursor Agent 重构", "cursor"], ["用 OpenCode 检查", "opencode"], ["让 Kiro CLI 跑一遍", "kiro"],
    ] as const) mo(extractAgentDispatchIntent(p, presets)?.targets[0], { kind });
    for (const ph of ["Use cursor pagination", "用 cursor 遍历结果集", "把按钮改成 cursor pointer 样式"]) {
      eq(extractAgentDispatchIntent(ph, presets), undefined);
    }
    const intI = extractAgentDispatchIntent("请用内置 Worker 帮我写技术文档", presets);
    mo(resolveAgentDispatch({ roles: presets, intent: intI, requestedRole: "writer", taskKind: "writing" }), { role: "writer", source: "explicit" });
    const wCodex = { ...presets, codex: makeRolePreset({ id: "codex", external: { kind: "codex", envId: "mac", verifiedAt: 1 } }) };
    const inh = { agentId: "codex", source: "explicit" as const, requestedName: "Codex", taskKind: "coding" as const };
    mo(resolveAgentDispatch({ roles: wCodex, inheritedAssignment: inh, relaySettledReady: true, requestedRole: "checker", taskKind: "review" }), { role: "checker", readOnly: true });
    mo(resolveAgentDispatch({ roles: wCodex, inheritedAssignment: inh, relaySettledReady: true, requestedRole: "coder", taskKind: "review" }), { role: "codex", source: "explicit" });
    const bind = (userMessage: string, goal: string, scope: string) => resolveComputerEnvBinding({
      externalBindingDeviceId: "macmini", sourceEnvId: "macbook", userMessage, goal, scope, pickFallbackEnvId: () => "local",
    });
    mo(bind("整理 ~/Desktop/notes.md", "整理桌面", "~/Desktop"), { envId: "macbook", envBinding: "sender_local", conflictWithSource: true });
    mo(bind("写个 JSON 解析脚本", "写脚本", "独立目录"), { envId: "macmini", envBinding: "agent_bound" });
  });
});

describe("Hub external agent dispatch, recovery, permissions & collaboration", () => {
  it.each(nativeKinds)("dispatches %s on its fixed Env outside Pi validation", async (kind) => {
    const f = await hubDispatchFx();
    const card = await f.dispatch(`native-${kind}`, { role: kind });
    const ticket = await f.settled(card.id);
    mo(card, { envId: CA, executionDomain: "computer" });
    const [envId, req] = f.runCalls()[0]!;
    eq(envId, CA);
    mo(req, { binding: { kind, envId: CA }, modelId: `${kind}-native-model-not-in-pi`, readOnly: true, allowSubagents: false });
    eq(f.admitted[0]?.externalExecution?.runId, req.requestId);
    mo(ticket.latestReport, { state: "ready", deliverable: `Verified ${kind} native result` });
    eq([f.noPi.mock.calls.length, f.mTools.some((t) => t.includes("kulo_report")), f.cleanup.mock.calls.length], [0, false, 0]);
    eq((await f.hub.getBoardSnapshot()).slots.used, 0);
  });

  it("handles default model/thinking, device/project/unverified guards & restart durability", async () => {
    const noModel = makeNativeRole("codex", { thinkingLevel: "auto" });
    delete noModel.modelId;
    const f = await hubDispatchFx({
      roles: {
        codex: noModel,
        "codex-hi": makeNativeRole("codex", { id: "codex-hi", thinkingLevel: "high" }),
        "grok-bot": makeNativeRole("grok-bot"),
        unverified: makeNativeRole("codex", { id: "unverified", external: { kind: "codex", envId: CA } }),
        reader: { id: "reader", label: "R", whenToUse: "R", prompt: "R", enabled: true, provider: "openai", modelId: "hub-model", readOnly: true },
      },
    });
    const otherProj = await f.hub.projects.create({ commandId: "p-o", name: "O", deviceId: CB, workspaceDir: j(f.dir, "other") });
    for (const [cmd, ex, code] of [
      ["bad-env", { envId: CB }, "agent_device_conflict"],
      ["bad-dom", { executionDomain: "android" as const }, "agent_project_conflict"],
      ["bad-ph", { androidDeviceIds: ["phone"] }, "agent_project_conflict"],
      ["bad-res", { role: "grok-bot" }, "external_agent_unverified"],
      ["bad-unv", { role: "unverified" }, "external_agent_unverified"],
      ["bad-proj", { projectId: otherProj.id }, "agent_project_conflict"],
    ] as const) await rej(f.dispatch(cmd, ex), { code });

    const fImg = await hubDispatchFx();
    const rView = fImg.hub.getSettingsView().blocks.roles;
    await rej(fImg.hub.updateSettingsBlock("roles", rView.revision, {
      ...rView.value, img: { id: "img", label: "img", whenToUse: "w", prompt: "p", provider: "openai", modelId: "gpt-image-1" },
    }), /图像/);

    const boundProj = await f.hub.projects.create({ commandId: "p-b", name: "B", deviceId: CA, workspaceDir: j(f.dir, "bound") });
    const c1 = await f.dispatch("def-model", { projectId: boundProj.id });
    eq((await f.settled(c1.id)).projectId, boundProj.id);
    const r0 = f.runCalls()[0]![1];
    eq([Object.hasOwn(r0, "modelId"), Object.hasOwn(r0, "thinkingLevel")], [false, false]);

    const c2 = await f.dispatch("hi-think", { role: "codex-hi" });
    await f.settled(c2.id);
    eq(f.runCalls()[1]![1].thinkingLevel, "high");

    const cRo = await f.dispatch("int-ro", { role: "reader" });
    eq((await tkt(f.hub, cRo.id))!.readOnly, true);
    eq(f.execution.mock.calls.some(([, , o]) => o?.readOnly === true), true);

    await f.hub.close();
    const rest = await createHubFixture({
      models: f.models, modelId: "hub-model",
      config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot },
    });
    const spy = vi.spyOn(rest.hub.envManager, "requestExternalAgent").mockRejectedValue(new Error("Must not rerun"));
    eq((await rest.hub.dispatchTicket({ commandId: "def-model", title: "s", goal: "s", scope: "s", role: "codex" })).id, c1.id);
    expect(spy).not.toHaveBeenCalled();
  });

  it("recovers lost acks, rejects missing/unconfirmed/foreign runs, relays permissions & follow-ups", async () => {
    const fLost = await hubDispatchFx({ loseRunAck: true });
    eq((await fLost.settled((await fLost.dispatch("lost-ack")).id)).latestReport?.deliverable, "Verified codex native result");

    const fFor = await hubDispatchFx({ ack: (r) => ({ ...r, id: "foreign-run", taskId: "foreign-t", sessionId: "foreign-s" }) });
    expect(JSON.stringify(await fFor.settled((await fFor.dispatch("for-ack")).id))).not.toContain("foreign-s");

    const fBad = await hubDispatchFx({ inspect: (r) => ({ ...r, taskId: "other-t", state: "completed", text: "Private unrelated" }) });
    const tBad = await fBad.settled((await fBad.dispatch("for-res")).id, "waiting");
    eq(tBad.latestReport?.state, "blocked");
    expect(JSON.stringify(tBad.latestReport)).not.toContain("Private unrelated");

    const fMiss = await hubDispatchFx({
      roles: { [AGY]: makeNativeRole(AGY, { external: { kind: AGY, envId: CA, verifiedAt: TS, executable: j(useTempDir(), "agy") } }) },
    });
    const reg = new ProjectDirectoryRegistry({ deviceId: CA, filePath: j(fMiss.dir, "ctrl", "grants.json"), scratchRoot: j(fMiss.dir, "scratch") });
    const extSvc = new ExternalAgentService({ envId: CA, rootDir: fMiss.dir, projectRegistry: reg, pipeFactory: vi.fn() });
    registerCleanup(() => extSvc.close());
    fMiss.native.mockImplementation(async (_id, req) => {
      const r = await extSvc.request(req);
      if (req.operation === "run") throw new Error("Lost rejection ack");
      return r;
    });
    const tMiss = await fMiss.settled((await fMiss.dispatch("miss-bin", { role: AGY })).id, "waiting");
    expect(tMiss.latestReport?.summary).toContain("executable was not found");
    expect(tMiss.latestReport?.question).not.toContain("接收状态不明确");

    const fUnc = await hubDispatchFx();
    fUnc.native.mockImplementation(async (_id, req) => {
      throw new Error(req.operation === "run" ? "Closed before ack" : "Not found");
    });
    const cUnc = await fUnc.dispatch("unc-adm");
    await waitFor(async () => {
      const t = await tkt(fUnc.hub, cUnc.id);
      return t?.status === "waiting" && t.cleanupPending === true;
    });

    let [answered, finEp1, permId] = [false, false, ""];
    const perm = { id: "p-1", title: "Allow?", choices: [{ id: "allow-once", label: "Allow" }, { id: "deny", label: "Deny" }] };
    const fPerm = await hubDispatchFx({
      inspect: (r) => r.taskId === permId
        ? { ...r, state: answered ? "completed" : "waiting", permissions: answered ? [] : [perm], text: answered ? "Perm received" : "", nextSequence: 2, quiescent: answered }
        : (r.runEpoch === 1 && !finEp1 ? r : { ...r, state: "completed", text: `Epoch ${r.runEpoch}`, nextSequence: 2, quiescent: true }),
    });
    const origNat = fPerm.native.getMockImplementation()!;
    fPerm.native.mockImplementation(async (envId, req) => {
      if (req.operation !== "respond") return origNat(envId, req);
      answered = true;
      return { type: "run", run: { ...fPerm.runs.get(req.runId)!, permissions: [] } };
    });
    const cPerm = await fPerm.dispatch("perm-flow");
    permId = cPerm.id;
    await waitFor(async () => (await tkt(fPerm.hub, cPerm.id))?.externalExecution?.pendingPermissions?.length === 1);
    for (const [pid, cid, ep, err] of [
      [perm.id, "allow-once", 2, /执行资格/], ["other", "allow-once", 1, /失效/], [perm.id, "bad", 1, /失效/],
    ] as const) await rej(fPerm.hub.respondExternalAgentPermission(cPerm.id, pid, cid, ep), err);
    await fPerm.hub.respondExternalAgentPermission(cPerm.id, perm.id, "allow-once", 1);
    eq((await fPerm.settled(cPerm.id)).latestReport?.deliverable, "Perm received");

    const cFol = await fPerm.dispatch("followup-flow");
    await waitFor(() => fPerm.runCalls().some(([, r]) => r.taskId === cFol.id));
    await fPerm.hub.steerTicket({ commandId: "steer-fol", ticketId: cFol.id, text: "Keep same session." });
    finEp1 = true;
    await waitFor(() => fPerm.runCalls().filter(([, r]) => r.taskId === cFol.id).length === 2);
    const folReqs = fPerm.runCalls().filter(([, r]) => r.taskId === cFol.id).map(([, r]) => r);
    eq(folReqs[1]!.sessionId, `nat-s:${folReqs[0]!.requestId}`);
    expect(folReqs[1]!.prompt).toContain("Keep same session.");
    await fPerm.settled(cFol.id);
  });

  it("handles collaboration host, yield slots & quickConnect/verify/staged discard", async () => {
    let [finP, finC] = [false, false];
    const f = await hubDispatchFx({
      maxConcurrentWorkers: 1,
      roles: {
        codex: makeNativeRole("codex", { readOnly: false, allowSubagents: true }),
        [CC]: makeNativeRole(CC),
        "remote-helper": makeNativeRole("dsh", { id: "remote-helper", external: { kind: "dsh", envId: CB, verifiedAt: TS } }),
      },
      inspect: (r) => (r.kind === "codex" ? (finP ? doneRun(r) : r) : (finC ? doneRun(r) : r)),
    });
    const proj = await f.hub.projects.create({ commandId: "p-col", name: "Col", deviceId: CA, workspaceDir: j(f.dir, "col") });
    const parent = await f.dispatch("col-parent", { projectId: proj.id });
    await waitFor(() => f.runCalls().length === 1);
    const pRun = f.runCalls()[0]![1];
    const agIds = ((await f.taskTool(pRun, "kulo_agents")) as any).agents.map((a: any) => a.id);
    expect(agIds).toContain(CC);
    expect(agIds).not.toContain("remote-helper");
    await rej(f.taskTool(pRun, COL, { request_id: "d1", agent_id: "remote-helper", goal: "R" }), { code: "external_collaboration_target_denied" });
    await rej(f.taskTool(pRun, "kulo_task_context", {}, { runEpoch: 99 }), /执行资格/);

    const req = { request_id: "rev-1", agent_id: CC, goal: "Inspect manifest", acceptance: "No edits" };
    const [r1, r2] = (await Promise.all([f.taskTool(pRun, COL, req), f.taskTool(pRun, COL, req)])) as any[];
    const childId = (r1.id ?? r1.taskId)!;
    eq([r2.id ?? r2.taskId, r1.requiresParentYield], [childId, true]);
    eq((await tkt(f.hub, parent.id))?.externalExecution?.children?.["rev-1"], {
      taskId: childId, fingerprint: collabFp({ agentId: req.agent_id, goal: req.goal, acceptance: req.acceptance }),
    });
    await rej(f.taskTool(pRun, COL, { ...req, goal: "Different" }), { code: "external_collaboration_request_conflict" });
    await rej(f.taskTool(pRun, "kulo_child_task", { task_id: "T-9999" }), { code: "external_child_task_forbidden" });

    finP = true;
    await f.settled(parent.id);
    await waitFor(() => f.runCalls().length === 2);
    mo(f.runCalls()[1]![1], { taskId: childId, readOnly: true, workspaceMode: "read_only" });
    finC = true;
    await f.settled(childId);
    eq((await f.hub.getBoardSnapshot()).slots.used, 0);

    const fRed = await createHubFixture({ modelId: "hub-model", fallback: "OK" });
    mockHubEnvs(fRed.hub, fRed.dir, [makeEnvDescriptor({ id: "mac", name: "Mac", kind: "reverse-ws", rootDir: j(fRed.dir, "mac") })]);
    let vMode: "backticks" | "error" = "error";
    const redRuns = new Map<string, ExternalAgentRun>();
    const redReqs: NativeRunReq[] = [];
    const closeReqs: Array<Extract<ExternalAgentRequest, { operation: "close" }>> = [];
    vi.spyOn(fRed.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, r): Promise<ExternalAgentResponse> => {
      if (r.operation === "detect" || r.operation === "probe") {
        const kind = r.operation === "detect" ? r.kind : r.binding.kind;
        return {
          type: "detection",
          detection: {
            kind, installed: kind === AGY || kind === CC, executable: "/Applications/Gemini.app/Contents/Helpers/agy",
            version: "1.5.5", authenticated: kind === CC ? false : null,
            models: r.operation === "probe" ? [{ id: "g4", name: "G4", efforts: ["low", "high"], isDefault: true }] : [],
            capabilities: STD_CAPS,
          },
        };
      }
      if (r.operation === "run") {
        redReqs.push(r);
        const nonce = /KULO_AGENT_VERIFY_[a-f0-9]+/.exec(r.prompt)?.[0];
        const text = nonce ? (vMode === "backticks" ? `\`\`\`\n${nonce}\n\`\`\`` : `Error: ${nonce}`) : `Done ${r.runEpoch}`;
        const run = mkRun(r, {
          sessionId: r.sessionId ?? "agy-s42", state: "completed", phase: "verifying", text, nextSequence: 3, quiescent: true,
          stagedCwd: r.workspaceMode === "staged" ? `/tmp/st/${r.taskId}` : undefined,
          stagedDiff: r.workspaceMode === "staged"
            ? { hasChanges: false, added: [], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", truncated: false }
            : undefined,
          events: [{ sequence: 1, at: Date.now() - 200, type: "tool", text: "Read src/app.ts" }, { sequence: 2, at: Date.now() - 100, type: "message", text: "chunk" }],
        });
        redRuns.set(r.requestId, run);
        return { type: "run", run };
      }
      if (r.operation === "close") closeReqs.push(r);
      return { type: "run", run: redRuns.get(r.runId)! };
    });

    const scan = await fRed.hub.agentConfiguration.scan({ envId: "mac" });
    eq(scan.candidates.find((c) => c.kind === CC)?.authenticated, false);
    const conn = await fRed.hub.agentConfiguration.quickConnect({ clientId: "ui", kind: AGY, envId: "mac", commandId: "cmd-p", runTest: false });
    eq([conn.clientId, conn.settings.externalClients?.[`${AGY}:mac`]?.executable], [`${AGY}:mac`, undefined]);
    const verify = (commandId: string) => fRed.hub.verifyExternalClient(conn.clientId, { commandId });
    await rej(verify("v-fail"), /测试回复/);
    vMode = "backticks";
    const hBefore = fRed.hub.getSettingsView().history.length;
    const ver = await verify("v-ok");
    expect(ver.settings.history.length).toBeGreaterThan(hBefore);
    eq((await verify("v-ok")).verifiedAt, ver.verifiedAt);

    const pDemo = await fRed.hub.projects.create({ commandId: "p-d", name: "Demo", deviceId: "mac", workspaceDir: j(fRed.dir, "demo") });
    const cDir = await fRed.hub.dispatchTicket({
      commandId: "d-agy", title: "Dir", goal: "g", scope: "src/",
      role: `client:${AGY}:mac`, projectId: pDemo.id, thinkingLevel: "minimal",
    });
    const tAfter = await waitForTicketStatus(fRed.hub, cDir.id, "ready");
    const dirReqs = () => redReqs.filter((r) => r.taskId === cDir.id);
    eq(Object.hasOwn(dirReqs()[0]!, "thinkingLevel"), false);
    eq([closeReqs.some((c) => c.discardStaged === true), tAfter.externalExecution?.stagedCwd], [true, undefined]);
    const recEvs = tAfter.externalExecution?.recentEvents ?? [];
    eq([recEvs.some((e) => e.type === "tool"), recEvs.some((e) => e.type === "message")], [true, false]);
    eq((await fRed.hub.inspectTicketDetail(cDir.id)).transcript.some((i) => i.text.includes("Read src/app.ts")), true);

    await fRed.hub.steerTicket({ commandId: "st-2", ticketId: cDir.id, text: "补一个边界检查" });
    await waitFor(() => dirReqs().length === 2);
    const ep2 = dirReqs()[1]!;
    eq(ep2.sessionId, "agy-s42");
    expect(ep2.prompt).toContain("[Follow-up on Ticket");
    expect(ep2.prompt).not.toContain("Workspace Mode:");
  });
});

describe("Settings Agent configuration flow & custom ACP UI-only enforcement", () => {
  it("enforces custom ACP UI-only rules & unauthenticated draft probe semantics", async () => {
    const { models } = createScriptedModels({ provider: "setup", modelId: "chat" });
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
    await harness.root(ctx, { agent: { model: { provider: "setup", modelId: "chat" } } });
    registerCleanup(() => harness.close(ctx));

    const settings = { blocks: { roles: { revision: 1, value: {} } } } as KuloSettingsView;
    const roles = settings.blocks.roles;
    const env = makeEnvDescriptor({ id: "local", name: "MacBook" });
    let nextAuth: boolean | null = true;
    const svc = new KuloAgentConfiguration({
      harness, settings: () => settings, envs: () => [env],
      request: async (_id, i) => ({
        type: "detection",
        detection: {
          kind: i.operation === "detect" ? i.kind : i.operation === "probe" ? i.binding.kind : "acp",
          installed: true, executable: "/usr/local/bin/kimi-code", version: "2.7.2", authenticated: nextAuth, models: [], capabilities: STD_CAPS,
        },
      }),
      verifyRoundtrip: async () => ({ sessionId: "s-1", version: "2.7.2" }),
      saveRole: async (i) => {
        roles.value[i.role.id] = clone(i.role);
        roles.revision += 1;
        return clone(settings);
      },
      saveClient: async (i) => {
        settings.externalClients = { ...(settings.externalClients ?? {}), [i.client.id]: clone(i.client) };
        return clone(settings);
      },
    });

    const qc = (ex: Record<string, unknown>, opts?: { allowCustomAcpCommand?: boolean }) => svc.quickConnect(
      { clientId: "w1", kind: "acp", envId: "local", executable: "/usr/local/bin/kimi-code", agentRef: "kimi-code", acpArgs: ["acp"], runTest: true, ...ex } as never,
      undefined, opts,
    );
    await rej(qc({ commandId: "c-no" }), { status: 403, code: "custom_acp_ui_only" });
    const first = await qc({ commandId: "c-1", label: "Kimi" }, { allowCustomAcpCommand: true });
    const second = await qc(
      { commandId: "c-2", label: "Qwen", executable: "/usr/local/bin/qwen", agentRef: "qwen-code", acpArgs: ["--acp"] },
      { allowCustomAcpCommand: true },
    );
    eq([first.clientId, second.clientId], ["acp:local:kimi-code", "acp:local:qwen-code"]);

    nextAuth = false;
    const draft = await svc.prepare({ clientId: "w-grok", kind: "grok", envId: "local" });
    const probed = await svc.probe(draft.clientId, draft.revision);
    eq([probed.detection?.authenticated, probed.verification], [false, undefined]);

    nextAuth = true;
    roles.value["kimi-code"] = makeRolePreset({
      id: "kimi-code", label: "Kimi", externalClientId: first.clientId,
      external: { kind: "acp", envId: "local", executable: "/usr/local/bin/kimi-code", agentRef: "kimi-code", acpArgs: ["acp"], verifiedAt: 100 },
    });
    const edit = await svc.prepare({ clientId: "w-edit", kind: "acp", envId: "local", agentId: "kimi-code" });
    const upd = (patch: Record<string, unknown>) =>
      svc.updateDraft({ clientId: "w-edit", expectedRevision: edit.revision, patch });
    await rej(upd({ executable: "/tmp/x" }), { status: 403, code: "custom_acp_ui_only" });
    eq((await upd({ label: "Kimi 架构师" })).label, "Kimi 架构师");
    eq(["grok", "acp", "grok-bot"].map(isSupportedExternalAgentKind), [true, true, false]);
  });

  it("runs multi-turn Hub settingsAssistant flow, page-leave revocation, fast scan+connect & chat isolation", async () => {
    const f = await createHubFixture({ modelId: "cfg-model", withTitleRouter: true });
    const faux = f.scripted!.faux;
    const sa = f.hub.settingsAssistant;
    const dev = makeEnvDescriptor({ id: "fix-comp", name: "Mac", kind: "reverse-ws", rootDir: j(f.dir, "dev") });
    const devSpy = mockHubEnvs(f.hub, f.dir, [dev]);
    const proj = await f.hub.projects.create({ commandId: "fix-p", name: "设置项目", deviceId: dev.id, workspaceDir: j(f.dir, "p") });

    const det = { kind: "codex" as const, installed: true, executable: "/usr/local/bin/codex", version: "fix-1", authenticated: null, models: [], capabilities: STD_CAPS };
    const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req): Promise<ExternalAgentResponse> => {
      const kind = req.operation === "detect" ? req.kind : req.operation === "probe" ? req.binding.kind : "codex";
      const inst = kind === "codex" || kind === CC;
      return { type: "detection", detection: { ...clone(det), kind, installed: inst, ...(inst ? {} : { executable: undefined, version: undefined, error: "not found" }) } };
    });

    const cfgTool = (name: string, args: Record<string, unknown> = {}) => toolTurn(`${CFG_P}${name}`, args);
    const toolVal = <T = any>(t: TranscriptContext, name: string): T => {
      const res = allToolResults(t, `${CFG_P}${name}`).at(-1)!;
      eq(res.isError, false);
      return JSON.parse(toolResultText(res)) as T;
    };
    const send = async (content: string, reqId: string, c = setupCtx) => {
      sa.updateContext(c);
      await sa.send(content, c, reqId);
    };
    const settled = (marker: string) => waitFor(async () => {
      const s = await sa.getSnapshot();
      return !s.live.busy && s.messages.some((m) => m.role === "assistant" && m.text.includes(marker)) ? s : false;
    }, 10_000);
    const turn = async (resps: Parameters<typeof faux.setResponses>[0], content: string, reqId: string, marker: string, c = setupCtx) => {
      faux.setResponses(resps);
      await send(content, reqId, c);
      return settled(marker);
    };
    const hasCfg = (t: TranscriptContext) => [...collectContextTools(t)].some((n) => n.startsWith(CFG_P));

    const traces: TranscriptContext[] = [];
    let [draft, saved]: [any, any] = [undefined, undefined];
    const step = (prev: string, next: string) => (t: TranscriptContext) =>
      ((draft = toolVal(t, prev)), cfgTool(next, { expected_revision: draft.revision }));

    await turn([
      (t) => (traces.push(t), cfgTool("read")),
      (t) => {
        expect(toolVal(t, "read").projects).toContainEqual({ id: proj.id, name: proj.name, envId: dev.id });
        return cfgTool("prepare", { client_kind: "codex", env_id: dev.id });
      },
      (t) => ((draft = toolVal(t, "prepare")), textTurn("已准备草稿")),
    ], "连接 Codex", "flow-1", "已准备草稿");

    await turn([
      () => cfgTool("update", {
        expected_revision: draft.revision, label: "本机助手", when_to_use: "代码修改", prompt: "遵守范围",
        model_id: '["native","m"]', thinking_level: "high", default_for: ["coding"], project_ids: [proj.id],
      }),
      step("update", "detect"), step("detect", "probe"), step("probe", "save"),
      (t) => ((saved = toolVal(t, "save")), textTurn("已保存停用角色")),
    ], "配置并保存", "flow-2", "已保存停用角色");
    mo(f.hub.getSettingsView().blocks.roles.value[saved.agentId], {
      label: "本机助手", enabled: false, thinkingLevel: "high", dispatchPolicy: { defaultFor: ["coding"], projectIds: [proj.id] },
    });
    const updTool = traces[0]!.messages.flatMap((m) => (m.role === "system" ? m.toolsAdded ?? [] : [])).find((t) => t.name === `${CFG_P}update`)!;
    for (const k of ["read_only", "sandbox", "permissions", "mcp_servers"])
      expect(updTool.parameters.properties).not.toHaveProperty(k);

    const pending = createDeferred<ExternalAgentResponse>();
    await turn([
      () => cfgTool("prepare", { client_kind: "codex", env_id: dev.id }),
      (t) => ((draft = toolVal(t, "prepare")), textTurn("等待检查")),
    ], "再准备", "flow-3", "等待检查");
    native.mockImplementationOnce(async () => pending.promise);
    const revTraces: TranscriptContext[] = [];
    faux.setResponses([() => cfgTool("probe", { expected_revision: draft.revision }), (t) => (revTraces.push(t), textTurn("检查已停止"))]);
    try {
      await send("检查连接", "flow-4");
      await waitFor(() => native.mock.calls.length >= 3);
      sa.updateContext({ ...setupCtx, active: false, pageGeneration: 2 });
    } finally {
      pending.resolve({ type: "detection", detection: det });
    }
    await settled("检查已停止");
    eq(allToolResults(revTraces[0]!, `${CFG_P}probe`).at(-1)?.isError, true);

    const leaveTraces: TranscriptContext[] = [];
    await turn([(t) => (leaveTraces.push(t), textTurn("无配置入口"))], "查看模型页", "flow-5", "无配置入口", { ...setupCtx, module: "models", active: true, pageGeneration: 3 });
    eq(hasCfg(leaveTraces[0]!), false);

    let scanned: string[] = [];
    let connected: any;
    await turn([
      () => cfgTool("scan"),
      (t) => {
        scanned = toolVal(t, "scan").candidates.filter((c: any) => c.installed).map((c: any) => c.kind);
        return cfgTool("connect", { client_kind: CC, env_id: dev.id, run_test: false });
      },
      (t) => ((connected = toolVal(t, "connect")), textTurn("已连接")),
    ], "扫描并连接", "flow-6", "已连接", { ...setupCtx, module: "workers", active: true, pageGeneration: 4 });
    eq(scanned, ["codex", CC]);
    mo(connected, { clientId: `${CC}:${dev.id}`, enabled: false, verificationLevel: "protocol" });

    eq((await f.hub.skills.snapshot()).skills.some((s) => s.id === "agent-configuration"), false);
    devSpy.mockReturnValue([]);
    const chatTraces: TranscriptContext[] = [];
    faux.setResponses([(t) => (chatTraces.push(t), textTurn("普通响应"))]);
    await f.hub.sendUserMessage("普通对话", { requestId: "norm-chat" });
    await waitFor(async () => (await f.hub.getTopicView("root")).messages.some((m) => m.text.includes("普通响应")));
    eq(hasCfg(chatTraces[0]!), false);
  });
});
