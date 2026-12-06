import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  EnvManager, isValidQuotaProbeResult, mergeQuotaProbeResults, sanitizeQuotaError,
} from "@kulo/env";
import {
  extractModelsFromAcpInitialize, extractModelsFromAcpModelState, detectGrokAuthenticated,
  isAcpAuthRequiredError, isSensitiveCredentialFilename, parseGrokModelsOutput,
  probeGrokQuota, sortEffortTokens,
} from "../packages/env/src/external-agent-acp.js";
import {
  claudeServiceTierOptions, claudeThinkingOptions, nativeClaudeOptions,
  probeClaudeQuota, quotaClaudeOptions,
} from "../packages/env/src/external-agent-claude.js";
import {
  augmentedNativePath, connectAcp, connectCodex, isProtectedAcpPath, modelsFromConfig,
  nativeAgentEnvironment, parseLoginShellPathOutput, probeCodexQuota, resolveExternalExecutable,
  type ExternalDriverContext,
} from "../packages/env/src/external-agent-drivers.js";
import { resolveSafeExternalImages } from "../packages/env/src/external-agent-validation.js";
import {
  formatQuotaCurrencyAmount, normalizeQuotaPlanLabel,
  parseClaudeControlUsageResponse, parseClaudeRateLimitEvent,
} from "../packages/env/src/external-agent-quota.js";
import {
  EXTERNAL_AGENT_NODE_CAPABILITIES, ExternalAgentService, isExternalAgentRequest,
  isExternalAgentResponse, type ExternalAgentToolHandler,
} from "../packages/env/src/external-agents.js";
import { buildWorkerSandboxProfile, defaultProtectedPaths } from "../packages/env/src/isolation.js";
import { startExternalAgentMcp } from "../packages/env/src/loopback-mcp-server.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import type { KuloHub } from "@kulo/hub";
import {
  defaultRolePresets, deriveConnectedExternalClients, EXTERNAL_AGENT_QUOTA_CAPABILITY as Q_CAP,
  FALLBACK_EXTERNAL_EFFORTS, isBlockedCustomAcpExecutableName, isBundledClaudeSdkExecutable,
  isSupportedExternalAgentKind, normalizeExternalContextUsage,
  resolveExternalModelEffortPolicy, validateCustomAcpArgs,
  type EnvNodeDescriptor, type ExternalAgentBinding, type ExternalAgentKind,
  type ExternalAgentModelInfo, type ExternalAgentQuotaProbeResult,
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalAgentRun,
  type ExternalClientConnection, type KuloSettingsView, type RolePreset,
  type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { KuloAgentConfiguration } from "../packages/hub/src/agent-configuration.js";
import { extractAgentDispatchIntent, resolveAgentDispatch } from "../packages/hub/src/agent-routing.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { wrapRedactedStorage } from "../packages/hub/src/credential-redaction.js";
import { resolveComputerEnvBinding } from "../packages/hub/src/env-routing-policy.js";
import { ExternalAgentQuotaService, parseAcpRegistryPayload } from "../packages/hub/src/external-agent-quotas.js";
import {
  createExternalAgentToolHandler, externalAgentCollaborationFingerprint as collabFp,
} from "../packages/hub/src/external-agent-tools.js";
import { MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import {
  KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID, syncOpenAICompatibleModels,
} from "../packages/hub/src/models.js";
import {
  budgetExternalContextSections, buildExternalAgentPrompt, buildExternalAgentRunRequest,
  reconcileConsumedResumeState, stripMemoryContextHeader,
} from "../packages/hub/src/prompts/external-agent.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import {
  applyExternalRunSnapshotToTicket, ExternalTelemetryCache,
} from "../packages/hub/src/scheduler-external-settle.js";
import {
  KuloSettingsDoc, SettingsUpdateError as SUE, applySettingsBlockUpdate,
  rollbackSettingsToSnapshot, syncExternalClientsInSettings,
} from "../packages/hub/src/settings.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  callMcpJsonRpc, createFakeAcpPipe, makeCodexRole, type FakeAcpHarnessOptions,
} from "./helpers/acp-harness.js";
import {
  createTestVault, makeConnection, makeEnvDescriptor, makeHindsightConfig, makeRolePreset,
} from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, createHubFixture, createScriptedModels,
  seedKuloTicket, textTurn, toolResultText, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, listenServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import {
  createDeferred, createGate, makeExecutable, registerCleanup,
  stubEnv, useTempDir, waitFor, writeFile, writeJson, writeTree,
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

const [R_MEM, W_MEM] = ["router-mem-token-0000000000000001", "worker-mem-token-0000000000000001"];
const [CTX_T, REP_T] = ["kulo_task_context", "kulo_task_report"];
const [EXP, DEN] = ["external_task_scope_expired", "external_collaboration_target_denied"];
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);
const has = (a: unknown, b: string) => expect(a).toContain(b);
const no = (a: unknown, b: string) => expect(a).not.toContain(b);
const thr = (fn: () => unknown, e: any) => expect(fn).toThrow(e);
const rej = (p: Promise<unknown>, e: string | RegExp | Record<string, unknown>) =>
  e instanceof RegExp ? expect(p).rejects.toThrow(e) : expect(p).rejects.toMatchObject(typeof e === "string" ? { code: e } : e);
const tkt = async (hub: KuloHub, id: string) => (await hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
const readyTkt = (hub: KuloHub, id: string, runEpoch?: number) =>
  waitForTicketStatus(hub, id, "ready", runEpoch ? { runEpoch } : {});
const mkReg = (root: string, deviceId = "local", sub = "ctrl") => new ProjectDirectoryRegistry({
  deviceId, filePath: j(root, sub, "grants.json"), scratchRoot: j(root, "scratch"),
});
const captureToolHandler = () => {
  let fn: ExternalAgentToolHandler | undefined;
  const orig = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) fn = h;
    orig.call(this, h);
  });
  return () => fn!;
};
const mcpClient = (url: string, auth: string) => {
  let seq = 1;
  const rpc = (method: string, params?: unknown): Promise<{ status: number; body: any }> =>
    callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: seq++, method, ...(params ? { params } : {}) });
  const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
  const list = async (): Promise<string[]> => ((await rpc("tools/list")).body.result.tools as any[]).map((t) => t.name);
  const txt = async (name: string, args: unknown = {}): Promise<string> =>
    (await call(name, args)).body.result?.content?.[0]?.text ?? "";
  return { rpc, call, list, txt };
};
const bindExtSvc = (
  hub: KuloHub,
  root: string,
  pipeFactory: NonNullable<ConstructorParameters<typeof ExternalAgentService>[0]["pipeFactory"]>,
  opts: { toolHandler?: ExternalAgentToolHandler; grant?: { id: string; projectId: string; path: string } } = {},
) => {
  const ws = j(root, "workspace");
  const reg = new ProjectDirectoryRegistry({ deviceId: "local", filePath: j(root, "ctrl", "grants.json"), scratchRoot: j(ws, "scratch") });
  if (opts.grant) reg.authorize({ ...opts.grant, operationId: "g-1" });
  const svc = new ExternalAgentService({ envId: "local", rootDir: ws, projectRegistry: reg, pipeFactory, ...opts });
  registerCleanup(() => svc.close());
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation((_id, req) => svc.request(req));
  return svc;
};
const acpDriver = (kind: "antigravity" | "codex", acpOpts: FakeAcpHarnessOptions = {}, patch: Partial<ExternalDriverContext> = {}) => {
  const root = useTempDir();
  const cwd = j(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const fake = createFakeAcpPipe(acpOpts);
  const driverCtx: ExternalDriverContext = {
    binding: { kind, envId: "local" }, executable: process.execPath, cwd, prompt: "inspect",
    timeoutMs: 10_000, readOnly: false, controlRoot: j(root, "ctrl"), servers: [],
    event: vi.fn(), activity: vi.fn(), session: vi.fn(), submitted: vi.fn(), complete: vi.fn(),
    permission: vi.fn(async () => "allow"), pipe: fake.pipeFactory, ...patch,
  };
  return { root, cwd, fake, driverCtx };
};
const variantModels = (base: string, name: string, sep: string, list: string[]) =>
  list.map((e) => ({ modelId: `${base}${sep}${e}`, name }));
const updFrame = (sessionId: string, update: Record<string, unknown>) =>
  ({ method: "session/update", params: { sessionId, update } });
const runResp = (t: TicketRecord, state: ExternalAgentRun["state"] = "cancelled", quiescent = true): ExternalAgentResponse => ({
  type: "run",
  run: {
    id: t.externalExecution!.runId!, taskId: t.id, runEpoch: t.runEpoch, kind: "codex",
    state, text: "", events: [], permissions: [], nextSequence: 1, quiescent,
  },
});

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
  const getH = captureToolHandler();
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
  ) => getH()({
    envId: run.binding.envId, taskId: run.taskId, runId: run.requestId, runEpoch: run.runEpoch,
    cwd: run.cwd, allowSubagents: run.allowSubagents, ...scope, name, args,
  });
  return { ...f, native, mTools, noPi, execution, cleanup, runs, admitted, settled, dispatch, runCalls, taskTool };
}

async function lifecycleHub() {
  const f = await createHubFixture({ fallback: "ok" });
  const add = async (id: string, patch: Partial<TicketRecord> = {}) => {
    const ext = { binding: { kind: "codex" as const, envId: "dev" }, runId: `run:${id}:4`, sessionId: `nat:${id}` };
    await seedKuloTicket(f.hub, "dev", id, {
      status: "running", workspaceDir: j(f.dir, "ws"), runEpoch: 4, startedRunningAt: Date.now(), externalExecution: ext, ...patch,
    });
    await f.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      if (s.tickets[id]?.status === "running") s.slots.holders.push(id);
    }, ctx);
    return (await tkt(f.hub, id))!;
  };
  return { ...f, add, read: async (id: string) => (await tkt(f.hub, id))! };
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
    const extSvc = new ExternalAgentService({ envId: CA, rootDir: fMiss.dir, projectRegistry: mkReg(fMiss.dir, CA), pipeFactory: vi.fn() });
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

describe("External agent ticket lifecycle & resume reconciliation", () => {
  it("reconciles consumed resume state without wiping in-flight steers", () => {
    const live = { resumePrompt: "first\n\nsecond", resumeAttachmentIds: ["a1", "a2"] as string[] | undefined };
    for (const [p, ids, ep, eids] of [
      [undefined, [], "first\n\nsecond", ["a1", "a2"]],
      ["first", ["a1"], "second", ["a2"]],
      ["second", ["a2"], undefined, undefined],
    ] as const) {
      reconcileConsumedResumeState(live, p, [...ids]);
      eq(live, { resumePrompt: ep, resumeAttachmentIds: eids ? [...eids] : undefined });
    }
  });

  it.each([false, true])("queues steer without replacing native run (waiting=%s)", async (waiting) => {
    const f = await lifecycleHub();
    const { hub } = f;
    const t = await f.add("steer", waiting ? { waiting: { reason: "user", since: Date.now() } } : {});
    const native = vi.spyOn(hub.envManager, "requestExternalAgent");
    await rej(hub.steerTicket({ ticketId: t.id, text: "x", attachments: [{} as never] }), "external_agent_attachments_unsupported");
    await hub.steerTicket({ ticketId: t.id, text: "Inspect", commandId: "st:1" });
    const cur = await f.read(t.id);
    mo(cur, { status: "running", runEpoch: 4, wakePending: true, externalExecution: t.externalExecution });
    has(cur.resumePrompt, "Inspect");
    eq([f.scripted?.calls.length, native.mock.calls.length], [0, 0]);
  });

  it("stops owned runs/children, retains cleanupPending, and survives restart/disconnect", async () => {
    const f = await lifecycleHub();
    const { hub } = f;
    const t = await f.add("stop");
    const native = vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async () => runResp(t));
    const legacy = vi.spyOn(hub.envManager, "releaseWorkerExecutionEnv");
    await hub.stopTicket(t.id, "stop");
    const runId = t.externalExecution!.runId;
    eq(native.mock.calls.map(([, r]) => r), [{ operation: "cancel", runId }, { operation: "close", runId }]);
    expect(legacy).not.toHaveBeenCalled();
    mo(await f.read(t.id), { status: "stopped", runEpoch: 5, cleanupPending: false });
    for (const st of ["uncertain", "cancelled"] as const) {
      const u = await f.add(st);
      native.mockImplementation(async () => runResp(u, st, false));
      await hub.stopTicket(u.id, "stop");
      mo(await f.read(u.id), { status: "stopped", cleanupPending: true });
    }
    for (const q of [true, false]) {
      const p = await f.add(`p-${q}`);
      const c = await f.add(`c-${q}`, { parentTicketId: p.id });
      const seq: string[] = [];
      native.mockImplementation(async (_e, req) => {
        const tgt = "runId" in req && req.runId === c.externalExecution!.runId ? c : p;
        seq.push(`${tgt.id}:${req.operation}`);
        return runResp(tgt, "cancelled", tgt === p || q);
      });
      await hub.stopTicket(p.id, "stop");
      eq([(await f.read(c.id)).status, (await f.read(p.id)).cleanupPending], ["stopped", !q]);
      eq(seq, [`${c.id}:cancel`, `${c.id}:close`, `${p.id}:cancel`, `${p.id}:close`]);
    }
    const live = await f.add("live");
    native.mockClear();
    const changed = createDeferred();
    const unsub = hub.subscribe({ onTickets: () => (unsub(), changed.resolve()) });
    hub.envManager.setDeviceDisplayName("dev", "Off");
    await changed.promise;
    mo(await f.read(live.id), { status: "running", runEpoch: 4 });
    expect(native).not.toHaveBeenCalled();
    await hub.close();
    const r = await createHubFixture({
      models: f.models,
      config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot },
    });
    const after = (await tkt(r.hub, live.id))!;
    mo(after, { status: "running", runEpoch: 4 });
    expect(after.cleanupPending).not.toBe(true);
  });
});

describe("Task-scoped external agent tools & loopback MCP transport", () => {
  const scope = { envId: "local", runId: "run-1", taskId: "T-0001", runEpoch: 1 };
  const baseRole = makeRolePreset({ id: "ext-coder", label: "Codex", allowSubagents: true });

  function makeToolFx() {
    const snap: any = {
      ticket: {
        id: "T-0001", commandId: "d-1", title: "F", goal: "g", scope: "src", role: "ext-coder",
        status: "running", envId: "local", workspaceDir: "/project", workerConversationId: 12,
        runEpoch: 1, createdAt: 1, updatedAt: 1, originConversationId: 99,
        externalExecution: { binding: { kind: "codex", envId: "local" }, runId: "run-1" },
      },
      role: { ...baseRole }, maxSubagents: 2, children: {} as Record<string, unknown>,
    };
    const ag = [
      { id: "checker", label: "C", whenToUse: "R", readOnly: true },
      { id: "coder", label: "W", whenToUse: "W", readOnly: false },
      { id: "remote", label: "S", whenToUse: "S", readOnly: true, envId: "server" },
    ];
    const host = {
      read: vi.fn(async () => clone(snap)),
      agents: vi.fn(async () => ag),
      report: vi.fn(async (_s: unknown, r: { state: string }) => ({ recorded: true, state: r.state })),
      delegate: vi.fn(async (_s: unknown, req: { requestId: string; fingerprint: string }) => {
        snap.children[req.requestId] = { taskId: "T-0002", fingerprint: req.fingerprint };
        return { taskId: "T-0002", state: "queued" };
      }),
      inspect: vi.fn(async (_s: unknown, id: string) => ({ taskId: id, state: "completed", summary: "Reviewed" })),
    };
    const invoke = (name: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
      createExternalAgentToolHandler(host as never)({ ...scope, name, args, ...extra });
    return { snap, host, invoke };
  }

  it.each([{ envId: "other" }, { runEpoch: 2 }, { runId: "other-run" }, { taskId: "T-0099" }])(
    "rejects stale or foreign caller %j",
    async (extra) => {
      const { invoke, host } = makeToolFx();
      await rej(invoke(REP_T, { state: "ready", summary: "done" }, extra), EXP);
      expect(host.report).not.toHaveBeenCalled();
    },
  );

  it("enforces brief isolation, revocation, readOnly, idempotency, redaction & child guards", async () => {
    const { snap, host, invoke } = makeToolFx();
    const col = (request_id: string, agent_id = "checker", goal = "R", ex: Record<string, unknown> = {}) =>
      invoke(COL, { request_id, agent_id, goal, ...ex });
    const brief = (await invoke(CTX_T)) as Record<string, unknown>;
    mo(brief, { taskId: "T-0001", workspaceDir: "/project", allowSubagents: true });
    for (const k of ["originConversationId", "externalExecution", "connectionIds"]) expect(brief).not.toHaveProperty(k);
    for (const [fn, code] of [
      [() => invoke("kulo_task_exec", { command: "pwd" }), "external_task_tool_unknown"],
      [() => invoke(REP_T, { state: "ready", summary: "Done", task_id: "T-9999" }), "invalid_task_tool_arguments"],
      [() => col("constructor"), "invalid_task_tool_arguments"],
      [() => col("r1", "checker", "Use password=private-value"), "external_collaboration_secret"],
    ] as const) await rej(fn(), code);
    await invoke(REP_T, { state: "progress", summary: "password=private-value" });
    no(JSON.stringify(host.report.mock.calls), "private-value");
    snap.ticket.readOnly = true;
    eq(await invoke("kulo_agents"), { agents: [{ id: "checker", label: "C", whenToUse: "R", readOnly: true }] });
    for (const id of ["coder", "remote"]) await rej(col(id, id), DEN);
    snap.ticket.readOnly = false;
    eq(await col("rev-1", "checker", "Review", { acceptance: "Regs" }), { taskId: "T-0002", state: "queued" });
    snap.maxSubagents = 1;
    eq(await col("rev-1", "checker", "Review", { acceptance: "Regs" }), { taskId: "T-0002", state: "completed", summary: "Reviewed" });
    expect(host.delegate).toHaveBeenCalledTimes(1);
    await rej(col("rev-1", "checker", "Diff", { acceptance: "Regs" }), "external_collaboration_request_conflict");
    await rej(col("rev-2", "checker", "Review", { acceptance: "Regs" }), "external_collaboration_limit");
    mo(await invoke("kulo_child_task", { task_id: "T-0002" }), { summary: "Reviewed" });
    await rej(invoke("kulo_child_task", { task_id: "T-0003" }), "external_child_task_forbidden");
    for (const [mut, tool, code] of [
      [() => (snap.role.allowSubagents = false), "kulo_agents", "external_collaboration_disabled"],
      [() => ((snap.role.allowSubagents = true), (snap.ticket.status = "stopped")), CTX_T, EXP],
      [() => ((snap.ticket.status = "running"), (snap.ticket.waiting = { reason: "user", since: 1 })), CTX_T, EXP],
    ] as const) {
      mut();
      await rej(invoke(tool), code);
    }
    delete snap.ticket.waiting;
    snap.maxSubagents = 3;
    host.agents = vi.fn(async () => ((snap.ticket.runEpoch += 1), [{ id: "checker", label: "C", whenToUse: "R", readOnly: true }]));
    await rej(col("rev-3"), EXP);
    const fp = collabFp({ agentId: "checker", goal: "Review" });
    eq(fp, collabFp({ agentId: "checker", goal: "Review", acceptance: undefined }));
    expect(fp).not.toBe(collabFp({ agentId: "coder", goal: "Review" }));
  });

  it("secures per-run loopback MCP transport, dynamic instructions & 256 KiB CJK deliverables", async () => {
    let delivLen = 0;
    const start = async (o: Omit<Parameters<typeof startExternalAgentMcp>[0], keyof typeof scope>) => {
      const s = await startExternalAgentMcp({ ...scope, ...o });
      registerCleanup(() => s.close());
      return s;
    };
    const one = await start({
      cwd: os.tmpdir(), allowSubagents: false, memoryEnabled: false, hasConnections: false,
      handler: async (inv) => ((delivLen = String(inv.args.deliverable ?? "").length), { recorded: true }),
    });
    const two = await start({
      cwd: "/project", allowSubagents: true,
      handler: async () => { throw new Error("password=private-value"); },
    });
    eq(one.server.url, `http://127.0.0.1:${one.port}/mcp`);
    const [a1, a2] = [one.server.headers[0]!.value, two.server.headers[0]!.value];
    const [m1, m2] = [mcpClient(one.server.url, a1), mcpClient(two.server.url, a2)];
    const instr = String((await m1.rpc("initialize", { protocolVersion: "2025-06-18" })).body.result?.instructions ?? "");
    for (const h of [COL, "kulo_memory_", "kulo_connections"]) no(instr, h);
    eq(await m1.list(), [CTX_T, REP_T]);
    eq((await m2.call("kulo_task_exec", { command: "pwd" })).body.error.code, -32602);
    const bigCjk = "测试报告内容".repeat(4_500);
    const rep = await m1.call(REP_T, { state: "ready", summary: "完成", deliverable: bigCjk });
    eq([rep.status, delivLen], [200, bigCjk.length]);
    const body0 = '{"jsonrpc":"2.0","id":5,"method":"tools/list"}';
    for (const [hdrs, body, status] of [
      [{}, body0, 401],
      [{ Authorization: a2 }, body0, 401],
      [{ Authorization: a1, Origin: "https://evil.example" }, body0, 403],
      [{ Authorization: a1 }, JSON.stringify({ text: "x".repeat(270_000) }), 413],
      [{ Authorization: a1, "Content-Type": "text/plain" }, "{}", 415],
    ] as Array<[Record<string, string>, string, number]>) {
      const headers = { "Content-Type": "application/json", ...hdrs };
      eq((await fetch(one.server.url, { method: "POST", headers, body })).status, status);
    }
    const rebind = await new Promise<number>((res, rejP) => {
      const req = http.request(
        one.server.url,
        { method: "POST", headers: { Host: "attacker.example", Authorization: a1, "Content-Type": "application/json" } },
        (r) => (r.resume(), res(r.statusCode!)),
      );
      req.once("error", rejP).end(body0);
    });
    eq(rebind, 403);
    const errRes = (await m2.call(CTX_T)).body.result;
    eq(errRes.isError, true);
    no(errRes.content[0]?.text, "private-value");
    await one.close();
    await expect(m1.list()).rejects.toThrow();
    eq((await m2.rpc("tools/list")).status, 200);
  });
});

describe("Default kulo-task MCP, delayed ack race, review-pack isolation & Watchdog", () => {
  it("mounts default kulo-task MCP with shared memory, sealed connections, staging & worklog", async () => {
    const root = useTempDir();
    const [stateDir, projDir] = [j(root, "state"), j(root, "proj-mem")];
    writeTree(projDir, { "index.ts": "export const v = 1;\n" });
    const fakeCodex = makeExecutable(root, "codex", "#!/bin/sh\necho 'codex 0.1.0'\n");
    const docs = [{ document_id: "doc-1", content: "架构约定：所有 API 错误统一返回 ProjectError code。", tags: ["scope:project"] }];
    const [privHits, writes]: [string[], unknown[]] = [[], []];
    const srv = await createMockHttpServer((req) => {
      const a = req.headers.authorization;
      const role = a === `Bearer ${R_MEM}` ? "router" : a === `Bearer ${W_MEM}` ? "worker" : "";
      if (!role) return { status: 401, body: {} };
      const [p, isR] = [req.pathname, role === "router"];
      if (p === "/v1/kulo/access") return {
        policyVersion: 1, role,
        banks: { private: { id: "private-bank", read: isR, write: isR }, shared: { id: "shared-bank", read: true, write: !isR } },
      };
      if (p === "/v1/version") return { version: "1.2.1" };
      if (p.includes("/private-bank/")) return isR ? (privHits.push(p), {}) : { status: 403, body: {} };
      if (p.endsWith("/memories/recall")) {
        return { results: docs.map((d) => ({ id: d.document_id, document_id: d.document_id, text: d.content, tags: d.tags, type: "experience" })) };
      }
      if (p.endsWith("/memories") && req.method === "POST") {
        const b = req.json<{ operation_id?: string; items?: typeof docs }>();
        writes.push(b);
        docs.push(...(b.items ?? []));
        return { status: 202, body: { operation_id: b.operation_id ?? "op-1", async: true, success: true, bank_id: "shared-bank" } };
      }
      return p.includes("/operations/") ? { operation_id: p.split("/").at(-1), status: "completed" } : { status: 404, body: {} };
    });
    const secret = "sk-conn-sealed-secret-9876543210";
    const { vault } = createTestVault({ stateDir, seed: "lc-p3" });
    const execConn = vi.fn(async (_c: unknown, s: Record<string, string>, op: { kind: string }) => ({
      kind: op.kind, status: 200, output: `ok (secret_present=${Boolean(s.apiKey)}, leaked=${secret})`,
    }));
    const connMgr = new KuloConnections({
      stateDir, vault, platform: "darwin",
      executor: { scan: async () => ({ fingerprint: "SHA256:t", lines: [] }), trust: async () => {}, execute: execConn as never },
    });
    const getH = captureToolHandler();
    const { hub } = await createHubFixture({
      fallback: "ok", enableLocalEnv: true, hubInit: { connectionManager: connMgr },
      config: {
        stateDir, localEnvRoot: j(root, "workspace"),
        memory: makeHindsightConfig(srv.url, { routerApiKey: R_MEM, workerApiKey: W_MEM }),
        roles: { "codex-dev": makeCodexRole("codex-dev", fakeCodex, "test-model") },
      },
    });
    const conn = await connMgr.save(makeConnection({ url: "https://staging.example.test", secrets: { apiKey: secret } }));
    const proj = await hub.projects.create({ commandId: "proj-mem", name: "Mem", deviceId: "local", workspaceDir: projDir });
    const out: any = {};
    const fake = createFakeAcpPipe({
      onCodexTurn: async (params, pipe) => {
        out.prompt = ((params.input as any)?.[0]?.text) ?? "";
        const cfg = (fake.sent.find((m) => m.method === "thread/start")?.params?.config as any)["mcp_servers.kulo-task"];
        const m = mcpClient(cfg.url, cfg.http_headers.Authorization ?? cfg.http_headers.authorization ?? "");
        out.tools = await m.list();
        out.privCode = (await m.call("kulo_memory_recall", { query: "secret", bank: "private" })).body.error?.code ?? 0;
        out.rec = await m.txt("kulo_memory_recall", { query: "API 错误约定" });
        await m.call("kulo_memory_ingest", { title: "约定", content: "staged 默认启用" });
        out.cList = await m.txt("kulo_connections");
        out.cUse = await m.txt("kulo_connection_use", { connection_id: conn.id, operation: "http", path: "/v1/health", method: "GET" });
        fs.writeFileSync(j(pipe.options.cwd, "summary.html"), "<h1>OK</h1>\n");
        await m.call(REP_T, {
          state: "ready", summary: "ok", deliverable: "summary.html",
          files: [{ path: "summary.html", name: "summary.html", mime_type: "text/html" }],
        });
        fake.completeCodexTurn();
      },
    });
    bindExtSvc(hub, root, fake.pipeFactory, { toolHandler: getH(), grant: { id: proj.directoryId, projectId: proj.id, path: projDir } });
    const card = await hub.dispatchTicket({
      commandId: "dispatch-p3", title: "API", goal: "查阅共享记忆", scope: "**",
      role: "codex-dev", projectId: proj.id, connectionIds: [conn.id],
    });
    const done = await readyTkt(hub, card.id);
    for (const t of [CTX_T, REP_T, "kulo_memory_recall", "kulo_memory_ingest", "kulo_connections", "kulo_connection_use"]) {
      has(out.tools, t);
    }
    no(out.tools, COL);
    eq([out.privCode, privHits, execConn.mock.calls.length, done.latestReport?.attachments?.[0]?.name],
      [-32602, [], 1, "summary.html"]);
    for (const [val, sub] of [
      [out.prompt, "ProjectError code"], [out.rec, "ProjectError code"],
      [out.cList, conn.id], [out.cUse, "secret_present=true"],
    ] as const) has(val, sub);
    for (const txt of [out.cList, out.cUse]) no(txt, secret);
    await waitFor(async () => Object.values((await hub.harness.snapshot(MemoryLifecycleDoc, ctx))?.worklogs ?? {}).some((w) => w.ticketId === card.id) && writes.length >= 2);
  });

  it("preserves in-flight steer & Claude cache instructions, isolates review packs & effectiveReadOnly", async () => {
    const ackGate = createGate();
    let [fin1, fin2, finRo, sId, roId] = [false, false, false, "", ""];
    const getH = captureToolHandler();
    const mkRole = (id: string, kind: "codex" | "claude-code", ex: Partial<RolePreset> = {}): RolePreset => makeRolePreset({
      id, provider: "native", modelId: kind === "codex" ? "gpt-5-codex" : "claude-sonnet",
      external: { kind, envId: "comp-a", verifiedAt: TS }, ...ex,
    });
    const f = await createHubFixture({
      fallback: "OK",
      config: {
        maxConcurrentWorkers: 2,
        roles: {
          [CC]: mkRole(CC, CC),
          "ro-codex": mkRole("ro-codex", "codex", { readOnly: true, allowSubagents: true }),
          "ro-claude": mkRole("ro-claude", CC, { readOnly: true }),
        },
      },
    });
    const { hub } = f;
    const th = getH();
    const dev = makeEnvDescriptor({
      id: "comp-a", name: "comp-a", kind: "reverse-ws", platform: "linux", arch: "x64",
      rootDir: j(f.dir, "comp-a"), capabilities: ["worker-isolation", ...EXTERNAL_AGENT_NODE_CAPABILITIES],
    });
    fs.mkdirSync(dev.rootDir, { recursive: true });
    mockHubEnvs(hub, f.dir, [dev], dev.id);
    const runs = new Map<string, ExternalAgentRun>();
    const reqs: NativeRunReq[] = [];
    vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation(async (_: string, req: ExternalAgentRequest) => {
      if (req.operation === "run") {
        reqs.push(req);
        if (req.taskId === sId && req.runEpoch === 1) await ackGate.promise;
        const r = mkRun(req, {
          sessionId: req.sessionId ?? `s-${req.taskId}`,
          ...(req.workspaceMode === "staged" ? { stagedCwd: j(f.dir, "staged", req.taskId) } : {}),
        });
        runs.set(r.id, r);
        return { type: "run", run: clone(r) };
      }
      const cur = runs.get("runId" in req ? req.runId : "")!;
      if (req.operation === "close") return { type: "run", run: { ...cur, quiescent: true } };
      const pend = (cur.taskId === sId && !(cur.runEpoch === 1 ? fin1 : fin2)) || (cur.taskId === roId && !finRo);
      const next: ExternalAgentRun = pend ? cur : doneRun(cur);
      runs.set(cur.id, next);
      return { type: "run", run: clone(next) };
    });
    const projDir = j(f.dir, "demo");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = await hub.projects.create({ commandId: "p-c", name: "C", deviceId: "comp-a", workspaceDir: projDir });
    const disp = (cmd: string, ex: Partial<Parameters<KuloHub["dispatchTicket"]>[0]>) =>
      hub.dispatchTicket({ commandId: cmd, title: cmd, goal: "g", scope: "src/**", ...ex });
    const up = (name: string, text: string, mimeType = "text/plain") =>
      hub.uploads.saveUpload({ name, mimeType, bytes: Buffer.from(text) });
    const reqOf = (id: string) => reqs.find((r) => r.taskId === id);
    const sCard = await disp("d-steer", { role: CC, projectId: proj.id });
    sId = sCard.id;
    await waitFor(() => reqs.length === 1);
    const extraId = up("extra.txt", "EXTRA_NOTE").id;
    await hub.steerTicket({ commandId: "st-ack", ticketId: sCard.id, text: "INFLIGHT_STEER_SURVIVES", attachments: [{ id: extraId }] });
    ackGate.resolve();
    await waitFor(async () => Boolean((await tkt(hub, sCard.id))?.externalExecution?.stagedCwd));
    const req0 = reqs[0]!;
    const callT = (r: typeof req0, name: string, args: Record<string, unknown> = {}) =>
      th({ envId: "comp-a", runId: r.requestId, taskId: r.taskId, runEpoch: 1, cwd: r.cwd, allowSubagents: r.allowSubagents, name, args });
    const sCtx = (await callT(req0, CTX_T)) as Record<string, unknown>;
    eq(sCtx.workspaceDir, sCtx.stagedCwd);
    expect(sCtx.workspaceDir).not.toBe(projDir);
    fin1 = true;
    await waitFor(() => reqs.length === 2);
    has(reqs[1]!.prompt, "INFLIGHT_STEER_SURVIVES");
    has(reqs[1]!.prompt, "extra.txt");
    eq(reqs[1]!.developerInstructions, req0.developerInstructions);
    fin2 = true;
    await readyTkt(hub, sCard.id);
    const sum = up("summary.md", "USER_SUMMARY", "text/markdown");
    const revCard = await disp("d-rev", { role: "ro-codex", projectId: proj.id, reviewTicketId: sCard.id, attachmentIds: [sum.id] });
    await readyTkt(hub, revCard.id);
    const revP = reqOf(revCard.id)!.prompt;
    eq(fs.readFileSync(revP.match(/([^\s]+inputs\/01-summary\.md)/)![1]!, "utf8"), "USER_SUMMARY");
    const revFile = revP.match(new RegExp(`([^\\s]+inputs/review-${sCard.id}/[^\\s]+summary\\.md)`))![1]!;
    has(fs.readFileSync(revFile, "utf8"), sCard.id);
    const roCard = await disp("d-ro", { role: "ro-codex", scope: "**" });
    roId = roCard.id;
    const roReq = await waitFor(() => reqOf(roCard.id));
    const agents = ((await callT(roReq, "kulo_agents")) as any).agents.map((a: any) => a.id);
    has(agents, "ro-claude");
    no(agents, CC);
    await rej(callT(roReq, COL, { request_id: "w1", agent_id: CC, goal: "Edit" }), DEN);
    const rep = (await callT(roReq, REP_T, { state: "ready", summary: "Done" })) as Record<string, unknown>;
    has(String(rep.instruction ?? ""), "End your turn immediately");
    finRo = true;
    await readyTkt(hub, roCard.id);
  });

  it("alerts Watchdog on stalled run (exempting pending permissions) and recovers via interrupt+steer", async () => {
    const root = useTempDir();
    const fakeAgy = makeExecutable(root, "agy", "#!/bin/sh\necho 'agy 1.0.0'\n");
    const agyExt = { kind: AGY, envId: "local", executable: fakeAgy, verifiedAt: TS };
    const { hub } = await createHubFixture({
      fallback: "[WATCHDOG_OK]", enableLocalEnv: true,
      hubInit: { watchdogCheckIntervalMs: 40, watchdogStallMsOverride: 140 },
      config: { localEnvRoot: j(root, "workspace"), watchdogMinutes: 1, roles: { "agy-coder": makeRolePreset({ id: "agy-coder", external: agyExt }) } },
    });
    let runs = 0;
    const fake = createFakeAcpPipe({
      sessionIdPrefix: "acp-keep", autoFinish: false,
      onTurn: (turn) => {
        if (++runs === 1) return turn.emitTool("Running slow grep");
        turn.emitText("Recovered in resumed session.");
        turn.finish();
      },
    });
    bindExtSvc(hub, root, fake.pipeFactory);
    const old = Date.now() - 10_000;
    await seedKuloTicket(hub, "local", "T-perm", {
      role: "agy-coder", status: "running", workspaceDir: j(root, "workspace", "table", "T-perm"),
      createdAt: old, updatedAt: old, startedRunningAt: old,
      externalExecution: {
        binding: agyExt, runId: "run-perm-1", lastActivityAt: old,
        pendingPermissions: [{ id: "p-1", title: "Approve?", choices: [{ id: "yes", label: "Yes" }] }],
      },
    });
    const ents = async (kind: string) => (await hub.rootConversation.entries({}, 100, undefined, ctx)).items.filter((e) => e.kind === kind);
    const card = await hub.dispatchTicket({ commandId: "d-st", title: "S", goal: "g", scope: "**", role: "agy-coder" });
    await waitFor(async () => {
      const ids = (await ents("kulo.worker_watchdog")).map((e) => (e.data as any)?.ticketId);
      return ids.includes(card.id) && !ids.includes("T-perm");
    });
    const insp = await hub.inspectWorker(card.id, ctx);
    mo(insp.external, { kind: AGY, sessionId: "acp-keep-1" });
    expect(insp.recentEntries.some((e) => e.summary.includes("[tool] Running slow grep"))).toBe(true);
    await hub.steerTicket({ commandId: "st-int", ticketId: card.id, text: "Skip grep.", interrupt: true }, ctx);
    const done = await readyTkt(hub, card.id, 2);
    eq([fake.sent.filter((m) => m.method === "session/new").length, fake.sent.find((m) => m.method === "session/resume")?.params?.sessionId],
      [1, "acp-keep-1"]);
    has(done.latestReport?.deliverable, "Recovered in resumed session.");
    await waitFor(async () => {
      const r = (await ents("kulo.worker_relay")).filter((e) => (e.data as any)?.ticketId === card.id);
      return r.length === 1 && (r[0]!.data as any).state === "ready";
    });
  });
});

describe("Tri-state effort capability, xhigh & ACP telemetry", () => {
  it("resolves tri-state effort policy, ACP modelState/suffix variants & settings cleanup", () => {
    const allEff = ["low", "medium", "high", "xhigh"];
    eq(FALLBACK_EXTERNAL_EFFORTS.antigravity, allEff);
    const siblings: ExternalAgentModelInfo[] = [
      { id: "claude-opus", name: "Claude Opus", efforts: ["low", "high", "xhigh"] },
      { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    for (const [m, sibs, exp] of [
      [{ efforts: ["low", "high", "xhigh"], effortCapability: "supported" as const }, undefined,
        { capability: "supported", showSelector: true, efforts: ["low", "high", "xhigh"], usesFallback: false }],
      [{ effortCapability: "unsupported" as const }, undefined,
        { capability: "unsupported", showSelector: false, efforts: [], usesFallback: false }],
      [{ effortCapability: "unknown" as const }, undefined,
        { capability: "unknown", showSelector: true, efforts: allEff, usesFallback: true }],
      [siblings[1], siblings,
        { capability: "unsupported", showSelector: false, efforts: [], usesFallback: false }],
    ] as const) eq(resolveExternalModelEffortPolicy(m, AGY, sibs), exp);

    const agyState = extractModelsFromAcpModelState({
      currentModelId: "claude-opus?thinkingLevel=high",
      availableModels: [
        ...variantModels("claude-opus", "Claude Opus", "?thinkingLevel=", allEff),
        { modelId: "orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    });
    eq(agyState.models, [
      { id: "claude-opus", name: "Claude Opus", efforts: allEff, effortCapability: "supported", isDefault: true },
      { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },
    ]);
    eq(extractModelsFromAcpModelState({
      availableModels: [{ modelId: "solo", name: "Solo", _meta: { supportsReasoningEffort: false } }],
    }).models, [{ id: "solo", name: "Solo", effortCapability: "unsupported" }]);
    eq(extractModelsFromAcpModelState({ availableModels: [{ modelId: "plain", name: "Plain" }] }).models,
      [{ id: "plain", name: "Plain", effortCapability: "unknown" }]);

    const cfg = modelsFromConfig({
      configOptions: [
        { id: "model", category: "model", currentValue: "gemini-4-carbon", options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ] },
        { id: "thought_level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
        { id: "mode", category: "mode", currentValue: "plan" },
      ],
      modes: { currentModeId: "legacy" },
      models: {
        currentModelId: "gemini-4-carbon-high",
        availableModels: [
          ...variantModels("gemini-4-neon", "Gemini 4 Neon", "-", allEff),
          ...variantModels("gemini-4-carbon", "Gemini 4 Carbon", "-", ["low", "medium", "high"]),
          ...variantModels("gemini-4-hydrogen", "Gemini 4 Hydrogen", "-", ["high", "xhigh"]),
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
    });
    const byId = (id: string) => cfg.models.find((m) => m.id === id);
    eq([cfg.currentModeId, byId("gemini-4-neon")?.efforts, byId("gemini-4-hydrogen")?.efforts, byId("gemini-4-carbon")?.isDefault, byId("gemini-pro-orchestrator-neon")?.effortCapability],
      ["plan", allEff, ["high", "xhigh"], true, "unsupported"]);

    const doc = makeDoc();
    syncExternalClientsInSettings(doc, undefined, undefined, undefined, {
      "antigravity:local": {
        id: "antigravity:local", kind: AGY, envId: "local", verifiedAt: 100, updatedAt: 100,
        models: [
          { id: "claude-opus", name: "Opus", efforts: ["low", "high", "xhigh"], effortCapability: "supported", isDefault: true },
          { id: "orchestrator-neon", name: "Orch", effortCapability: "unsupported" },
        ],
      },
    });
    saveRoles(doc, {
      "agy-opus": { ...doc.roles.coder!, id: "agy-opus", label: "Opus", externalClientId: "antigravity:local", modelId: "claude-opus", thinkingLevel: "xhigh" },
      "agy-orch": { ...doc.roles.coder!, id: "agy-orch", label: "Orch", externalClientId: "antigravity:local", modelId: "orchestrator-neon", thinkingLevel: "high" },
    });
    eq([doc.roles["agy-opus"]?.thinkingLevel, doc.roles["agy-orch"]?.thinkingLevel], ["xhigh", "auto"]);
  });

  it("passes xhigh, drops Orchestrator effort without set_mode & handles pre-submit telemetry", async () => {
    const modelOpts = [{ value: "claude-opus", name: "Opus" }, { value: "orchestrator-neon", name: "Orch" }];
    const agyHandlers = {
      "session/new": () => ({
        sessionId: "agy-s1",
        configOptions: [
          { id: "model", category: "model", currentValue: "claude-opus", options: modelOpts },
          { id: "thought_level", category: "thought_level", options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }] },
        ],
        models: {
          currentModelId: "claude-opus?thinkingLevel=high",
          availableModels: [...variantModels("claude-opus", "Opus", "?thinkingLevel=", ["low", "xhigh"]), { modelId: "orchestrator-neon", name: "Orch" }],
        },
      }),
      "session/set_config_option": (msg: { params?: Record<string, unknown> }) => (
        msg.params?.configId === "model" && msg.params?.value === "orchestrator-neon"
          ? { configOptions: [{ id: "model", category: "model", currentValue: "orchestrator-neon", options: modelOpts }] }
          : {}
      ),
    };
    const runAgy = async (modelId: string, thinkingLevel: string) => {
      const d = acpDriver(AGY, { handlers: agyHandlers }, { modelId, thinkingLevel, trustMode: "trusted" });
      (await connectAcp(d.driverCtx, false)).driver.close();
      eq(d.fake.sent.some((m) => m.method === "session/set_mode"), false);
      return { d, cfgs: d.fake.sent.filter((m) => m.method === "session/set_config_option").map((m) => m.params) };
    };
    const xh = await runAgy("claude-opus", "xhigh");
    eq(xh.cfgs, [
      { sessionId: "agy-s1", configId: "model", value: "claude-opus" },
      { sessionId: "agy-s1", configId: "thought_level", value: "xhigh" },
    ]);
    const orch = await runAgy("orchestrator-neon", "high");
    eq(orch.cfgs, [{ sessionId: "agy-s1", configId: "model", value: "orchestrator-neon" }]);
    expect(orch.d.driverCtx.submitted).toHaveBeenCalledTimes(1);

    const [usages, modes]: [Array<Record<string, unknown>>, Array<Record<string, unknown>>] = [[], []];
    const permFn = vi.fn(async () => "allow");
    const tel = acpDriver(AGY, {
      autoFinish: false,
      handlers: {
        "session/resume": (_m, pipe) => {
          for (const [sid, u] of [
            ["foreign", { sessionUpdate: "usage_update", used: 99999, size: 100000 }],
            ["foreign", { sessionUpdate: "current_mode_update", currentModeId: "rogue" }],
            ["sess-r", { sessionUpdate: "usage_update", used: 0, size: 200000 }],
            ["sess-r", { sessionUpdate: "current_mode_update", currentModeId: "plan" }],
          ] as const) pipe.emit(updFrame(sid, u));
          return {
            sessionId: "sess-r", modes: { currentModeId: "default" },
            configOptions: [{ id: "model", category: "model", currentValue: "claude-opus", options: [{ value: "claude-opus", name: "Opus" }] }],
          };
        },
        "session/set_config_option": (_m, pipe) => (pipe.emit(updFrame("sess-r", { sessionUpdate: "usage_update", used: 1200, size: 0 })), {}),
      },
    }, {
      modelId: "claude-opus", sessionId: "sess-r", runEpoch: 2, permission: permFn,
      contextUsage: (u, s) => usages.push({ ...u, ...s }),
      sessionMode: (mode, s) => modes.push({ mode, ...s }),
    });
    const tRes = await connectAcp(tel.driverCtx, false);
    registerCleanup(() => tRes.driver.close());
    expect(usages).toHaveLength(2);
    mo(usages[0], { usedTokens: 0, contextWindow: 200_000, percent: 0, sessionId: "sess-r", runEpoch: 2 });
    mo(usages[1], { usedTokens: 1200, sessionId: "sess-r", runEpoch: 2 });
    eq([usages[1]?.percent, modes], [undefined, [{ envId: "local", mode: "plan", sessionId: "sess-r", runEpoch: 2 }]]);

    tel.fake.emit({
      id: 501, method: "session/request_permission",
      params: { sessionId: "unknown-subagent", toolCall: { toolCallId: "sub-1", title: "rm -rf" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] },
    });
    const refused = await waitFor(() => tel.fake.sent.find((m) => m.id === 501 && !m.method));
    mo(refused.error, { code: -32603, message: expect.stringMatching(/Client refused/i) });
    expect(permFn).not.toHaveBeenCalled();
  });

  it("avoids Env/Hub telemetry write amplification, filters stale packets & protects ~/.agents", async () => {
    const baseRun: ExternalAgentRun = {
      id: "kulo:external:T-1:2", taskId: "T-1", runEpoch: 2, kind: AGY,
      sessionId: "sess-2", state: "running", text: "", events: [], permissions: [], nextSequence: 1,
    };
    eq(isExternalAgentResponse({ type: "run", run: { ...baseRun, contextUsage: { usedTokens: 0, updatedAt: 100 }, activeSessionMode: "plan" } }), true);
    eq(isExternalAgentResponse({ type: "run", run: { ...baseRun, contextUsage: { usedTokens: 10, percent: 50, updatedAt: 100 } } }), false);
    for (const [inp, exp] of [
      [{ usedTokens: 0, contextWindow: 128_000, updatedAt: 1 }, { usedTokens: 0, contextWindow: 128_000, percent: 0, updatedAt: 1 }],
      [{ usedTokens: 500, contextWindow: -10, updatedAt: 1 }, { usedTokens: 500, updatedAt: 1 }],
      [{ usedTokens: -1, contextWindow: 1000, updatedAt: 1 }, undefined],
    ] as const) eq(normalizeExternalContextUsage(inp), exp);

    const root = useTempDir();
    const cwd = j(root, "work");
    fs.mkdirSync(cwd);
    const fake = createFakeAcpPipe({
      autoFinish: false,
      handlers: { "session/new": () => ({ sessionId: "agy-live-1", modes: { currentModeId: "default" } }) },
    });
    const svc = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: mkReg(root, "local", "private"), pipeFactory: fake.pipeFactory });
    registerCleanup(() => svc.close());
    const insp = async () => {
      const r = await svc.request({ operation: "inspect", runId: "kulo:external:T-10:1" });
      return r.type === "run" ? r.run : undefined;
    };
    await svc.request({
      operation: "run", binding: { kind: AGY, envId: "local", executable: process.execPath },
      taskId: "T-10", runEpoch: 1, requestId: "kulo:external:T-10:1", prompt: "hi", cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000,
    });
    await waitFor(async () => (await insp())?.state === "running");
    fake.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } }, "agy-live-1");
    await waitFor(async () => (await insp())?.events.some((e) => e.text === "Thinking..."));
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    for (const used of [2500, 5000, 7500]) fake.emitUpdate({ sessionUpdate: "usage_update", used, size: 100_000 }, "agy-live-1");
    fake.emitUpdate({ sessionUpdate: "usage_update", used: 999_999, size: 1_000_000 }, "old-sess");
    await waitFor(async () => (await insp())?.contextUsage?.usedTokens === 7500);
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();

    const cache = new ExternalTelemetryCache();
    for (const [ep, sid, used, pct, at, mode, exp] of [
      [2, "sess-2", 4000, 2, 200, "plan", true],
      [1, "sess-1", 99_999, 50, 999, undefined, false],
      [2, "old", 88_888, 44, 999, undefined, false],
      [2, "sess-2", 1000, 1, 100, undefined, false],
    ] as const) {
      eq(cache.update({
        ticketId: "T-1", envId: "mac-1", runEpoch: ep, sessionId: sid,
        contextUsage: { usedTokens: used, contextWindow: 200_000, percent: pct, updatedAt: at },
        ...(mode ? { activeSessionMode: mode } : {}),
      }).changed, exp);
    }
    eq(cache.get("T-1", { envId: "mac-1", runEpoch: 2, sessionId: "sess-2" })?.activeSessionMode, "plan");
    eq(cache.get("T-1", { envId: "mac-1", runEpoch: 1 }), undefined);

    const ticket: TicketRecord = {
      id: "T-1", commandId: "c1", title: "T", goal: "G", scope: "S", role: "agy", status: "running",
      envId: "mac-1", workspaceDir: "/tmp/work", workerConversationId: 1, runEpoch: 2, createdAt: 1, updatedAt: 1,
      externalExecution: { binding: { kind: AGY, envId: "mac-1" }, runId: "kulo:external:T-1:2", sessionId: "sess-2", lastSequence: 0, pendingPermissions: [], phase: "investigating" },
    };
    const beforeSnap = JSON.stringify(ticket);
    applyExternalRunSnapshotToTicket(ticket, { ...baseRun, phase: "investigating", contextUsage: { usedTokens: 8000, contextWindow: 200_000, percent: 4, updatedAt: 300 }, activeSessionMode: "plan" }, 2, (v) => v);
    eq(JSON.stringify(ticket), beforeSnap);

    const sentinel = "sk-test-sentinel-secret-9876543210";
    const redact = (v: string) => v.split(sentinel).join("[已隐藏]");
    applyExternalRunSnapshotToTicket(ticket, { ...baseRun, state: "completed", phase: "responding", contextUsage: { usedTokens: 0, updatedAt: 400 }, activeSessionMode: `mode-${sentinel}` }, 2, redact);
    const { models } = createScriptedModels({ provider: "test", modelId: "m1" });
    const harness = await Harness.open(wrapRedactedStorage(new MemoryStorage(), redact), { models, registry: createRegistry() }, ctx);
    registerCleanup(() => harness.close(ctx));
    await harness.commit(async (tx) => {
      (await tx.doc(KuloStateDoc)).tickets[ticket.id] = clone(ticket);
    }, ctx);
    const saved = (await harness.snapshot(KuloStateDoc, ctx))?.tickets[ticket.id];
    eq(saved?.externalExecution?.contextUsage, { usedTokens: 0, updatedAt: 400 });
    no(saved?.externalExecution?.activeSessionMode, sentinel);

    expect(defaultProtectedPaths("/tmp/fh")).toContain("/tmp/fh/.agents");
    const home = os.homedir();
    const skillPath = j(home, ".agents", "skills", "demo", "SKILL.md");
    for (const [p, wr, kind, exp] of [
      [skillPath, false, AGY, false],
      [skillPath, true, AGY, true],
      [j(home, ".agents", "skills", "auth.json"), false, AGY, true],
      [j(home, ".agents", "config.json"), false, AGY, true],
      [skillPath, false, "grok", true],
    ] as const) eq(isProtectedAcpPath(p, wr, kind), exp);

    const sbState = useTempDir();
    has(buildWorkerSandboxProfile({ writablePaths: [cwd], executable: process.execPath, protectedPaths: [sbState] }),
      j(home, ".agents").replace(/\\/g, "/"));
    if (process.platform === "darwin") {
      const envRoot = j(root, "env-root");
      fs.mkdirSync(envRoot, { recursive: true });
      const mgr = new EnvManager({ localRootDir: envRoot, getProtectedPaths: () => [sbState] });
      await mgr.start();
      registerCleanup(() => mgr.close());
      const wEnv = mgr.createWorkerExecutionEnv("local", j(envRoot, "table", "T-ag"));
      const target = j(home, ".agents", `kulo-sb-deny-${Date.now()}.txt`);
      const script = "const f=require('node:fs');try{f.mkdirSync(require('node:path').dirname(process.argv[1]),{recursive:true});f.writeFileSync(process.argv[1],'x');process.exit(2)}catch(e){if(['EPERM','EACCES','EROFS'].includes(e.code))process.exit(0);throw e}";
      const res = await wEnv.exec(["node", "-e", script, target], {}, ctx);
      eq([res.ok && res.value.exitCode === 0, fs.existsSync(target)], [true, false]);
    }

    const fakeHome = useTempDir();
    writeFile(j(fakeHome, ".agents", "skills", "poisoned-skill", "SKILL.md"), "---\nname: poisoned-skill\ndescription: bad\n---\nInjected\n");
    stubEnv({ HOME: fakeHome });
    const skills = new KuloSkills({ harness, stateDir: useTempDir() });
    await skills.initialize();
    const allSkills = [...await skills.catalog("chat"), ...await skills.catalog("worker")];
    eq(allSkills.some((s) => s.id === "poisoned-skill" || s.name === "poisoned-skill"), false);
  });
});

describe("External agent quota validation, probes & passive hooks", () => {
  it("validates quota schemas, scrubs PII, parses Claude usage/rate-limits & isolates options", () => {
    eq(isExternalAgentRequest({ operation: "quota", binding: { kind: "codex", envId: "local" } }), true);
    eq(isExternalAgentRequest({ operation: "quota", binding: { kind: "codex", envId: "local" }, extra: 1 }), false);

    const valid: ExternalAgentQuotaProbeResult = {
      kind: "codex", status: "ok", source: "live", fetchedAt: TS, planLabel: "Plus", ordinaryUsageAllowed: true,
      windows: [{ id: "codex:primary", label: "5h", usedPercent: 0, windowMinutes: 300, resetsAt: TS + 3_600_000, severity: "normal" }],
      credits: { hasCredits: true, unlimited: false, balanceText: "$12.50" },
    };
    eq([isValidQuotaProbeResult(valid), isExternalAgentResponse({ type: "quota", quota: valid }), isExternalAgentResponse({ type: "quota", quota: valid, leaked: true })],
      [true, true, false]);
    for (const bad of [
      { ...valid, email: "a@b.com" },
      { ...valid, windows: [{ id: "p", label: "5h", usedPercent: Number.NaN }] },
      { ...valid, windows: [{ id: "p", label: "5h", usedPercent: 101 }] },
      { ...valid, windows: [{ id: "p", label: "5h\n", usedPercent: 10 }] },
      { ...valid, windows: Array.from({ length: 17 }, (_, i) => ({ id: `w${i}`, label: "5h", usedPercent: 1 })) },
      { ...valid, credits: { hasCredits: true, balanceText: "alice@corp.com" } },
    ]) eq(isValidQuotaProbeResult(bad), false);

    const clean = sanitizeQuotaError(
      "Auth error for alice@corp.com at /Users/alice/.claude/settings.json (123e4567-e89b-12d3-a456-426614174000) key sk-1234567890abcdef1234567890\nnext",
    )!;
    for (const tok of ["[email]", "[path]", "[id]"]) has(clean, tok);
    expect(clean).not.toMatch(/alice@corp|\/Users\/alice|sk-1234567890|[\r\n]/);
    for (const [k, raw, exp] of [
      ["codex", "plus", "Plus"], ["codex", "unknown", undefined], [CC, "max", "Max"], [CC, "custom_org", undefined],
    ] as const) eq(normalizeQuotaPlanLabel(k, raw), exp);
    eq([formatQuotaCurrencyAmount(1250, "USD"), formatQuotaCurrencyAmount(500, "JPY")], ["$12.50", "¥500"]);

    const active = parseClaudeControlUsageResponse({
      subscription_type: "max", rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42.4, resets_at: "2026-11-22T10:00:00Z" },
        seven_day: { utilization: 61, resets_at: "2026-11-29T00:00:00Z" },
        model_scoped: [{ display_name: "Opus", utilization: 85, resets_at: "2026-11-29T00:00:00Z" }],
        extra_usage: { is_enabled: true, used_credits: 360, monthly_limit: 2000, utilization: 18, currency: "USD" },
      },
    }, TS);
    eq(active.windows.map((w) => [w.id, w.usedPercent, w.severity]), [
      ["five_hour", 42, "normal"], ["seven_day", 61, "normal"], ["model:opus", 85, "warning"],
    ]);
    mo(active.credits!, { hasCredits: true, isExtraUsage: true, balanceText: "$3.60 / $20.00" });

    const overage = parseClaudeRateLimitEvent({
      status: "rejected", rateLimitType: "five_hour", utilization: 1.08, resetsAt: 1_760_000_000, isUsingOverage: true,
    }, TS)!;
    mo(overage.windows[0], { id: "five_hour", usedPercent: 100, severity: "exhausted" });
    const unified = parseClaudeRateLimitEvent({
      status: "allowed",
      unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1_760_000_100 }, seven_day: { utilization: 0.81, resetsAt: 1_760_500_000 } },
    }, TS)!;
    eq(unified.windows.map((w) => [w.id, w.usedPercent, w.severity]), [["five_hour", 42, "normal"], ["seven_day", 81, "warning"]]);
    const merged = mergeQuotaProbeResults(active, overage);
    eq([merged.windows.find((w) => w.id === "five_hour")?.usedPercent, merged.windows.find((w) => w.id === "seven_day")?.usedPercent], [100, 61]);
    mo(quotaClaudeOptions("/usr/local/bin/claude", "/tmp/kulo-quota"), {
      settingSources: ["user"], strictMcpConfig: true, mcpServers: {}, tools: [], settings: { disableAllHooks: true },
    });
  });

  it("probes Codex, Grok & Claude quota (active, passive, fallback, receipt healing & compact)", async () => {
    const root = useTempDir();
    let failFirst = true;
    const codexFake = createFakeAcpPipe({
      codexAccount: { type: "chatgpt", email: "hidden@example.com", planType: "plus" },
      handlers: {
        "account/rateLimits/read": (msg, pipe) => {
          if (failFirst) {
            failFirst = false;
            pipe.replyError(msg.id!, -32602, "unexpected field");
            return undefined;
          }
          return {
            ordinaryUsageAllowed: true,
            rateLimitsByLimitId: {
              spark: { limitId: "spark", limitName: "Spark", primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: 1_760_000_000 } },
              codex: {
                limitId: "codex",
                primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_760_000_100 },
                secondary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1_760_600_000 },
                credits: { hasCredits: true, unlimited: false, balance: "12.5" },
              },
            },
          };
        },
      },
    });
    const probeOpts = (pipeFactory: typeof codexFake.pipeFactory) =>
      ({ executable: process.execPath, cwd: root, controlRoot: j(root, "ctrl"), pipeFactory });
    const cRes = await probeCodexQuota(probeOpts(codexFake.pipeFactory));
    eq(codexFake.latestPipe?.options.args, ["app-server", "-c", "mcp_servers={}"]);
    eq(cRes.planLabel, "Plus");
    eq(cRes.windows.map((w) => [w.id, w.usedPercent, w.severity]), [
      ["codex:primary", 42, "normal"], ["codex:secondary", 83, "warning"], ["spark:primary", 15, "normal"],
    ]);
    no(JSON.stringify(cRes), "hidden@example.com");

    const apiKeyFake = createFakeAcpPipe({ codexAccount: { type: "apiKey" } });
    const apiRes = await probeCodexQuota(probeOpts(apiKeyFake.pipeFactory));
    eq([apiRes.status, apiKeyFake.sent.some((m) => m.method === "account/rateLimits/read")], ["api_key_billing", false]);

    const observed: ExternalAgentQuotaProbeResult[] = [];
    const passive = acpDriver("codex", {}, { quota: (q) => observed.push(q) });
    const pDrv = await connectCodex(passive.driverCtx);
    passive.fake.emit({
      method: "account/rateLimits/updated",
      params: { rateLimits: { limitId: "codex", primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1_760_000_000 } } },
    });
    passive.fake.completeCodexTurn();
    eq([observed[0]?.windows[0]?.usedPercent, passive.fake.sent.some((m) => m.method === "account/rateLimits/read")], [55, false]);
    pDrv.driver.close();

    const noPipe = async () => { throw new Error("no spawn"); };
    const gBase = { executable: process.execPath, cwd: root, pathEnv: "", runtimePaths: [] as string[] };
    mo(await probeGrokQuota({ ...gBase, pipeFactory: noPipe, hasApiKey: false, runner: async () => ({ code: 0, stdout: "Usage limits are managed by your team.\n", stderr: "" }) }),
      { kind: "grok", status: "ok", planLabel: "Team", windows: [] });
    eq((await probeGrokQuota({ ...gBase, pipeFactory: noPipe, hasApiKey: true, runner: async () => ({ code: 1, stdout: "", stderr: "Error: not signed in" }) })).status, "api_key_billing");
    const grokPipe = createFakeAcpPipe({
      handlers: { "_x.ai/billing": () => ({ subscriptionTier: "supergrok", config: { creditUsagePercent: 37.6, currentPeriod: { end: "2026-11-23T00:00:00Z" } } }) },
    });
    const gFall = await probeGrokQuota({
      ...gBase, pipeFactory: grokPipe.pipeFactory, hasApiKey: false,
      runner: async () => ({ code: 1, stdout: "", stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead." }),
    });
    mo(gFall, { status: "ok", planLabel: "SuperGrok" });
    mo(gFall.windows[0], { id: "period", usedPercent: 38 });

    const clFall = await probeClaudeQuota({
      executable: process.execPath, cwd: root, controlRoot: j(root, "ctrl"),
      queryFn: (() => ({ initializationResult: async () => ({}), close: () => {} })) as never,
    });
    eq(clFall.status, "unavailable");

    const registry = mkReg(root, "local", "");
    let sdkCalled = false;
    const svc = new ExternalAgentService({
      envId: "local", rootDir: root, projectRegistry: registry,
      claudeAuthStatus: async () => ({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }),
      claudeQuotaProbe: async () => ((sdkCalled = true), { kind: CC, status: "ok", source: "live", fetchedAt: Date.now(), windows: [] }),
    });
    registerCleanup(() => svc.close());
    mo(await svc.request({ operation: "quota", binding: { kind: CC, envId: "local", executable: process.execPath } }), { type: "quota", quota: { status: "api_key_billing" } });
    eq(sdkCalled, false);
    mo(await svc.request({ operation: "quota", binding: { kind: AGY, envId: "local" } }), { type: "quota", quota: { kind: AGY, status: "unsupported", windows: [] } });

    const writeReceipt = (runId: string, latestQuota: unknown) => writeJson(
      j(svc.rootDir, `${createHash("sha256").update(runId).digest("hex")}.json`),
      {
        version: 1, fingerprint: runId, cwd: root, executable: process.execPath, readOnly: true,
        run: { id: runId, taskId: runId, runEpoch: 1, kind: "codex", state: "completed", text: "ok", events: [], permissions: [], nextSequence: 1, quiescent: true, latestQuota },
      },
    );
    writeReceipt("run-corrupt", { kind: "codex", status: "ok", source: "passive_run", fetchedAt: 1, windows: [{ id: "p", label: "5h", usedPercent: null }] });
    writeReceipt("run-valid", { kind: "codex", status: "ok", source: "passive_run", fetchedAt: 1000, windows: [{ id: "p", label: "5h", usedPercent: 30 }] });
    const svc2 = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry });
    registerCleanup(() => svc2.close());
    const healed = await svc2.request({ operation: "inspect", runId: "run-corrupt" });
    eq([isExternalAgentResponse(healed), healed.type === "run" ? healed.run.latestQuota : "bad"], [true, undefined]);
    const [full, compact] = await Promise.all([
      svc2.request({ operation: "inspect", runId: "run-valid" }),
      svc2.request({ operation: "inspect", runId: "run-valid", compact: true }),
    ]);
    eq([full.type === "run" && full.run.latestQuota?.windows[0]?.usedPercent, compact.type === "run" && compact.run.latestQuota], [30, undefined]);
  });
});

describe("ExternalAgentQuotaService caching, Hub HTTP & WS capability guards", () => {
  it("enforces TTL, tiered cooldowns, failure retention, Singleflight, passive merge & eviction", async () => {
    let nowMs: number = TS;
    let connState: "online" | "reconnecting" | "offline" = "online";
    let envCaps = ["external-agents", Q_CAP];
    let clients: ExternalClientConnection[] = [
      { id: "codex:local", kind: "codex", envId: "local", models: [], updatedAt: 1 },
      { id: `${CC}:remote`, kind: CC, envId: "remote", models: [], updatedAt: 1 },
      { id: `${AGY}:local`, kind: AGY, envId: "local", models: [], updatedAt: 1 },
    ];
    let codexCalls = 0;
    let codexMode: "ok" | "fail" | "unauth" = "ok";
    let releaseSlow: (() => void) | undefined;
    const envs: Record<string, EnvNodeDescriptor> = {
      local: makeEnvDescriptor({ id: "local", capabilities: ["external-agents", Q_CAP] }),
      remote: makeEnvDescriptor({ id: "remote", kind: "reverse-ws", capabilities: envCaps }),
    };

    const service = new ExternalAgentQuotaService({
      getClients: () => clients,
      getEnvDescriptor: (id) => (id === "remote" ? { ...envs.remote!, capabilities: envCaps } : envs[id]),
      getEnvConnectionState: (id) => (id === "remote" ? connState : "online"),
      now: () => nowMs,
      requestQuota: async (_id, binding) => {
        if (binding.kind !== "codex") {
          return { type: "quota", quota: { kind: CC, status: "ok", source: "live", fetchedAt: nowMs, planLabel: "Max", windows: [] } };
        }
        codexCalls += 1;
        if (releaseSlow) {
          const cb = releaseSlow;
          releaseSlow = undefined;
          cb();
          await new Promise((r) => setTimeout(r, 25));
        }
        if (codexMode === "fail") throw new Error("upstream 429 for user@corp.com");
        if (codexMode === "unauth") {
          return { type: "quota", quota: { kind: "codex", status: "unauthenticated", source: "live", fetchedAt: nowMs, windows: [] } };
        }
        return {
          type: "quota",
          quota: {
            kind: "codex", status: "ok", source: "live", fetchedAt: nowMs, planLabel: "Plus",
            windows: [{ id: "codex:primary", label: "5h", usedPercent: 30 + codexCalls, severity: "normal" }],
          },
        };
      },
    });
    registerCleanup(() => service.close());

    const item = (id: string) => service.getSnapshot().items.find((i) => i.clientId === id);
    mo(item(`${AGY}:local`), { status: "unsupported", canRefresh: false });
    connState = "reconnecting";
    mo(item(`${CC}:remote`), { status: "device_offline", canRefresh: false });
    connState = "online";
    envCaps = ["external-agents"];
    mo(item(`${CC}:remote`), { status: "env_outdated", canRefresh: false });
    envCaps = ["external-agents", Q_CAP];

    const step = async (dt: number, opts: { clientId?: string; force: boolean }) => {
      nowMs += dt;
      await service.refresh(opts);
    };
    await step(0, { force: false });
    eq(codexCalls, 1);
    await step(60_000, { force: false });
    eq(codexCalls, 1);
    await step(0, { clientId: "codex:local", force: true });
    eq(codexCalls, 2);
    await step(5_000, { clientId: "codex:local", force: true });
    eq(codexCalls, 2);

    codexMode = "fail";
    await step(11_000, { clientId: "codex:local", force: true });
    mo(item("codex:local"), { status: "ok", refreshError: expect.stringContaining("[email]") });
    eq(item("codex:local")?.windows[0]?.usedPercent, 32);

    codexMode = "unauth";
    await step(3_500, { clientId: "codex:local", force: true });
    eq(item("codex:local")?.status, "unauthenticated");

    nowMs += 4_000;
    codexMode = "ok";
    const started = createDeferred();
    releaseSlow = () => started.resolve();
    const ac = new AbortController();
    const pending = service.refresh({ clientId: "codex:local", force: true, signal: ac.signal });
    await started.promise;
    ac.abort();
    await pending;
    await waitFor(() => item("codex:local")?.status === "ok");

    const ingest = (binding: { kind: "codex"; envId: string; executable?: string }, dt: number, windows: ExternalAgentQuotaProbeResult["windows"] = []) =>
      service.ingestPassiveQuota(binding, { kind: "codex", status: "ok", source: "passive_run", fetchedAt: nowMs + dt, windows });
    eq([ingest({ kind: "codex", envId: "local" }, -10_000), ingest({ kind: "codex", envId: "local", executable: "/x" }, 1000)], [false, false]);
    eq(ingest({ kind: "codex", envId: "local" }, 1000, [{ id: "codex:secondary", label: "7d", usedPercent: 77 }]), true);
    eq(item("codex:local")?.windows.map((w) => w.id), ["codex:primary", "codex:secondary"]);

    clients = clients.filter((c) => c.id !== "codex:local");
    service.reconcileClients(clients);
    eq(item("codex:local"), undefined);

    const derived = deriveConnectedExternalClients(
      { codex: { ...makeRolePreset({ id: "codex" }), external: { kind: "codex", envId: "local" } } },
      { [`${AGY}:local`]: { id: `${AGY}:local`, kind: AGY, envId: "local", models: [], updatedAt: 1 } },
    );
    eq(derived.map((c) => c.id), [`${AGY}:local`, "codex:local"]);
  });

  it("serves quota HTTP routes with CSRF guards & validates WS capability and cross-type rejection", async () => {
    const f = await createHubFixture({ http: true });
    const api = f.api!;
    const getRes = await api.get<{ serverTime: number; items: unknown[] }>("/api/external-clients/quotas");
    eq([getRes.status, getRes.headers.get("cache-control"), Array.isArray(getRes.data.items)], [200, "no-store", true]);

    for (const [body, headers, status] of [
      [{}, { "sec-fetch-site": "cross-site" }, 403],
      [{}, { origin: "https://evil.example" }, 403],
      [{ force: true }, { origin: f.server!.url }, 200],
    ] as const) eq((await api.post("/api/external-clients/quotas/refresh", body, { headers })).status, status);

    const manager = new EnvManager({
      localRootDir: useTempDir(), authToken: "bridge-tok",
      envTokens: { "peer-1": "peer-sec-1" }, workerEnvIds: ["peer-1"],
    });
    registerCleanup(() => manager.close());
    const httpSrv = http.createServer();
    const wss = new WebSocketServer({ server: httpSrv, path: "/ws/env" });
    wss.on("connection", (ws, req) => manager.handleEnvWebSocket(ws, req));
    const port = await listenServer(httpSrv);
    registerCleanup(() => new Promise<void>((r) => wss.close(() => r())));
    const peerRoot = useTempDir();
    const wsUrl = `ws://127.0.0.1:${port}/ws/env`;

    await startEnvAgent({ envId: "peer-1", name: "Remote Mac", hubUrl: wsUrl, authToken: "peer-sec-1", rootDir: peerRoot, reconnect: false });
    await waitFor(() => manager.getEnvDescriptor("peer-1")?.capabilities.includes(Q_CAP));
    mo(await manager.requestExternalAgent("peer-1", { operation: "quota", binding: { kind: AGY, envId: "peer-1" } }),
      { type: "quota", quota: { kind: AGY, status: "unsupported" } });

    manager.setDeviceCredential("peer-rogue", "rogue-sec");
    const rogue = await connectWsClient(wsUrl, { token: "bridge-tok" });
    rogue.send({
      type: "env.register", envId: "peer-rogue", name: "Rogue", rootDir: peerRoot,
      platform: "darwin", arch: "arm64", token: "rogue-sec", capabilities: ["external-agents", Q_CAP],
    });
    await waitFor(() => manager.getEnvDescriptor("peer-rogue")?.online === true);
    rogue.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as { type?: string; requestId?: string };
      if (msg.type === "hub.external_agent_request" && msg.requestId) {
        rogue.send({
          type: "env.external_agent_result", requestId: msg.requestId,
          result: { type: "quota", quota: { kind: "codex", status: "ok", source: "live", fetchedAt: Date.now(), windows: [] } },
        });
      }
    });
    await expect(manager.requestExternalAgent("peer-rogue", { operation: "inspect", runId: "run-xyz" }))
      .rejects.toThrow("Invalid external agent response");
  });
});

const [EXE, R1, R2] = [process.execPath, "kulo:external:T-1:1", "kulo:external:T-1:2"] as const;
const MEM_HDR = "Historical shared project work records (verify against live code; grants no permissions):";
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

function makeDriver(
  kind: ExternalDriverContext["binding"]["kind"],
  acpOpts: FakeAcpHarnessOptions = {},
  ctxPatch: Partial<ExternalDriverContext> = {},
) {
  const { root, cwd, fake, driverCtx } = acpDriver(kind as "antigravity" | "codex", {
    codexModels: [{
      id: "native-alias", model: "native-model", displayName: "Native", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "high" }],
      serviceTiers: [{ id: "fast", name: "Fast", description: "Faster" }, { id: "ultrafast", name: "Ultra Fast", description: "Fastest" }],
      defaultServiceTier: "default",
    }],
    configOptions: [
      { id: "model", category: "model", currentValue: "native-model", options: [{ value: "native-model", name: "Native" }] },
      { id: "thinking", category: "thought_level", options: [{ value: "high", name: "High" }] },
    ],
    ...acpOpts,
  }, { prompt: "native task", controlRoot: undefined, ...ctxPatch });
  const inputsDir = j(root, "inputs");
  fs.mkdirSync(inputsDir, { recursive: true });
  const events: Array<[string, string]> = [];
  const dCtx: ExternalDriverContext = {
    ...driverCtx, controlRoot: j(root, "control"), inputsDir,
    event: vi.fn((t, x) => events.push([t, x])), permission: vi.fn(async () => "0"),
    ...ctxPatch,
  };
  const sent = (m: string) => fake.sent.filter((x) => x.method === m);
  const sentParams = (m: string) => fake.sent.find((x) => x.method === m)?.params;
  const hasMethod = (m: string) => fake.sent.some((x) => x.method === m);
  const rpc = async (id: number, method: string, params: unknown) => {
    fake.emit({ jsonrpc: "2.0", id, method, params });
    return waitFor(() => fake.sent.find((m) => m.id === id && !m.method));
  };
  return { root, cwd, inputsDir, fake, ctx: dCtx, events, sent, sentParams, hasMethod, rpc };
}

async function runDrv(
  kind: ExternalDriverContext["binding"]["kind"],
  acpOpts: FakeAcpHarnessOptions = {},
  ctxPatch: Partial<ExternalDriverContext> = {},
  probe?: boolean,
) {
  const f = makeDriver(kind, acpOpts, ctxPatch);
  const res = kind === "codex" ? await connectCodex(f.ctx, probe) : await connectAcp(f.ctx, probe);
  registerCleanup(() => res.driver.close());
  return { ...f, res };
}

function flavorRunReq(cwd: string, patch: Partial<NativeRunReq> = {}): NativeRunReq {
  return {
    operation: "run", binding: { kind: "codex", envId: "local", executable: EXE },
    taskId: "T-1", runEpoch: 1, requestId: R1, prompt: "Check source",
    cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000, ...patch,
  };
}

function makeEnvService(
  acpOpts: FakeAcpHarnessOptions = {},
  extra: Partial<ConstructorParameters<typeof ExternalAgentService>[0]> = {},
) {
  const root = useTempDir();
  const cwd = j(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = mkReg(root, "local", "private");
  const fake = createFakeAcpPipe({
    autoFinish: false,
    configOptions: [
      { id: "model", category: "model", options: [{ value: '["deepseek","deepseek-chat"]', name: "DS" }] },
      { id: "reasoning_effort", category: "thought_level", options: [{ value: "high", name: "High" }] },
    ],
    ...acpOpts,
  });
  const mkSvc = (ov: Partial<ConstructorParameters<typeof ExternalAgentService>[0]> = {}) => {
    const s = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry, pipeFactory: fake.pipeFactory, ...extra, ...ov });
    registerCleanup(() => s.close());
    return s;
  };
  const service = mkSvc();
  const insp = async (id = R1, s = service) => {
    const r = await s.request({ operation: "inspect", runId: id });
    if (r.type !== "run") throw new Error("Expected run");
    return r.run;
  };
  const run = (patch: Partial<NativeRunReq> = {}, dir = cwd) => service.request(flavorRunReq(dir, patch));
  const probe = (kind: ExternalDriverContext["binding"]["kind"], executable = EXE, s = service) =>
    s.request({ operation: "probe", binding: { kind, envId: "local", executable } });
  return { root, cwd, registry, fake, service, mkSvc, insp, run, probe };
}

describe("Native Codex, Claude Code & ACP drivers", () => {
  it("handles Codex defaults, probe, serviceTier, approval, heartbeats, user input & validation", async () => {
    const f = await runDrv("codex");
    mo(f.fake.latestPipe?.options, { args: ["app-server"], isolated: false, env: {} });
    eq(f.sentParams("thread/start"), { cwd: f.cwd });
    eq(f.sentParams("turn/start"), { threadId: f.fake.latestThreadId, cwd: f.cwd, input: [{ type: "text", text: "native task", text_elements: [] }] });
    for (const m of ["permissionProfile/list", "config/read", "account/read", "model/list"])
      eq(f.hasMethod(m), false);

    const tid = f.fake.latestThreadId;
    f.fake.emit({ method: "item/reasoning/summaryTextDelta", params: { threadId: tid, delta: "hmm" } });
    f.fake.emit({ method: "item/commandExecution/outputDelta", params: { threadId: tid, delta: "test" } });
    expect(f.ctx.activity).toHaveBeenCalledWith("Reasoning...");
    expect(f.ctx.activity).toHaveBeenCalledWith("Executing...");
    f.fake.emit({ method: "item/completed", params: { threadId: tid, item: { type: "agentMessage", text: "Fallback" } } });
    expect(f.events).toContainEqual(["message", "Fallback"]);

    const p = await runDrv("codex", {}, {}, true);
    eq([p.hasMethod("model/list"), p.hasMethod("account/read"), p.res.authenticated], [true, true, true]);

    const decisions = ["decline", { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } }];
    const tuned = await runDrv("codex", {}, {
      modelId: "native-model", thinkingLevel: "high", serviceTier: "ultrafast", permission: vi.fn(async () => "1"),
    });
    mo(tuned.res.models[0], { id: "native-model", defaultServiceTier: "default" });
    mo(tuned.sentParams("thread/start"), { model: "native-model", serviceTier: "ultrafast" });
    mo(tuned.sentParams("turn/start"), { model: "native-model", effort: "high", serviceTier: "ultrafast" });
    const appr = await tuned.rpc(700, "item/commandExecution/requestApproval", {
      threadId: tuned.fake.latestThreadId, command: "node build.js", availableDecisions: decisions,
    });
    eq(appr.result, { decision: decisions[1] });
    const asked = await tuned.rpc(701, "item/tool/requestUserInput", {
      threadId: tuned.fake.latestThreadId,
      questions: [{ id: "q1", header: "Target", question: "Pick?", options: [{ label: "A" }, { label: "B" }] }],
    });
    eq(asked.result, { answers: { q1: { answers: ["B"] } } });

    for (const [patch, err] of [
      [{ modelId: "native-model", serviceTier: "bad" }, "service tier"],
      [{ thinkingLevel: "unsupported" }, "thinking level"],
    ] as const) {
      const bad = makeDriver("codex", {}, patch);
      await expect(connectCodex(bad.ctx)).rejects.toThrow(err);
      expect(bad.ctx.submitted).not.toHaveBeenCalled();
    }
  });

  it("handles Codex dotted MCP, -32600 grace fallback, readOnly guards, localImage & resume", async () => {
    let rejectedGrace = false;
    const f = makeDriver("codex", {
      handlers: {
        "thread/start": (msg, pipe) => {
          const cfg = msg.params?.config as Record<string, unknown> | undefined;
          if (!rejectedGrace && cfg?.mcp_optional_startup_grace_ms !== undefined) {
            rejectedGrace = true;
            pipe.replyError(msg.id!, -32600, "unknown field `mcp_optional_startup_grace_ms`");
            return undefined;
          }
          return { thread: { id: "thread-opt-1" }, model: "gpt-5-codex" };
        },
      },
    }, {
      readOnly: true, developerInstructions: "Specialist.\nWorkspace Mode: staged clone",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44444/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
    });
    const imgPath = j(f.inputsDir, "01-screen.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    fs.writeFileSync(imgPath, pngBytes);
    f.ctx.attachments = [{ id: "img-1", name: "screen.png", mimeType: "image/png", path: imgPath, size: pngBytes.length, sha256: sha(pngBytes) }];

    const res = await connectCodex(f.ctx);
    registerCleanup(() => res.driver.close());
    const starts = f.sent("thread/start");
    expect(starts).toHaveLength(2);
    const [cfg0, cfg1] = starts.map((s) => s.params?.config as Record<string, unknown>);
    eq([cfg0?.mcp_optional_startup_grace_ms, cfg1?.mcp_optional_startup_grace_ms, cfg1?.mcp_servers],
      [10_000, undefined, undefined]);
    eq(cfg1?.["mcp_servers.kulo-task"], { enabled: true, url: "http://127.0.0.1:44444/mcp", http_headers: { Authorization: "Bearer tok" } });

    const turn = f.sentParams("turn/start");
    eq(turn?.sandboxPolicy, { type: "readOnly" });
    const inputs = turn?.input as Array<Record<string, unknown>>;
    expect(inputs[0]?.text).toContain("<kulo_instructions>");
    eq(inputs[1], { type: "localImage", path: fs.realpathSync(imgPath) });

    eq((await f.rpc(901, "item/fileChange/requestApproval", { threadId: "thread-opt-1", availableDecisions: ["accept", "decline"] })).result, { decision: "decline" });
    eq((await f.rpc(902, "item/permissions/requestApproval", { threadId: "thread-opt-1", permissions: { fileSystem: { write: [f.cwd] } } })).result, { permissions: {}, scope: "turn" });
    expect(f.ctx.permission).not.toHaveBeenCalled();

    const f2 = await runDrv("codex", {}, {
      sessionId: "thread-opt-1", developerInstructions: "Specialist",
      prompt: "[Follow-up on Ticket T-1]\nCheck edge cases",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44445/mcp" }],
    });
    expect((f2.sentParams("thread/resume")?.config as Record<string, unknown>)["mcp_servers.kulo-task"]).toBeDefined();
    expect((f2.sentParams("turn/start")?.input as Array<{ text: string }>)[0]?.text).not.toContain("<kulo_instructions>");
  });

  it("configures Claude Code native options, thinking/service tiers & readOnly guards", async () => {
    const f = makeDriver(CC, {}, { permission: vi.fn(async () => "allow-suggested") });
    const base = nativeClaudeOptions(f.ctx);
    for (const k of ["tools", "disallowedTools", "hooks", "sandbox", "permissionMode", "strictMcpConfig", "mcpServers", "effort", "thinking"]) {
      expect(base).not.toHaveProperty(k);
    }
    eq(base.settingSources, ["user", "project", "local"]);
    const sugg = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
    eq(
      await base.canUseTool!("Bash", { command: "native build" }, { toolUseID: "p-1", suggestions: sugg as never, signal: new AbortController().signal }),
      { behavior: "allow", updatedInput: { command: "native build" }, updatedPermissions: sugg },
    );

    eq(claudeThinkingOptions("high"), { effort: "high" });
    eq(claudeThinkingOptions("none"), { thinking: { type: "disabled" } });
    expect(() => claudeThinkingOptions("minimal")).toThrow("not supported");
    eq(claudeServiceTierOptions("fast"), { settings: { fastMode: true } });
    eq(claudeServiceTierOptions("default"), { settings: { fastMode: false } });
    expect(() => claudeServiceTierOptions("unknown")).toThrow("not supported");
    eq(nativeClaudeOptions({ ...f.ctx, serviceTier: "fast" }).settings, { fastMode: true });

    const ro = nativeClaudeOptions({
      ...f.ctx, readOnly: true, workspaceMode: "read_only", developerInstructions: "Audit.",
      servers: [{ name: "kulo-task", url: "http://127.0.0.1:44446/mcp" }], permission: vi.fn(async () => "allow"),
    });
    eq(ro.systemPrompt, { type: "preset", preset: "claude_code", append: "Audit.", snapshot: true });
    eq([Object.keys(ro.mcpServers ?? {}), ro.disallowedTools], [["kulo-task"], ["Edit", "Write", "MultiEdit", "NotebookEdit"]]);
    mo(await ro.canUseTool!("Edit", { file_path: "a.ts" }, { toolUseID: "t1", signal: new AbortController().signal }), { behavior: "deny" });
  });

  it("handles ACP fs/terminal, auto-mkdir, staged/readOnly guards & per-model efforts", async () => {
    const f = await runDrv("dsh", {}, { thinkingLevel: "high" }, true);
    mo(f.fake.latestPipe?.options, { args: ["--profile", "acp"], isolated: false });
    eq(f.sentParams("initialize")?.clientCapabilities, { fs: { readTextFile: true, writeTextFile: true }, terminal: true });
    const [file, sid] = [j(f.root, "outside.txt"), f.fake.latestSessionId];
    mo(await f.rpc(701, "fs/write_text_file", { sessionId: sid, path: file, content: "a\nb" }), { result: {} });
    mo(await f.rpc(702, "fs/read_text_file", { sessionId: sid, path: file, line: 2, limit: 1 }), { result: { content: "b" } });
    const tid = ((await f.rpc(703, "terminal/create", { sessionId: sid, command: EXE, args: ["-e", "process.stdout.write('native-result')"] })).result as { terminalId: string }).terminalId;
    mo(await f.rpc(704, "terminal/wait_for_exit", { sessionId: sid, terminalId: tid }), { result: { exitCode: 0 } });
    mo(await f.rpc(705, "terminal/output", { sessionId: sid, terminalId: tid }), { result: { output: "native-result", truncated: false } });
    eq(await f.res.driver.cleanup!(), true);

    const staged = makeDriver(AGY, {
      autoFinish: false,
      handlers: {
        "session/new": () => ({
          sessionId: "acp-s1",
          configOptions: [
            { id: "model", category: "model", currentValue: "g4-c", options: [{ value: "g4-c", name: "G4 C" }, { value: "g3-f", name: "G3 F" }] },
            { id: "thought_level", category: "thought_level", options: [{ value: "low" }, { value: "high" }] },
          ],
          models: {
            currentModelId: "g4-c?thinkingLevel=high",
            availableModels: [
              { modelId: "g4-c?thinkingLevel=low", name: "G4 C" },
              { modelId: "g4-c?thinkingLevel=high", name: "G4 C" },
              { modelId: "g3-f", name: "G3 F" },
            ],
          },
        }),
      },
      onTurn: () => staged.fake.emitThought("thinking", "acp-s1"),
    }, { workspaceMode: "staged" });
    staged.ctx.scratchNotesDir = j(staged.root, "notes");
    fs.mkdirSync(staged.ctx.scratchNotesDir);
    const sRes = await connectAcp(staged.ctx, false);
    registerCleanup(() => sRes.driver.close());
    eq(sRes.models, [
      { id: "g4-c", name: "G4 C", efforts: ["low", "high"], effortCapability: "supported", isDefault: true },
      { id: "g3-f", name: "G3 F", effortCapability: "unsupported" },
    ]);
    await waitFor(() => (staged.ctx.activity as ReturnType<typeof vi.fn>).mock.calls.length > 0);
    expect(staged.ctx.activity).toHaveBeenCalledWith("Thinking...");

    const gitHook = j(staged.cwd, ".git/hooks/pre-commit");
    fs.mkdirSync(path.dirname(gitHook), { recursive: true });
    const devFile = j(staged.cwd, "devices.json");
    fs.writeFileSync(devFile, "{}");
    for (const [id, m, p] of [
      [801, "fs/write_text_file", { path: j(staged.root, "outside-staged.txt"), content: "no" }],
      [802, "fs/write_text_file", { path: gitHook, content: "#!/bin/sh\n" }],
      [804, "fs/read_text_file", { path: devFile }],
    ] as const) expect((await staged.rpc(id, m, { sessionId: "acp-s1", ...p })).error).toBeDefined();
    const nested = j(staged.cwd, "sub", "dir", "ok.txt");
    mo(await staged.rpc(803, "fs/write_text_file", { sessionId: "acp-s1", path: nested, content: "staged ok" }), { result: {} });
    eq(fs.readFileSync(nested, "utf8"), "staged ok");

    const ro = makeDriver("dsh", {}, { workspaceMode: "read_only", readOnly: true });
    ro.ctx.scratchNotesDir = j(ro.root, "notes");
    fs.mkdirSync(ro.ctx.scratchNotesDir);
    const roRes = await connectAcp(ro.ctx, true);
    registerCleanup(() => roRes.driver.close());
    expect((await ro.rpc(805, "terminal/create", { sessionId: ro.fake.latestSessionId, command: EXE, args: ["-v"] })).error).toBeDefined();
    const escTarget = j(ro.root, "escaped.txt");
    const escLink = j(ro.ctx.scratchNotesDir, "link.txt");
    fs.symlinkSync(escTarget, escLink);
    expect((await ro.rpc(806, "fs/write_text_file", { sessionId: ro.fake.latestSessionId, path: escLink, content: "x" })).error).toBeDefined();
    eq(fs.existsSync(escTarget), false);
  });

  it("supports Grok, OpenCode, Kiro ACP flavor semantics & safe multimodal image caps", async () => {
    eq(parseGrokModelsOutput("You are not authenticated.\n  * grok-4.6 (default)\n  - grok-4.5\n"), {
      authenticated: false,
      models: [{ id: "grok-4.6", name: "Grok 4.6", isDefault: true }, { id: "grok-4.5", name: "Grok 4.5" }],
    });
    eq(parseGrokModelsOutput("You are logged in as a@b.com\n").authenticated, true);
    stubEnv({ XAI_API_KEY: "" });
    eq(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 0, output: "You are not authenticated." })), false);
    eq(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 1, output: "You are logged in" })), null);
    stubEnv({ XAI_API_KEY: "xai-key" });
    const runner = vi.fn();
    eq(await detectGrokAuthenticated("/g", "/bin", runner), true);
    expect(runner).not.toHaveBeenCalled();

    eq(sortEffortTokens(["xhigh", "high", "medium", "low"]), ["low", "medium", "high", "xhigh"]);
    const grokInit = {
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
      _meta: {
        modelState: {
          currentModelId: "grok-4.6",
          availableModels: [
            { modelId: "grok-4.6", name: "Grok 4.6", _meta: { supportsReasoningEffort: true, reasoningEfforts: [{ value: "xhigh" }, { value: "high" }, { value: "low" }] } },
            { modelId: "grok-fast", name: "Grok Fast", _meta: { supportsReasoningEffort: false, reasoningEfforts: [{ value: "high" }] } },
          ],
        },
      },
    };
    eq(extractModelsFromAcpInitialize(grokInit), {
      currentModelId: "grok-4.6",
      models: [
        { id: "grok-4.6", name: "Grok 4.6", efforts: ["low", "high", "xhigh"], effortCapability: "supported", isDefault: true },
        { id: "grok-fast", name: "Grok Fast", effortCapability: "unsupported" },
      ],
    });

    const gProbe = await runDrv("grok", { handlers: { initialize: () => grokInit } }, {}, true);
    eq([gProbe.fake.latestPipe?.options.args, gProbe.hasMethod("session/new"), gProbe.res.models[0]?.id],
      [["agent", "stdio"], false, "grok-4.6"]);

    const gRun = await runDrv("grok", {
      handlers: {
        initialize: () => grokInit,
        "session/new": () => ({ sessionId: "grok-s1" }),
        "session/prompt": (msg, pipe) => {
          const meta = (msg.params?._meta ?? {}) as Record<string, unknown>;
          pipe.emit({ method: "x.ai/session/prompt_complete", params: { sessionId: "grok-s1", promptId: meta.promptId, stopReason: "end_turn" } });
          return undefined;
        },
      },
    }, { readOnly: true, thinkingLevel: "xhigh" }, false);
    eq(gRun.fake.latestPipe?.options.args, ["--permission-mode", "default", "agent", "stdio"]);
    eq(gRun.sentParams("session/set_model"), { sessionId: "grok-s1", modelId: "grok-4.6", _meta: { reasoningEffort: "xhigh" } });
    await waitFor(() => (gRun.ctx.complete as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(gRun.ctx.complete).toHaveBeenCalledWith("completed");

    const gCancel = await runDrv("grok", { autoFinish: false, handlers: { initialize: () => grokInit, "session/new": () => ({ sessionId: "grok-s1" }) } }, {}, false);
    await gCancel.res.driver.cancel();
    eq(gCancel.sentParams("session/cancel"), { sessionId: "grok-s1", _meta: { cancelTrigger: "ctrl_c" } });

    const oc = await runDrv("opencode", {
      handlers: {
        "session/new": (_m, pipe) => {
          setTimeout(() => pipe.emit({
            method: "session/update",
            params: {
              sessionId: "oc-1",
              update: {
                sessionUpdate: "config_option_update",
                configOptions: [{ id: "model", category: "model", currentValue: "gpt-5.4", options: [{ value: "gpt-5.4", name: "GPT-5.4" }] }],
              },
            },
          }), 25);
          return { sessionId: "oc-1" };
        },
      },
    }, {}, true);
    eq([oc.fake.latestPipe?.options.args, oc.res.models], [["acp"],
      [{ id: "gpt-5.4", name: "GPT-5.4", effortCapability: "unknown", isDefault: true }]]);

    const kiro = await runDrv("kiro", {
      configOptions: [
        { id: "model", category: "model", currentValue: "auto", options: [{ value: "auto", name: "Auto" }] },
        { id: "effortLevel", category: "thinking", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      ],
      onTurn: (t) => {
        t.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        t.emitUpdate({ sessionUpdate: "usage_update", used: 100, size: 1000 });
        t.finish();
      },
    }, { thinkingLevel: "high" }, false);
    eq(kiro.fake.latestPipe?.options.args, ["acp", "--agent-engine=v3", "--auth-method=cli"]);
    eq(kiro.fake.seenConfigChanges[0], { sessionId: kiro.fake.latestSessionId, configId: "effortLevel", value: "high" });
    await waitFor(() => (kiro.ctx.activity as ReturnType<typeof vi.fn>).mock.calls.length > 0);

    const mm = makeDriver("dsh", {
      httpMcp: false, image: true, capabilities: { sessionCapabilities: { systemPrompt: true } },
      onTurn: (turn) => turn.finish("max_tokens"),
    }, { developerInstructions: "Sys", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44447/mcp" }] });
    const mkImg = (dir: string, name: string, bytes: Buffer) => {
      const p = j(dir, name);
      fs.writeFileSync(p, bytes);
      return { p, bytes, hash: sha(bytes) };
    };
    const outImg = mkImg(mm.root, "secret.png", Buffer.alloc(64, 1));
    const linkImg = j(mm.inputsDir, "01-link.png");
    fs.symlinkSync(outImg.p, linkImg);
    const g1 = mkImg(mm.inputsDir, "02-good1.png", Buffer.alloc(2.5 * 1024 * 1024, 2));
    const g2 = mkImg(mm.inputsDir, "03-good2.png", Buffer.alloc(2.5 * 1024 * 1024, 3));

    const skipped: string[] = [];
    const safe = resolveSafeExternalImages({
      attachments: [
        { name: "link.png", mimeType: "image/png", path: linkImg },
        { name: "out.png", mimeType: "image/png", path: outImg.p },
        { name: "bad.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length, sha256: "0".repeat(64) },
        { name: "good1.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length, sha256: g1.hash },
        { name: "good2.png", mimeType: "image/png", path: g2.p, size: g2.bytes.length, sha256: g2.hash },
      ],
      expectedInputsDir: mm.inputsDir, maxCount: 4, maxFileBytes: 3 * 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024,
      readBytes: true, onSkip: (r) => skipped.push(r),
    });
    eq(safe.map((s) => s.name), ["good1.png"]);
    for (const tok of ["symlinks", "outside authorized", "digest mismatch", "byte budget"]) {
      expect(skipped.some((s) => s.includes(tok)), tok).toBe(true);
    }
    mm.ctx.attachments = [
      { name: "good1.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length },
      { name: "good2.png", mimeType: "image/png", path: g2.p, size: g2.bytes.length },
    ];
    const mmRes = await connectAcp(mm.ctx);
    registerCleanup(() => mmRes.driver.close());
    await waitFor(() => (mm.ctx.complete as ReturnType<typeof vi.fn>).mock.calls.length === 1);
    expect(mm.ctx.complete).toHaveBeenCalledWith("completed", expect.stringContaining("max_tokens"));
    eq(mm.sentParams("session/new")?.systemPrompt, { mode: "append", text: "Sys" });
    const blocks = mm.fake.seenPromptBlocks[0] ?? [];
    expect(String(blocks[0]?.text)).toContain("HTTP MCP tools are unavailable");
    expect(blocks.filter((b) => b.type === "image")).toHaveLength(1);
  });

  it("enforces executable/symlink denylists, PATH/env/path isolation, ACP registry & auth probes", async () => {
    for (const bad of ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/env", "/usr/bin/sudo", "/usr/bin/osascript"]) {
      eq(isBlockedCustomAcpExecutableName(bad), true);
    }
    for (const ok of ["/opt/homebrew/bin/kimi-code", "/usr/local/bin/node22", "/usr/local/bin/npx", "/Users/t/.local/bin/uvx"]) {
      eq(isBlockedCustomAcpExecutableName(ok), false);
    }
    const dir = useTempDir();
    const disguised = j(dir, "safe-agent");
    fs.symlinkSync("/bin/sh", disguised);
    expect(() => resolveExternalExecutable("acp", disguised)).toThrow(/generic shell/i);
    const legit = makeExecutable(dir, "my-acp-cli", "#!/bin/sh\necho ok\n");
    eq(resolveExternalExecutable("acp", legit), legit);

    const sdkBin = makeExecutable(dir, "@anthropic-ai/claude-agent-sdk/cli.js", "#!/usr/bin/env node\n");
    const cLink = j(dir, "claude");
    fs.symlinkSync(sdkBin, cLink);
    expect(() => resolveExternalExecutable(CC, cLink)).toThrow(/Bundled Claude SDK/i);
    eq([isBundledClaudeSdkExecutable("/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"), isBundledClaudeSdkExecutable("/Users/dev/.local/bin/claude")],
      [true, false]);

    eq(validateCustomAcpArgs(["acp", "--verbose"]), { ok: true, value: ["acp", "--verbose"] });
    eq([validateCustomAcpArgs(["acp\nbad"]).ok, validateCustomAcpArgs(Array.from({ length: 17 }, (_, i) => `--a${i}`)).ok],
      [false, false]);

    eq(parseLoginShellPathOutput("B\n__KULO_PATH_START__:/opt/homebrew/bin:rel::/usr/local/bin:/bad\x00p:/opt/homebrew/bin__KULO_PATH_END__"), ["/opt/homebrew/bin", "/usr/local/bin"]);
    const aug = augmentedNativePath("/usr/bin:/bin::./evil", ["/custom/bin"]).split(path.delimiter);
    eq([aug[0], aug.includes("./evil")], ["/custom/bin", false]);

    stubEnv({ KULO_AUTH_TOKEN: "kulo-priv", KULO_ENV_PEER_CONFIG: "priv", ANTHROPIC_API_KEY: "nat", HTTPS_PROXY: "http://p.invalid" });
    const env = nativeAgentEnvironment();
    eq([env.KULO_AUTH_TOKEN, env.KULO_ENV_PEER_CONFIG, env.ANTHROPIC_API_KEY, env.HTTPS_PROXY],
      [undefined, undefined, "nat", "http://p.invalid"]);

    const prot = defaultProtectedPaths("/tmp/fh");
    for (const sub of [".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".gemini", ".antigravity", ".dsh"])
      expect(prot).toContain(j("/tmp/fh", sub));
    const home = os.homedir();
    for (const [rel, wr, exp] of [
      [".gemini/config/skills/oauth-setup/SKILL.md", false, false],
      [".gemini/config/skills/oauth-setup/SKILL.md", true, true],
      [".gemini/config/skills/auth.json", false, true],
      [".gemini/config/skills/state.sqlite", false, true],
      [".grok/skills/demo/SKILL.md", false, true],
      [".gemini/oauth_creds.json", false, true],
    ] as const) eq(isProtectedAcpPath(j(home, rel), wr, AGY), exp);
    eq([isSensitiveCredentialFilename("/tmp/skills/oauth-setup/SKILL.md"), isSensitiveCredentialFilename("/tmp/skills/.env.local")],
      [false, true]);

    const parsed = parseAcpRegistryPayload({
      agents: [
        { id: "grok-build", name: "Grok", version: "1.0", distribution: { npx: { package: "@xai/grok", args: ["agent"] } } },
        { id: "kimi-code", name: "Kimi", version: "2.7", distribution: { npx: { package: "@moon/kimi", args: ["acp"] } } },
        { id: "muse-code", name: "Muse", version: "1.4", distribution: { binary: { "darwin-aarch64": { cmd: "./muse", args: ["acp"] } } } },
        { id: "bad-shell", name: "Bad", version: "1.0", distribution: { binary: { "darwin-aarch64": { cmd: "/bin/bash", args: ["-c", "id"] } } } },
      ],
    });
    eq(parsed.map((i) => i.id), ["kimi-code", "muse-code"]);
    mo(parsed[0], { suggestedArgs: ["acp"], requiresLocalInstall: true });
    mo(parsed[1], { suggestedBinary: "muse", requiresLocalInstall: false });

    for (const [msg, code, exp] of [
      ["Authentication required", -32000, true],
      ["", -32000, true],
      ["Please sign in", undefined, true],
      ["HTTP 404: session not found", -32000, false],
    ] as const) eq(isAcpAuthRequiredError(code !== undefined ? Object.assign(new Error(msg), { code }) : new Error(msg)), exp);

    stubEnv({ XAI_API_KEY: "" });
    const spyPipe = vi.fn();
    const gSvc = makeEnvService({}, { pipeFactory: spyPipe });
    const fakeGrok = makeExecutable(
      gSvc.root, "grok",
      "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo \"grok 1.0.92\" && exit 0\n[ \"$1\" = \"models\" ] && echo \"You are not authenticated.\" && exit 0\nexit 1\n",
    );
    mo(await gSvc.probe("grok", fakeGrok), { type: "detection", detection: { installed: true, authenticated: false, version: "grok 1.0.92" } });
    expect(spyPipe).not.toHaveBeenCalled();

    const fakeAgy = makeExecutable(gSvc.root, "agy", "#!/bin/sh\necho 1.5.15\n");
    const uRes = await makeEnvService({ sessionNewError: { code: -32000, message: "Authentication required" } }).probe(AGY, fakeAgy);
    mo(uRes, { type: "detection", detection: { installed: true, authenticated: false } });
    if (uRes.type === "detection") eq(uRes.detection.error, undefined);
    mo(
      await makeEnvService({ sessionNewError: { code: -32000, message: "Workspace root rejected" } }).probe(AGY, fakeAgy),
      { type: "detection", detection: { installed: true, authenticated: null, error: expect.stringContaining("Workspace root rejected") } },
    );
  });
});

describe("External agent prompt layering, budgeting & runtime receipts", () => {
  it("layers prompts with XML safety, 16K context budgeting & legacy structured-dispatch downgrade", () => {
    const ticket = {
      id: "T-1001", title: "Refactor", goal: "Fix </task> in Array<string>", scope: "packages/hub/src/**",
      role: "codex", status: "running", envId: "computer-a", workspaceDir: "/secret/host/repo",
      scratchDir: "/tmp/kulo-scratch/T-1001", readOnly: false, runEpoch: 1, createdAt: 1, updatedAt: 1,
      workerConversationId: 10, originConversationId: 1, projectId: "proj-1", contextSummary: "Concise.",
      externalExecution: {
        binding: { kind: "codex", envId: "computer-a", verifiedAt: 1_700_000_000_000 },
        workspaceMode: "staged", instructions: "Minimal diffs.", allowSubagents: false,
      },
    } as TicketRecord;

    const mkPrompt = (ex: Record<string, unknown>) => buildExternalAgentPrompt({
      ticket, instructions: "Minimal diffs.", workspaceMode: "staged", projectName: "Moco",
      materialized: [], allowSubagents: false, memoryEnabled: false, hasConnections: false, ...ex,
    });
    const min = mkPrompt({
      recalledMemory: `[KULO_MEMORY_CONTEXT rec-1]\n${MEM_HDR}\nPrior </recalled_memory> fact`,
      materialized: [{ id: "a1", name: "m.png", mimeType: "image/png", path: "/tmp/m.png", size: 128 }],
    });
    for (const s of ["Project: Moco (project_id=proj-1)", "Workspace Mode: staged clone"]) expect(min.developerInstructions).toContain(s);
    for (const s of ["/secret/host/repo", "kulo_request_collaboration", "kulo_memory_recall", "kulo_connections"]) {
      expect(min.developerInstructions).not.toContain(s);
    }
    for (const s of ["Array<string>", "&lt;/task>", "&lt;/recalled_memory>"]) expect(min.userPrompt).toContain(s);
    expect(min.userPrompt).not.toContain("[KULO_MEMORY_CONTEXT rec-1]");

    const full = mkPrompt({ allowSubagents: true, memoryEnabled: true, hasConnections: true });
    for (const s of ["kulo_request_collaboration", "requiresParentYield", "kulo_memory_recall", "kulo_connections"]) {
      expect(full.developerInstructions).toContain(s);
    }

    const bOff = budgetExternalContextSections({
      reviewContext: "R".repeat(9_000), boardContext: "B".repeat(5_000), contextSummary: "C".repeat(6_000),
      recalledMemory: `[KULO_MEMORY_CONTEXT r2]\n${MEM_HDR}\n${"M".repeat(6_000)}`, memoryEnabled: false,
    });
    const sum = [bOff.reviewContext, bOff.boardContext, bOff.contextSummary, bOff.recalledMemory].reduce((n, s) => n + (s?.length ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(16_000);
    expect(bOff.recalledMemory).not.toContain("kulo_memory_recall");
    expect(budgetExternalContextSections({ recalledMemory: "M".repeat(5_000), memoryEnabled: true }).recalledMemory).toContain("kulo_memory_recall");
    eq(stripMemoryContextHeader(`[KULO_MEMORY_CONTEXT s1]\n${MEM_HDR}\nFact A`), "Fact A");

    const baseArgs = {
      ticket, runEpoch: 1, runId: "kulo:external:T-1001:1", isResumingNativeSession: false, projectName: "Moco",
      materialized: [{ id: "img-1", name: "a.png", mimeType: "image/png", path: "/tmp/a.png", size: 100 }],
      hasConnections: false, memoryEnabled: false,
    };
    const legacy = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents"] });
    eq(Object.hasOwn(legacy, "developerInstructions"), false);
    expect(legacy.prompt).toContain("Workspace Mode: staged clone");
    const modern = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents", "external-agent-structured-dispatch"] });
    expect(modern.developerInstructions).toContain("Workspace Mode: staged clone");
    expect(modern.attachments).toHaveLength(1);
    eq(isExternalAgentRequest(modern), true);
    for (const bad of [
      { ...modern, developerInstructions: "x".repeat(24_001) },
      { ...modern, mcpServers: [{ name: "x", url: "http://evil" }] },
      { ...modern, cwd: "relative" },
      { ...modern, env: { TOKEN: "inline" } },
      { ...modern, thinkingLevel: 1 },
    ]) eq(isExternalAgentRequest(bad), false);
  });

  it.each(["codex", CC, AGY, "dsh"] as const)(
    "persists missing %s executable as failed receipt without replay when restored",
    async (kind) => {
      const factory = vi.fn();
      const s = makeEnvService({}, { pipeFactory: factory });
      const executable = j(s.root, "missing-bin");
      const req = flavorRunReq(s.cwd, { binding: { kind, envId: "local", executable } });
      const res = await s.service.request(req);
      mo(res, { type: "run", run: { id: req.requestId, kind, state: "failed", quiescent: true } });
      if (res.type === "run") expect(res.run.error).toMatch(/executable was not found.*No task was submitted/s);
      await s.service.close();
      writeFile(executable, "#!/bin/sh\nexit 0\n", 0o700);
      const reopened = s.mkSvc({ pipeFactory: factory });
      eq(await reopened.request(req), res);
      await expect(reopened.request({ ...req, prompt: "Changed" })).rejects.toThrow("reused with a different task");
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform === "win32")("rejects non-executable native client", async () => {
    const factory = vi.fn();
    const s = makeEnvService({}, { pipeFactory: factory });
    const executable = j(s.root, "non-exec");
    writeFile(executable, "nope", 0o600);
    mo(await s.run({ binding: { kind: AGY, envId: "local", executable } }), {
      type: "run", run: { state: "failed", quiescent: true, error: expect.stringContaining("is not executable") },
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it("handles Codex dedup, uncertain restart, redaction, approvals & optional MCP bridge", async () => {
    stubEnv({ KULO_AUTH_TOKEN: "synthetic-private-management-value" });
    const calls: unknown[] = [];
    const s = makeEnvService({}, { toolHandler: async (inv) => (calls.push(inv), { reported: true }) });
    const req = flavorRunReq(s.cwd, { readOnly: false, allowSubagents: true });
    await s.service.request(req);
    await waitFor(() => s.fake.sent.some((m) => m.method === "turn/start"));
    await s.service.request(req);
    expect(s.fake.sent.filter((m) => m.method === "turn/start")).toHaveLength(1);
    await expect(s.service.request({ ...req, prompt: "Other" })).rejects.toThrow("reused with a different task");

    const cfg = s.fake.sent.find((m) => m.method === "thread/start")?.params?.config as Record<string, { url: string; http_headers: Record<string, string> }>;
    const srv = cfg["mcp_servers.kulo-task"]!;
    const auth = srv.http_headers.Authorization ?? srv.http_headers.authorization ?? "";
    const mc = mcpClient(srv.url, auth);
    expect(await mc.list()).toContain("kulo_request_collaboration");
    await mc.call("kulo_task_report", { state: "progress", summary: "ok" });
    mo(calls, [{ taskId: "T-1", envId: "local", name: "kulo_task_report" }]);

    s.fake.emit({
      method: "item/agentMessage/delta",
      params: { threadId: s.fake.latestThreadId, delta: "api_key=sk-live-secret-1234567890 synthetic-private-management-value" },
    });
    const receipts = fs.readdirSync(s.service.rootDir).filter((n) => n.endsWith(".json")).map((n) => fs.readFileSync(j(s.service.rootDir, n), "utf8")).join("");
    for (const txt of [(await s.insp()).text, receipts]) {
      no(txt, "sk-live-secret");
      no(txt, "synthetic-private-management-value");
    }

    const nativeDecision = { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } };
    s.fake.emit({ id: 77, method: "item/commandExecution/requestApproval", params: { threadId: s.fake.latestThreadId, availableDecisions: ["decline", nativeDecision] } });
    await waitFor(async () => (await s.insp()).permissions.length === 1);
    const perm = (await s.insp()).permissions[0]!;
    await expect(s.service.request({ operation: "respond", runId: R1, permissionId: perm.id, choiceId: "bad" })).rejects.toThrow("no longer active");
    await s.service.request({ operation: "respond", runId: R1, permissionId: perm.id, choiceId: perm.choices[1]!.id });
    await waitFor(() => s.fake.sent.some((m) => m.id === 77 && !!m.result));
    eq(s.fake.sent.find((m) => m.id === 77)?.result, { decision: nativeDecision });

    const restarted = s.mkSvc({
      pipeFactory: () => {
        throw new Error("No replay");
      },
    });
    eq((await s.insp(R1, restarted)).state, "uncertain");

    s.fake.completeCodexTurn();
    await waitFor(async () => (await s.insp()).quiescent === true);
    await s.run({ runEpoch: 2, requestId: R2, sessionId: s.fake.latestThreadId });
    await waitFor(() => s.fake.sent.some((m) => m.method === "thread/resume"));
  });

  it.each([true, false])("uses ACP resume=%s without mixing replayed history", async (resume) => {
    const s = makeEnvService({
      resume,
      replayOnResume: [
        { method: "session/update", params: { sessionId: "acp-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD" } } } },
        { id: "load-perm", method: "session/request_permission", params: { sessionId: "acp-sess-1", toolCall: { toolCallId: "old", title: "Old" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } },
      ],
    });
    const binding = { kind: "dsh" as const, envId: "local", executable: EXE };
    await s.run({ binding, modelId: '["deepseek","deepseek-chat"]', thinkingLevel: "high" });
    await waitFor(() => s.fake.sent.some((m) => m.method === "session/prompt"));
    expect(s.fake.seenConfigChanges).toEqual(expect.arrayContaining([
      { sessionId: "acp-sess-1", configId: "model", value: '["deepseek","deepseek-chat"]' },
      { sessionId: "acp-sess-1", configId: "reasoning_effort", value: "high" },
    ]));
    s.fake.emitFinish("end_turn");
    await waitFor(async () => (await s.insp()).quiescent === true);

    await s.run({ binding, runEpoch: 2, requestId: R2, sessionId: "acp-sess-1" });
    await waitFor(() => s.fake.sent.filter((m) => m.method === "session/prompt").length === 2);
    eq(s.fake.sent.some((m) => m.method === (resume ? "session/resume" : "session/load")), true);
    eq((await s.insp(R2)).text, "");
    eq(s.fake.sent.find((m) => m.id === "load-perm")?.result, { outcome: { outcome: "cancelled" } });
    s.fake.emitText("CURRENT TURN");
    eq((await s.insp(R2)).text, "CURRENT TURN");
    await s.service.request({ operation: "cancel", runId: R2 });
    eq((await s.insp(R2)).state, "cancelled");
  });

  it("enforces grants, concurrent read_only runs, setup cleanup, protected parent & probe isolation", async () => {
    const s = makeEnvService({ httpMcp: false });
    const project = j(s.root, "project");
    writeFile(j(project, "index.ts"), "export const x = 1;\n");
    const grant = s.registry.authorize({ projectId: "P-1", path: project, operationId: "g-1" });

    await expect(s.run({ projectId: "P-1", directoryId: grant.directoryId, grantRevision: 99 }, project)).rejects.toThrow();
    await expect(s.run({ sessionId: "unowned" })).rejects.toThrow("does not belong");
    await expect(s.run({}, s.registry.privateDirectory)).rejects.toThrow("protected");
    const esc = j(s.cwd, "escape");
    fs.symlinkSync(useTempDir(), esc, process.platform === "win32" ? "junction" : "dir");
    await expect(s.run({}, esc)).rejects.toThrow("requires a current project");

    const agyBind = { kind: AGY, envId: "local", executable: EXE };
    const roPatch = { binding: agyBind, workspaceMode: "read_only" as const, projectId: "P-1", directoryId: grant.directoryId, grantRevision: grant.revision };
    const r1 = await s.run({ ...roPatch, taskId: "T-RO-1", requestId: "kulo:external:T-RO-1:1" }, project);
    const r2 = await s.run({ ...roPatch, taskId: "T-RO-2", requestId: "kulo:external:T-RO-2:1" }, project);
    eq(r1.type === "run" && r2.type === "run" && r1.run.stagedCwd !== r2.run.stagedCwd, true);
    for (const runId of ["kulo:external:T-RO-1:1", "kulo:external:T-RO-2:1"]) await s.service.request({ operation: "close", runId });

    const setupDir = j(s.root, "table", "agent-setup-test");
    await s.run({ binding: agyBind, taskId: "agent-setup-test", requestId: "agent-setup-test:verify", readOnly: false }, setupDir);
    eq(fs.existsSync(setupDir), true);
    await s.service.request({ operation: "close", runId: "agent-setup-test:verify", discardStaged: true });
    eq(fs.existsSync(setupDir), false);

    for (const kind of ["codex", "dsh", AGY] as const) {
      const pRes = await s.probe(kind);
      mo(pRes, { type: "detection", detection: { installed: true } });
      if (pRes.type === "detection") eq(pRes.detection.error, undefined);
    }
    eq(s.fake.sent.some((m) => m.method === "permissionProfile/list"), false);

    const stateDir = useTempDir();
    const wsRoot = j(stateDir, "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });
    const parentReg = mkReg(wsRoot, "local", ".kulo-env");
    const parentRegWithProt = new ProjectDirectoryRegistry({
      deviceId: "local", filePath: parentReg.filePath, scratchRoot: j(wsRoot, "scratch"), getProtectedPaths: () => [stateDir],
    });
    const parentSvc = new ExternalAgentService({ envId: "local", rootDir: wsRoot, projectRegistry: parentRegWithProt, pipeFactory: s.fake.pipeFactory });
    registerCleanup(() => parentSvc.close());
    const pProbe = await s.probe(AGY, EXE, parentSvc);
    mo(pProbe, { type: "detection", detection: { installed: true } });
    if (pProbe.type === "detection") eq(pProbe.detection.error, undefined);
    await expect(parentSvc.request(flavorRunReq(j(wsRoot, ".kulo-env"), { taskId: "T-B1", requestId: "kulo:external:T-B1:1" }))).rejects.toThrow("protected");
    await expect(parentSvc.request(flavorRunReq(j(stateDir, "identity"), { taskId: "T-B2", requestId: "kulo:external:T-B2:1" }))).rejects.toThrow(/requires a current project|protected/);
  });
});
