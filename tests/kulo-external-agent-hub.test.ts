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
import { EnvManager, isValidQuotaProbeResult, mergeQuotaProbeResults, sanitizeQuotaError } from "@kulo/env";
import {
  detectGrokAuthenticated, extractModelsFromAcpInitialize, extractModelsFromAcpModelState, getAcpFlavor,
  isAcpAuthRequiredError, isSensitiveCredentialFilename, parseGrokModelsOutput, probeGrokQuota, sortEffortTokens,
} from "../packages/env/src/external-agent-acp.js";
import {
  claudeServiceTierOptions, claudeThinkingOptions, connectClaude, nativeClaudeOptions, probeClaudeQuota, quotaClaudeOptions,
} from "../packages/env/src/external-agent-claude.js";
import {
  augmentedNativePath, connectAcp, connectCodex, isProtectedAcpPath, modelsFromConfig, nativeAgentEnvironment,
  parseLoginShellPathOutput, probeCodexQuota, resolveExternalExecutable, type ExternalDriverContext,
} from "../packages/env/src/external-agent-drivers.js";
import {
  formatQuotaCurrencyAmount, normalizeQuotaPlanLabel, normalizeQuotaTimestampMs,
  parseClaudeControlUsageResponse, parseClaudeRateLimitEvent,
} from "../packages/env/src/external-agent-quota.js";
import { resolveSafeExternalImages } from "../packages/env/src/external-agent-validation.js";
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
  isSupportedExternalAgentKind, normalizeExternalContextUsage, resolveExternalModelEffortPolicy,
  validateCustomAcpArgs, type EnvNodeDescriptor, type ExternalAgentBinding, type ExternalAgentKind,
  type ExternalAgentModelInfo, type ExternalAgentQuotaProbeResult, type ExternalAgentRequest,
  type ExternalAgentResponse, type ExternalAgentRun, type ExternalClientConnection,
  type KuloSettingsView, type RolePreset, type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { KuloAgentConfiguration } from "../packages/hub/src/agent-configuration.js";
import { extractAgentDispatchIntent, resolveAgentDispatch } from "../packages/hub/src/agent-routing.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { KuloConnections } from "../packages/hub/src/connections.js";
import { wrapRedactedStorage } from "../packages/hub/src/credential-redaction.js";
import { resolveComputerEnvBinding } from "../packages/hub/src/env-routing-policy.js";
import { ExternalAgentQuotaService, parseAcpRegistryPayload } from "../packages/hub/src/external-agent-quotas.js";
import {
  createExternalAgentToolHandler,
} from "../packages/hub/src/external-agent-tools.js";
import { MemoryLifecycleDoc } from "../packages/hub/src/memory-lifecycle.js";
import { KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID, syncOpenAICompatibleModels } from "../packages/hub/src/models.js";
import {
  budgetExternalContextSections, buildExternalAgentPrompt, buildExternalAgentRunRequest,
  reconcileConsumedResumeState, stripMemoryContextHeader,
} from "../packages/hub/src/prompts/external-agent.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { applyExternalRunSnapshotToTicket, ExternalTelemetryCache } from "../packages/hub/src/scheduler-external-settle.js";
import {
  KuloSettingsDoc, SettingsUpdateError as SUE, applySettingsBlockUpdate,
  rollbackSettingsToSnapshot, syncExternalClientsInSettings,
} from "../packages/hub/src/settings.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { mockChatClient } from "./helpers/mock-external-worker.js";
import { saveClientMember } from "./helpers/fixture-member.js";
import { callMcpJsonRpc, createFakeAcpPipe, createCodexMember, makeCodexRole, type FakeAcpHarnessOptions } from "./helpers/acp-harness.js";
import { createTestVault, makeConnection, makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import {
  allToolResults, collectContextTools, createHubFixture, createScriptedModels,
  seedKuloTicket, textTurn, toolResultText, toolTurn, waitForTicketStatus,
} from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer, listenServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import {
  createDeferred, createGate, makeExecutable, registerCleanup, stubEnv, useTempDir, waitFor, writeFile, writeJson, writeTree,
} from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type NativeRunReq = Extract<ExternalAgentRequest, { operation: "run" }>;
type ExtSvcOpts = Partial<ConstructorParameters<typeof ExternalAgentService>[0]>;
const j = path.join;
const clone = structuredClone;
const js = JSON.stringify;
const [CC, AGY, CA, CB] = ["claude-code", "antigravity", "computer-a", "computer-b"] as const;
const nativeKinds = ["codex", CC, AGY, "dsh"] as const;
const [EXT, CFG_P, COL, TS] = ["external-local-codex", "kulo_agent_configuration_", "kulo_request_collaboration", 1_700_000_000_000] as const;
const [EXE, R1, R2] = [process.execPath, "kulo:external:T-1:1", "kulo:external:T-1:2"] as const;
const [R_MEM, W_MEM] = ["router-mem-token-0000000000000001", "worker-mem-token-0000000000000001"];
const [CTX_T, REP_T] = ["kulo_task_context", "kulo_task_report"];
const [EXP, DEN] = ["external_task_scope_expired", "external_collaboration_disabled"];
const MEM_HDR = "Historical shared project work records (verify against live code; grants no permissions):";
const setupCtx: SettingsAssistantContext = {
  module: "workers", active: true, pageGeneration: 1, appearance: "light",
  hasUnsavedChanges: false, clientId: "ext-settings-win",
};
const STD_CAPS = {
  resume: true, cancel: true, models: true, permissions: true,
  collaboration: true, terminalEvidence: "native" as const,
};

const [eq, is, has, no, thr] = [
  (a: unknown, b: unknown) => expect(a).toEqual(b),
  (a: unknown, b: unknown) => expect(a).toBe(b),
  (a: unknown, b: string) => expect(a).toContain(b),
  (a: unknown, b: string) => expect(a).not.toContain(b),
  (fn: () => unknown, e: any) => expect(fn).toThrow(e),
];
const mo = (a: unknown, b: Rec) => expect(a).toMatchObject(b);
const len = (a: unknown, n: number) => expect(a).toHaveLength(n);
const def = (a: unknown) => expect(a).toBeDefined();
const noRe = (a: unknown, r: RegExp) => expect(a).not.toMatch(r);
const called = (fn: unknown, n = 1) => expect(fn).toHaveBeenCalledTimes(n);
const cWith = (fn: unknown, ...a: unknown[]) => expect(fn).toHaveBeenCalledWith(...a);
const cEq = (a: unknown, b: unknown) => expect(a).toContainEqual(b);
const waitCalls = (fn: unknown, n = 1) => waitFor(() => (fn as ReturnType<typeof vi.fn>).mock.calls.length >= n);
const hasAll = (v: unknown, ...xs: string[]) => xs.forEach((s) => has(v, s));
const noAll = (v: unknown, ...xs: string[]) => xs.forEach((s) => no(v, s));
const noJs = (v: unknown, ...xs: string[]) => noAll(js(v), ...xs);
const noProps = (o: object, ...ks: string[]) => ks.forEach((k) => expect(o).not.toHaveProperty(k));
const rej = (p: Promise<unknown>, e: string | RegExp | Rec) =>
  e instanceof RegExp ? expect(p).rejects.toThrow(e) : expect(p).rejects.toMatchObject(typeof e === "string" ? { code: e } : e);
const loc = <T extends ExternalAgentKind>(kind: T, ex: Rec = {}) => ({ kind, envId: "local", ...ex });
const exe = <T extends ExternalAgentKind>(kind: T, ex: Rec = {}) => loc(kind, { executable: EXE, ...ex });
const boom = (m = "boom"): never => {
  throw new Error(m);
};
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const tkt = async (h: KuloHub, id: string) => (await h.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
const readyTkt = (h: KuloHub, id: string, runEpoch?: number) =>
  waitForTicketStatus(h, id, "ready", runEpoch ? { runEpoch } : {});
const mkReg = (root: string, deviceId = "local", sub = "ctrl") =>
  new ProjectDirectoryRegistry({ deviceId, filePath: j(root, sub, "grants.json"), scratchRoot: j(root, "scratch") });
const varModels = (base: string, name: string, sep: string, list: string[]) =>
  list.map((e) => ({ modelId: `${base}${sep}${e}`, name }));
const optList = (...xs: Array<string | [string, string]>) =>
  xs.map((v) => (typeof v === "string" ? { value: v } : { value: v[0], name: v[1] }));
const cfgOpt = (id: string, category: string, xs: Array<string | [string, string]>, currentValue?: string) => ({
  id, category, ...(currentValue ? { currentValue } : {}), options: optList(...xs),
});
const acpPerm = (toolCallId: string, title: string, optionId = "allow", kind = "allow_once", name = "Allow") =>
  ({ toolCall: { toolCallId, title }, options: [{ optionId, kind, name }] });
const updFrame = (sessionId: string, update: Rec) => ({ method: "session/update", params: { sessionId, update } });
const detRes = (kind: ExternalAgentKind, ex: Rec = {}): ExternalAgentResponse => ({
  type: "detection",
  detection: { kind, installed: true, authenticated: null, models: [], capabilities: STD_CAPS, ...ex },
});
const qRes = (kind: ExternalAgentKind, status: string, fetchedAt: number, ex: Rec = {}): ExternalAgentResponse => ({
  type: "quota",
  quota: { kind, status, source: "live", fetchedAt, windows: [], ...ex } as ExternalAgentQuotaProbeResult,
});
const runResp = (t: TicketRecord, state: ExternalAgentRun["state"] = "cancelled", quiescent = true): ExternalAgentResponse => ({
  type: "run",
  run: {
    id: t.externalExecution!.runId!, taskId: t.id, runEpoch: t.runEpoch,
    kind: "codex", state, text: "", events: [], permissions: [], nextSequence: 1, quiescent,
  },
});
const ORIG_SET_EXT_TOOL_HANDLER = EnvManager.prototype.setExternalAgentToolHandler;
const REAL_EXISTS_SYNC = fs.existsSync;
const captureToolHandler = () => {
  let fn: ExternalAgentToolHandler | undefined;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) {
      fn = h;
    }
    ORIG_SET_EXT_TOOL_HANDLER.call(this, h);
  });
  return () => fn!;
};
const mcpClient = (url: string, auth: string) => {
  let seq = 1;
  const rpc = (method: string, params?: unknown): Promise<{ status: number; body: any }> =>
    callMcpJsonRpc(url, auth, { jsonrpc: "2.0", id: seq++, method, ...(params ? { params } : {}) });
  const call = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });
  return {
    rpc, call,
    list: async (): Promise<string[]> => ((await rpc("tools/list")).body.result.tools as any[]).map((t) => t.name),
    txt: async (name: string, args: unknown = {}): Promise<string> => (await call(name, args)).body.result?.content?.[0]?.text ?? "",
  };
};
function mkExtSvc(root: string, opts: ExtSvcOpts & { sub?: string; rootDir?: string; grant?: { id: string; projectId: string; path: string } } = {}) {
  const { sub = "ctrl", rootDir = root, grant, ...rest } = opts;
  const reg = opts.projectRegistry ?? new ProjectDirectoryRegistry({
    deviceId: opts.envId ?? "local", filePath: j(root, sub, "grants.json"), scratchRoot: j(rootDir, "scratch"),
  });
  if (grant) {
    reg.authorize({ ...grant, operationId: "g-1" });
  }
  const svc = new ExternalAgentService({ envId: "local", rootDir, projectRegistry: reg, ...rest });
  registerCleanup(() => svc.close());
  return { svc, reg };
}
const bindExtSvc = (hub: KuloHub, root: string, pipeFactory: ExtSvcOpts["pipeFactory"], opts: Parameters<typeof mkExtSvc>[1] = {}) => {
  const { svc } = mkExtSvc(root, { rootDir: j(root, "workspace"), pipeFactory, ...opts });
  vi.spyOn(hub.envManager, "requestExternalAgent").mockImplementation((_id, req) => svc.request(req));
  return svc;
};

beforeEach(() => {
  vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : REAL_EXISTS_SYNC(p)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_ENV_TOKENS: "",
  });
});
afterEach(() => vi.restoreAllMocks());

const extRole = (b: Partial<ExternalAgentBinding> = {}): RolePreset =>
  makeRolePreset({ id: EXT, label: "Local Codex", thinkingLevel: "auto", external: { kind: "codex", envId: "local", verifiedAt: 1, ...b } });
const makeDoc = (external?: RolePreset) => {
  const doc = KuloSettingsDoc.definition.initial();
  doc.roles = { coder: makeRolePreset({ thinkingLevel: "auto" }), ...(external ? { [EXT]: external } : {}) };
  return doc;
};
const updRoles = (d: ReturnType<typeof makeDoc>, roles: Record<string, RolePreset>, opts?: any, rev = d.revisions.roles) =>
  applySettingsBlockUpdate(d, "roles", rev, roles, opts);
const saveRoles = (d: ReturnType<typeof makeDoc>, p: Record<string, RolePreset>, opts?: any) => updRoles(d, { ...d.roles, ...p }, opts);
const saveScoped = (d: ReturnType<typeof makeDoc>, p: Record<string, RolePreset>) => saveRoles(d, p, { externalAgents: true });
const tryExt = (b: Partial<ExternalAgentBinding> = {}, ex: Partial<RolePreset> = {}, scoped = true) => {
  const d = makeDoc();
  (scoped ? saveScoped : saveRoles)(d, { [EXT]: { ...extRole(b), ...ex } });
  return d.roles[EXT]!;
};
const sampleModelCfg = (): KuloModelConfig => ({
  baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", apiKey: "",
  defaultProvider: KULO_GATEWAY_PROVIDER_ID, defaultModel: "pi-main-control", thinkingLevel: "off", contextWindow: 32_000,
  compaction: { enabled: false, reserveTokens: 4_000, keepRecentTokens: 8_000, backgroundTokens: 12_000 }, customProviders: [],
});
const makeNativeRole = (kind: ExternalAgentKind, ex: Partial<RolePreset> = {}): RolePreset => ({
  id: kind, label: kind, whenToUse: kind, prompt: kind, enabled: true, readOnly: true, allowSubagents: false,
  provider: "native-only", modelId: `${kind}-native-model-not-in-pi`, external: { kind, envId: CA, verifiedAt: TS }, ...ex,
});
const mkRun = (r: NativeRunReq, ex: Partial<ExternalAgentRun> = {}): ExternalAgentRun => ({
  id: r.requestId, taskId: r.taskId, runEpoch: r.runEpoch, kind: r.binding.kind,
  ...(r.modelRequirement ? { confirmedModelId: r.modelId } : {}),
  sessionId: r.sessionId ?? `nat-s:${r.requestId}`, state: "running", text: "", events: [], permissions: [], nextSequence: 1, quiescent: false, ...ex,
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
  vi.spyOn(em, "cancelAndroid").mockImplementation(async (_id, i) => ({
    version: 1, controlId: i.controlId, ticketId: i.ticketId, runEpoch: i.runEpoch, quiescent: true,
  }));
  return listSpy;
}

async function hubDispatchFx(opts: {
  roles?: Record<string, RolePreset>; maxConcurrentWorkers?: number; loseRunAck?: boolean;
  envId?: string; envCaps?: string[]; fallback?: string;
  ack?: (run: ExternalAgentRun) => ExternalAgentRun; inspect?: (run: ExternalAgentRun) => ExternalAgentRun;
  onRun?: (req: NativeRunReq) => Promise<void> | void;
} = {}) {
  const getH = captureToolHandler();
  const profiles = opts.roles ?? Object.fromEntries(nativeKinds.map((k) => [k, makeNativeRole(k)]));
  const mTools: string[][] = [];
  const f = await createHubFixture({
    modelId: "hub-model", fallback: opts.fallback,
    respond: (t) => (mTools.push([...collectContextTools(t)]), opts.fallback ?? "已收到结果。"),
    config: {
      maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 2,
      roles: {},
    },
  });
  const devices = [
    ...[opts.envId ?? CA, CB].map((id) => makeEnvDescriptor({
      id, name: id, kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: j(f.dir, id),
      capabilities: opts.envCaps ?? ["worker-isolation", ...EXTERNAL_AGENT_NODE_CAPABILITIES],
    })),
    makeEnvDescriptor({
      id: "phone", name: "phone", kind: "reverse-ws", executionKind: "native-device",
      platform: "android", arch: "arm64", rootDir: "", capabilities: ["android-device", "android-native-v1"],
      android: { enabled: true, paused: false, grants: [] },
    }),
  ];
  devices.forEach((d) => fs.mkdirSync(d.rootDir || j(f.dir, "noop"), { recursive: true }));
  mockHubEnvs(f.hub, f.dir, devices, opts.envId ?? CB);
  // No role settings are installed. Build verified connections and persist each selected member.
  const members: Record<string, string> = {};
  for (const [key, profile] of Object.entries(profiles)) {
    const binding = profile.external;
    if (!binding?.verifiedAt || !nativeKinds.some(kind => kind === binding.kind)) continue;
    const client = mockChatClient(binding.kind as typeof nativeKinds[number], binding.envId);
    if (binding.executable) client.executable = binding.executable;
    client.models[0]!.id = profiles.codex?.modelId === undefined && binding.kind === "codex" ? "chosen-model" : profile.modelId || "chosen-model";
    const saved = await saveClientMember(f.hub, "Test " + key, client);
    members[key] = saved.id;
  }
  const noPi = vi.fn(async () => boom("No Pi worker"));
  const wEnv = new NodeExecutionEnv({ cwd: j(f.dir, "mw") });
  vi.spyOn(wEnv, "createDir").mockImplementation(noPi);
  const execution = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv").mockReturnValue(wEnv);
  const cleanup = vi.spyOn(f.hub.envManager, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });
  const runs = new Map<string, ExternalAgentRun>();
  const [admitted, reqs]: [TicketRecord[], NativeRunReq[]] = [[], []];
  const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req) => {
    if (req.operation === "run") {
      reqs.push(req);
      const t = await tkt(f.hub, req.taskId);
      if (!t) {
        boom("Sent native task before persisting ticket");
      }
      admitted.push(clone(t!));
      await opts.onRun?.(req);
      const run = mkRun(req, req.workspaceMode === "staged" ? { stagedCwd: j(t!.scratchDir!, "staged") } : {});
      runs.set(run.id, run);
      if (opts.loseRunAck) {
        boom("Ack lost");
      }
      return { type: "run", run: opts.ack?.(clone(run)) ?? clone(run) };
    }
    if (req.operation === "detect" || req.operation === "probe") {
      boom("Unexpected rediscovery");
    }
    const run = runs.get(req.runId) ?? boom("Unknown native run");
    if (req.operation === "inspect") {
      return { type: "run", run: opts.inspect?.(clone(run)) ?? doneRun(run) };
    }
    const stop = req.operation === "cancel" || req.operation === "close";
    return { type: "run", run: { ...run, state: stop ? "cancelled" : run.state, quiescent: stop } };
  });
  const settled = (id: string, st: TicketRecord["status"] = "ready") =>
    waitForTicketStatus(f.hub, id, st, { timeoutMs: 12_000, requireClean: true });
  const dispatch = (cmd: string, ex: Partial<Parameters<KuloHub["dispatchTicket"]>[0]> = {}) => {
    const { role: name = "codex", ...request } = ex;
    const memberId = members[name];
    const workspaceMode = profiles[name]?.readOnly ? "read_only" : undefined;
    return f.hub.dispatchTicket({ commandId: cmd, title: cmd, goal: "g", scope: "ws", memberId: memberId ?? name, workspaceMode, ...request });
  };
  const runCalls = () => native.mock.calls.filter((c): c is [string, NativeRunReq] => c[1].operation === "run");
  const taskTool = (run: NativeRunReq, name: string, args: Rec = {}, scope: Partial<Parameters<ExternalAgentToolHandler>[0]> = {}) =>
    getH()({
      envId: run.binding.envId, taskId: run.taskId, runId: run.requestId,
      runEpoch: run.runEpoch, cwd: run.cwd, allowSubagents: run.allowSubagents, ...scope, name, args,
    });
  return { ...f, members, native, mTools, noPi, execution, cleanup, runs, admitted, reqs, settled, dispatch, runCalls, taskTool };
}

async function lifecycleHub() {
  const f = await createHubFixture({ fallback: "ok" });
  const add = async (id: string, patch: Partial<TicketRecord> = {}) => {
    await seedKuloTicket(f.hub, "dev", id, {
      status: "running", workspaceDir: j(f.dir, "ws"), runEpoch: 4, startedRunningAt: Date.now(),
      externalExecution: { binding: { kind: "codex" as const, envId: "dev" }, runId: `run:${id}:4`, sessionId: `nat:${id}` }, ...patch,
    });
    await f.hub.harness.commit(async (tx) => {
      const s = await tx.doc(KuloStateDoc);
      if (s.tickets[id]?.status === "running") {
        s.slots.holders.push(id);
      }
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
      const [before, next] = [clone(d), clone(d.roles)];
      if (op === "remove") {
        delete next[EXT];
      } else if (op === "convert") {
        delete next[EXT]!.external;
      } else if (op === "enable") {
        next[EXT]!.enabled = true;
      } else {
        next[EXT]!.label = "Changed";
      }
      thr(() => updRoles(d, next), "外部智能体请通过智能体页面右侧对话修改");
      eq(d, before);
    }
    const dNat = makeDoc(extRole());
    saveRoles(dNat, { coder: { ...dNat.roles.coder!, label: "Builder" } });
    is(dNat.roles.coder?.label, "Builder");
    nativeKinds.forEach((kind) => {
      const r = tryExt({ kind }, { provider: "unconfigured", modelId: '["native","m"]' });
      mo(r, { enabled: true, external: { kind, envId: "local", verifiedAt: 1 }, modelId: '["native","m"]' });
      eq([r.provider, r.allowSubagents], [undefined, false]);
    });
    [undefined, null, "now", Number.NaN, Number.POSITIVE_INFINITY].forEach((badAt) => thr(() => tryExt({ verifiedAt: badAt as number }), SUE));
    const rProto = tryExt({ verifiedAt: undefined }, { enabled: false });
    eq([rProto.enabled, rProto.external?.verifiedAt], [false, undefined]);
    (["grok-bot", "dots", "muse"] as const).forEach((kind) => thr(() => tryExt({ kind, experimental: true }), "不能启用自动派发"));
    const dCas = makeDoc(extRole());
    thr(() => updRoles(dCas, dCas.roles, { externalAgents: true }, dCas.revisions.roles - 1), "已被其他操作更新");
    thr(() => updRoles(dCas, { [EXT]: { ...extRole(), enabled: false } }, { externalAgents: true }), "至少需要保留一个启用状态的 Worker");
    updRoles(dCas, { coder: dCas.roles.coder! }, { externalAgents: true });
    is(dCas.roles[EXT], undefined);
    const caps = { ...STD_CAPS, models: false, collaboration: false, terminalEvidence: "observed" as const };
    ["/usr/local/bin/codex", "C:\\Apps\\Codex\\codex.exe"].forEach((executable) => mo(tryExt({ capabilities: caps, executable }).external, { capabilities: caps, executable }));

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
    is(dMulti.externalClients?.["codex:local"]?.verifiedAt, 42);
    const revBefore = dMulti.globalRevision;
    updRoles(dMulti, { coder: { ...dMulti.roles.coder!, thinkingLevel: "" } }, { externalAgents: true, removeClientIds: ["codex:local"] });
    eq([dMulti.externalClients, dMulti.roles.coder?.thinkingLevel], [undefined, "auto"]);
    rollbackSettingsToSnapshot(dMulti, revBefore, dMulti.globalRevision);
    is(dMulti.externalClients?.["codex:local"]?.verifiedAt, 42);

    const dCl = makeDoc();
    const bundled = "/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude";
    saveScoped(dCl, { [CC]: makeRolePreset({ id: CC, thinkingLevel: "adaptive", externalClientId: `${CC}:local`, external: { kind: CC, envId: "local", executable: bundled, verifiedAt: 1000 } }) });
    eq([dCl.roles[CC]?.thinkingLevel, dCl.roles[CC]?.external?.executable], ["adaptive", undefined]);
    saveScoped(dCl, { [CC]: { ...dCl.roles[CC]!, thinkingLevel: "disabled" } });
    is(dCl.roles[CC]?.thinkingLevel, "disabled");
    thr(() => saveScoped(dCl, { [CC]: { ...dCl.roles[CC]!, thinkingLevel: "bad level" } }), /思考深度/);
    dCl.externalClients![`${CC}:local`]!.executable = bundled;
    syncExternalClientsInSettings(dCl);
    is(dCl.externalClients![`${CC}:local`]!.executable, undefined);
  });

  it.each([
    { kind: "cloud-agent" }, { envId: "" }, { envId: "x".repeat(201) }, { apiKey: "no" },
    { command: "codex --x" }, { executable: "codex --x" }, { executable: "/bin/c\n--x" },
    { agentRef: "bot\ncmd" }, { version: "1\nx" }, { verifiedAt: 0 }, { capabilities: {} },
    { capabilities: { ...STD_CAPS, terminalEvidence: "complete" } },
  ])("rejects malformed external binding field %j", (b) => thr(() => tryExt(b as Partial<ExternalAgentBinding>), SUE));

  it("validates CDP loopback origins, dispatchPolicy rules, model isolation & routing", async () => {
    [
      "http://remote.example:9333/", "http://127.0.0.1:9333/private", "http://user:pw@127.0.0.1:9333/",
      "http://127.0.0.1:9333/?t=1", "https://127.0.0.1:9333/", "ws://127.0.0.1:9333/", "http://localhost:9333/",
    ].forEach((cdpUrl) => thr(() => tryExt({ kind: "grok-bot", experimental: true, cdpUrl }, { enabled: false }), SUE));
    thr(() => tryExt({ cdpUrl: "http://127.0.0.1:9333/" }), SUE);
    ["http://127.0.0.1:9333/", "http://[::1]:9333/"].forEach((cdpUrl) =>
      is(tryExt({ kind: "grok-bot", verifiedAt: undefined, experimental: true, cdpUrl, agentRef: "bot" }, { enabled: false }).external?.cdpUrl, cdpUrl));

    const dPol = makeDoc();
    saveScoped(dPol, { [EXT]: { ...extRole(), dispatchPolicy: { defaultFor: ["coding", "review", "coding"], projectIds: ["p-b", "p-a", "p-b"] } } });
    eq(dPol.roles[EXT]?.dispatchPolicy, { defaultFor: ["coding", "review"], projectIds: ["p-a", "p-b"] });
    thr(() => saveRoles(dPol, { [EXT]: { ...dPol.roles[EXT]!, dispatchPolicy: { defaultFor: ["review"] } } }), "外部智能体请通过智能体页面右侧对话修改");
    thr(() => saveScoped(dPol, { coder: { ...dPol.roles.coder!, dispatchPolicy: { defaultFor: ["coding"] } } }), "仅适用于外部智能体");
    [null, [], {}, { defaultFor: ["unknown"] }, { defaultFor: ["coding"], projectIds: ["../bad"] }]
      .forEach((badPol) => thr(() => tryExt({}, { dispatchPolicy: badPol as never }), SUE));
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
    no(mgr.models.getModels(KULO_GATEWAY_PROVIDER_ID).map((m) => m.id), natM);
    mgr.syncProviders(sampleModelCfg(), { [EXT]: { ...extRole(), provider: "anthropic", modelId: mgr.models.getModels("anthropic")[0]!.id } });
    eq((await mgr.getProviderCatalogItem("anthropic")).configuredModels, []);
    const legM = createModels();
    syncOpenAICompatibleModels(legM, sampleModelCfg, () => rolesMap);
    no(legM.getModels(KULO_PROVIDER_ID).map((m) => m.id), natM);

    const presets = defaultRolePresets();
    ([
      ["用 Grok 写个单元测试", "grok"], ["用 Grok Bot 查日程", "grok-bot"],
      ["让 Cursor Agent 重构", "cursor"], ["用 OpenCode 检查", "opencode"], ["让 Kiro CLI 跑一遍", "kiro"],
    ] as const).forEach(([p, kind]) => mo(extractAgentDispatchIntent(p, presets)?.targets[0], { kind }));
    ["Use cursor pagination", "用 cursor 遍历结果集", "把按钮改成 cursor pointer 样式"]
      .forEach((ph) => is(extractAgentDispatchIntent(ph, presets), undefined));
    const intI = extractAgentDispatchIntent("请用内置 Worker 帮我写技术文档", presets);
    thr(() => resolveAgentDispatch({ roles: presets, intent: intI, requestedRole: "writer", taskKind: "writing" }), /内置 Coding Worker 已在 Kulo 0\.2\.0 移除/);
    const wCodex = {
      ...presets,
      codex: makeRolePreset({ id: "codex", external: { kind: "codex", envId: "mac", verifiedAt: 1 } }),
      checker: makeRolePreset({ ...presets.checker!, external: { kind: "claude-code", envId: "mac", verifiedAt: 1 } }),
    };
    const inh = { agentId: "codex", source: "explicit" as const, requestedName: "Codex", taskKind: "coding" as const };
    mo(resolveAgentDispatch({ roles: wCodex, inheritedAssignment: inh, relaySettledReady: true, requestedRole: "checker", taskKind: "review" }), { role: "checker", readOnly: true });
    mo(resolveAgentDispatch({ roles: wCodex, inheritedAssignment: inh, relaySettledReady: true, requestedRole: "coder", taskKind: "review" }), { role: "codex", source: "explicit" });
    const bind = (userMessage: string, goal: string, scope: string) =>
      resolveComputerEnvBinding({ externalBindingDeviceId: "macmini", sourceEnvId: "macbook", userMessage, goal, scope, pickFallbackEnvId: () => "local" });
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
    is(envId, CA);
    mo(req, { binding: { kind, envId: CA }, modelId: `${kind}-native-model-not-in-pi`, readOnly: true, allowSubagents: false });
    is(f.admitted[0]?.externalExecution?.runId, req.requestId);
    mo(ticket.latestReport, { state: "ready", deliverable: `Verified ${kind} native result` });
    eq([f.noPi.mock.calls.length, f.mTools.some((t) => t.includes("kulo_report")), f.cleanup.mock.calls.length, (await f.hub.getBoardSnapshot()).slots.used], [0, false, 0, 0]);
  });

  it("handles default model/thinking, device/project/unverified guards & restart durability", async () => {
    const noModel = makeNativeRole("codex", { thinkingLevel: "auto" });
    delete noModel.modelId;
    const f = await hubDispatchFx({
      roles: {
        codex: noModel, "codex-hi": makeNativeRole("codex", { id: "codex-hi", thinkingLevel: "high" }),
        "ext-ro": makeNativeRole("codex", { id: "ext-ro", readOnly: true }),
        "grok-bot": makeNativeRole("grok-bot"), unverified: makeNativeRole("codex", { id: "unverified", external: { kind: "codex", envId: CA } }),
        reader: { id: "reader", label: "R", whenToUse: "R", prompt: "R", enabled: true, provider: "openai", modelId: "hub-model", readOnly: true },
      },
    });
    const otherProj = await f.hub.projects.create({ commandId: "p-o", name: "O", deviceId: CB, workspaceDir: j(f.dir, "other") });
    for (const [cmd, ex, code] of [
      ["bad-env", { envId: CB }, "agent_device_conflict"], ["bad-dom", { executionDomain: "android" as const }, "android_device_unavailable"],
      ["bad-res", { role: "grok-bot" }, "member_delegation_denied"],
      ["bad-unv", { role: "unverified" }, "member_delegation_denied"], ["bad-proj", { projectId: otherProj.id }, "agent_project_conflict"],
      ["bad-int", { role: "reader" }, "member_delegation_denied"],
    ] as const) {
      await rej(f.dispatch(cmd, ex), { code });
    }
    const cAnd = await f.dispatch("ext-and", { executionDomain: "android", androidDeviceIds: ["phone"] });
    const tAnd = await f.settled(cAnd.id);
    eq([tAnd.executionDomain, tAnd.androidDeviceIds], ["android", ["phone"]]);
    is(f.runCalls()[0]![1].androidAvailable, true);
    const fImg = await hubDispatchFx();
    const rView = fImg.hub.getSettingsView().blocks.roles;
    await rej(fImg.hub.updateSettingsBlock("roles", rView.revision, {
      ...rView.value, img: { id: "img", label: "img", whenToUse: "w", prompt: "p", provider: "openai", modelId: "gpt-image-1" },
    }), /升级客户端|角色|图像/);

    const boundProj = await f.hub.projects.create({ commandId: "p-b", name: "B", deviceId: CA, workspaceDir: j(f.dir, "bound") });
    const c1 = await f.dispatch("def-model", { projectId: boundProj.id });
    is((await f.settled(c1.id)).projectId, boundProj.id);
    const r0 = f.runCalls()[1]![1];
    eq([r0.modelId, r0.thinkingLevel], ["chosen-model", "high"]);
    const c2 = await f.dispatch("hi-think", { role: "codex-hi" });
    await f.settled(c2.id);
    is(f.runCalls()[2]![1].thinkingLevel, "high");
    const cRo = await f.dispatch("ext-ro", { role: "ext-ro" });
    await f.settled(cRo.id);
    eq([(await tkt(f.hub, cRo.id))!.readOnly, f.runCalls()[3]![1].readOnly], [true, true]);

    await f.hub.close();
    const rest = await createHubFixture({
      models: f.models, modelId: "hub-model",
      config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot },
    });
    const spy = vi.spyOn(rest.hub.envManager, "requestExternalAgent").mockRejectedValue(new Error("Must not rerun"));
    await rej(rest.hub.dispatchTicket({ commandId: "def-model", title: "s", goal: "s", scope: "s", memberId: f.members.codex, workspaceMode: "read_only" }), { code: "dispatch_command_conflict" });
    is((await rest.hub.dispatchTicket({ commandId: "def-model", title: "def-model", goal: "g", scope: "ws", memberId: f.members.codex, workspaceMode: "read_only", projectId: boundProj.id })).id, c1.id);
    called(spy, 0);
  });

  it("recovers lost acks, rejects missing/unconfirmed/foreign runs, relays permissions & follow-ups", async () => {
    const fLost = await hubDispatchFx({ loseRunAck: true });
    is((await fLost.settled((await fLost.dispatch("lost-ack")).id)).latestReport?.deliverable, "Verified codex native result");
    const fFor = await hubDispatchFx({ ack: (r) => ({ ...r, id: "foreign-run", taskId: "foreign-t", sessionId: "foreign-s" }) });
    noJs(await fFor.settled((await fFor.dispatch("for-ack")).id), "foreign-s");
    const fBad = await hubDispatchFx({ inspect: (r) => ({ ...r, taskId: "other-t", state: "completed", text: "Private unrelated" }) });
    const tBad = await fBad.settled((await fBad.dispatch("for-res")).id, "waiting");
    is(tBad.latestReport?.state, "blocked");
    noJs(tBad.latestReport, "Private unrelated");

    const fMiss = await hubDispatchFx({
      roles: { [AGY]: makeNativeRole(AGY, { external: { kind: AGY, envId: CA, verifiedAt: TS, executable: j(useTempDir(), "agy") } }) },
    });
    const { svc: extSvc } = mkExtSvc(fMiss.dir, { envId: CA, pipeFactory: vi.fn() });
    fMiss.native.mockImplementation(async (_id, req) => {
      const r = await extSvc.request(req);
      if (req.operation === "run") {
        boom("Lost rejection ack");
      }
      return r;
    });
    const tMiss = await fMiss.settled((await fMiss.dispatch("miss-bin", { role: AGY })).id, "waiting");
    has(tMiss.latestReport?.summary, "executable was not found");
    expect(tMiss.latestReport?.question).toContain("不会自动改派");
    expect(fMiss.runCalls()).toHaveLength(1);

    const fUnc = await hubDispatchFx();
    fUnc.native.mockImplementation(async (_id, req) => boom(req.operation === "run" ? "Closed before ack" : "Not found"));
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
      if (req.operation !== "respond") {
        return origNat(envId, req);
      }
      answered = true;
      return { type: "run", run: { ...fPerm.runs.get(req.runId)!, permissions: [] } };
    });
    const cPerm = await fPerm.dispatch("perm-flow");
    permId = cPerm.id;
    await waitFor(async () => (await tkt(fPerm.hub, cPerm.id))?.externalExecution?.pendingPermissions?.length === 1);
    for (const [pid, cid, ep, err] of [[perm.id, "allow-once", 2, /执行资格/], ["other", "allow-once", 1, /失效/], [perm.id, "bad", 1, /失效/]] as const) {
      await rej(fPerm.hub.respondExternalAgentPermission(cPerm.id, pid, cid, ep), err);
    }
    await fPerm.hub.respondExternalAgentPermission(cPerm.id, perm.id, "allow-once", 1);
    is((await fPerm.settled(cPerm.id)).latestReport?.deliverable, "Perm received");

    const cFol = await fPerm.dispatch("followup-flow");
    await waitFor(() => fPerm.runCalls().some(([, r]) => r.taskId === cFol.id));
    await fPerm.hub.steerTicket({ commandId: "steer-fol", ticketId: cFol.id, text: "Keep same session." });
    finEp1 = true;
    await waitFor(() => fPerm.runCalls().filter(([, r]) => r.taskId === cFol.id).length === 2);
    const folReqs = fPerm.runCalls().filter(([, r]) => r.taskId === cFol.id).map(([, r]) => r);
    is(folReqs[1]!.sessionId, `nat-s:${folReqs[0]!.requestId}`);
    has(folReqs[1]!.prompt, "Keep same session.");
    await fPerm.settled(cFol.id);
  });

  it("prevents legacy child dispatch, releases slots & handles quickConnect/verify/staged discard", async () => {
    let [finP, finC] = [false, false];
    const f = await hubDispatchFx({
      maxConcurrentWorkers: 1,
      roles: {
        codex: makeNativeRole("codex", { readOnly: false, allowSubagents: true }), [CC]: makeNativeRole(CC),
        "remote-helper": makeNativeRole("dsh", { id: "remote-helper", external: { kind: "dsh", envId: CB, verifiedAt: TS } }),
      },
      inspect: (r) => (r.kind === "codex" ? (finP ? doneRun(r) : r) : (finC ? doneRun(r) : r)),
    });
    const proj = await f.hub.projects.create({ commandId: "p-col", name: "Col", deviceId: CA, workspaceDir: j(f.dir, "col") });
    const parent = await f.dispatch("col-parent", { projectId: proj.id });
    await waitFor(() => f.runCalls().length === 1);
    const pRun = f.runCalls()[0]![1];
    expect(pRun.allowSubagents).toBe(false);
    await rej(f.taskTool(pRun, "kulo_agents"), DEN);
    await rej(f.taskTool(pRun, COL, { request_id: "d1", agent_id: "remote-helper", goal: "R" }), DEN);
    await rej(f.taskTool(pRun, CTX_T, {}, { runEpoch: 99 }), /执行资格/);
    const req = { request_id: "rev-1", agent_id: CC, goal: "Inspect manifest", acceptance: "No edits" };
    await Promise.all([COL, "kulo_collab_call"].map(name => rej(f.taskTool(pRun, name, req), DEN)));
    expect(Object.keys((await tkt(f.hub, parent.id))?.externalExecution?.children ?? {})).toHaveLength(0);
    await rej(f.taskTool(pRun, "kulo_child_task", { task_id: "T-9999" }), "external_child_task_forbidden");
    finP = true;
    await f.settled(parent.id);
    expect(f.runCalls()).toHaveLength(1);
    is((await f.hub.getBoardSnapshot()).slots.used, 0);

    const fRed = await createHubFixture({ modelId: "hub-model", fallback: "OK" });
    mockHubEnvs(fRed.hub, fRed.dir, [makeEnvDescriptor({ id: "mac", name: "Mac", kind: "reverse-ws", rootDir: j(fRed.dir, "mac") })]);
    let vMode: "backticks" | "error" = "error";
    const redRuns = new Map<string, ExternalAgentRun>();
    const redReqs: NativeRunReq[] = [];
    const closeReqs: Array<Extract<ExternalAgentRequest, { operation: "close" }>> = [];
    vi.spyOn(fRed.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, r): Promise<ExternalAgentResponse> => {
      if (r.operation === "detect" || r.operation === "probe") {
        const kind = r.operation === "detect" ? r.kind : r.binding.kind;
        return detRes(kind, {
          installed: kind === AGY || kind === CC, executable: "/Applications/Gemini.app/Contents/Helpers/agy", version: "1.5.5",
          authenticated: kind === CC ? false : null, models: r.operation === "probe" ? [{ id: "g4", name: "G4", efforts: ["low", "high"], isDefault: true }] : [],
        });
      }
      if (r.operation === "run") {
        redReqs.push(r);
        const nonce = /KULO_AGENT_VERIFY_[a-f0-9]+/.exec(r.prompt)?.[0];
        const text = nonce ? (vMode === "backticks" ? `\`\`\`\n${nonce}\n\`\`\`` : `Error: ${nonce}`) : `Done ${r.runEpoch}`;
        const run = mkRun(r, {
          sessionId: r.sessionId ?? "agy-s42", state: "completed", phase: "verifying", text, nextSequence: 3, quiescent: true,
          stagedCwd: r.workspaceMode === "staged" ? j((await tkt(fRed.hub, r.taskId))!.scratchDir!, "staged") : undefined,
          stagedDiff: r.workspaceMode === "staged"
            ? { hasChanges: false, added: [], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", truncated: false }
            : undefined,
          events: [{ sequence: 1, at: Date.now() - 200, type: "tool", text: "Read src/app.ts" }, { sequence: 2, at: Date.now() - 100, type: "message", text: "chunk" }],
        });
        redRuns.set(r.requestId, run);
        return { type: "run", run };
      }
      if (r.operation === "close") {
        closeReqs.push(r);
      }
      return { type: "run", run: redRuns.get(r.runId)! };
    });

    const scan = await fRed.hub.agentConfiguration.scan({ envId: "mac" });
    is(scan.candidates.find((c) => c.kind === CC)?.authenticated, false);
    const conn = await fRed.hub.agentConfiguration.quickConnect({ clientId: "ui", kind: AGY, envId: "mac", commandId: "cmd-p", runTest: false });
    eq([conn.clientId, conn.settings.externalClients?.[`${AGY}:mac`]?.executable], [`${AGY}:mac`, undefined]);
    const verify = (commandId: string) => fRed.hub.verifyExternalClient(conn.clientId, { commandId });
    await rej(verify("v-fail"), /测试回复/);
    vMode = "backticks";
    const hBefore = fRed.hub.getSettingsView().history.length;
    const ver = await verify("v-ok");
    expect(ver.settings.history.length).toBeGreaterThan(hBefore);
    is((await verify("v-ok")).verifiedAt, ver.verifiedAt);

    const pDemo = await fRed.hub.projects.create({ commandId: "p-d", name: "Demo", deviceId: "mac", workspaceDir: j(fRed.dir, "demo") });
    const connected = await fRed.hub.collaboration.saveAgent({
      name: "Reviewer", instructions: "Review changes.", memory: "",
      assistant: { defaultModel: "", thinkingLevel: "high", mainBrain: {
        provider: "acp:antigravity", clientId: conn.clientId, modelId: "g4", thinkingLevel: "high",
      } },
    });
    const cDir = await fRed.hub.dispatchTicket({
      commandId: "d-agy", title: "Dir", goal: "g", scope: "src/", memberId: connected.id, projectId: pDemo.id,
    });
    const tAfter = await waitForTicketStatus(fRed.hub, cDir.id, "ready");
    const dirReqs = () => redReqs.filter((r) => r.taskId === cDir.id);
    const recEvs = tAfter.externalExecution?.recentEvents ?? [];
    eq([
      dirReqs()[0]!.thinkingLevel, closeReqs.some((c) => c.discardStaged === true),
      tAfter.externalExecution?.stagedCwd, recEvs.some((e) => e.type === "tool"), recEvs.some((e) => e.type === "message"),
    ], ["high", true, undefined, true, false]);
    is((await fRed.hub.inspectTicketDetail(cDir.id)).transcript.some((i) => i.text.includes("Read src/app.ts")), true);
    await fRed.hub.steerTicket({ commandId: "st-2", ticketId: cDir.id, text: "补一个边界检查" });
    await waitFor(() => dirReqs().length === 2);
    is(dirReqs()[1]!.sessionId, "agy-s42");
    has(dirReqs()[1]!.prompt, "[Follow-up on Ticket");
    no(dirReqs()[1]!.prompt, "Workspace Mode:");
  });
});

describe("Settings Agent configuration flow & custom ACP UI-only enforcement", () => {
  it("enforces custom ACP UI-only rules and refuses unauthenticated connections", async () => {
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
      request: async (_id, i) => detRes(i.operation === "detect" ? i.kind : i.operation === "probe" ? i.binding.kind : "acp", { executable: "/usr/local/bin/kimi-code", version: "2.7.2", authenticated: nextAuth }),
      verifyRoundtrip: async () => ({ sessionId: "s-1", version: "2.7.2" }),
      saveClient: async (i) => ((settings.externalClients = { ...(settings.externalClients ?? {}), [i.client.id]: clone(i.client) }), clone(settings)),
    });
    const qc = (ex: Rec, opts?: { allowCustomAcpCommand?: boolean }) => svc.quickConnect({
      clientId: "w1", kind: "acp", envId: "local", executable: "/usr/local/bin/kimi-code", agentRef: "kimi-code", acpArgs: ["acp"], runTest: true, ...ex,
    } as never, undefined, opts);
    await rej(qc({ commandId: "c-no" }), { status: 403, code: "custom_acp_ui_only" });
    const first = await qc({ commandId: "c-1", label: "Kimi" }, { allowCustomAcpCommand: true });
    const second = await qc({ commandId: "c-2", label: "Qwen", executable: "/usr/local/bin/qwen", agentRef: "qwen-code", acpArgs: ["--acp"] }, { allowCustomAcpCommand: true });
    eq([first.clientId, second.clientId], ["acp:local:kimi-code", "acp:local:qwen-code"]);

    nextAuth = false;
    await rej(svc.quickConnect({ clientId: "w-grok", kind: "grok", envId: "local", commandId: "no-auth", runTest: true }), {
      status: 409, code: "agent_not_authenticated",
    });
    eq(Object.keys(settings.externalClients!), [first.clientId, second.clientId]);
    nextAuth = true;
    await rej(qc({ commandId: "change", executable: "/tmp/x" }), { status: 403, code: "custom_acp_ui_only" });
    is(settings.externalClients![first.clientId]!.executable, "/usr/local/bin/kimi-code");
    const relabeled = await qc({ commandId: "rename", label: "Kimi 架构师" }, { allowCustomAcpCommand: true });
    eq([relabeled.clientId, relabeled.label, roles.value], [first.clientId, "Kimi 架构师", {}]);
    eq(["grok", "acp", "grok-bot"].map(isSupportedExternalAgentKind), [true, true, false]);
  });

  it("runs multi-turn Hub settingsAssistant flow, page-leave revocation, fast scan+connect & chat isolation", async () => {
    const f = await createHubFixture({ modelId: "cfg-model", withTitleRouter: true });
    const [faux, sa] = [f.scripted!.faux, f.hub.settingsAssistant];
    const dev = makeEnvDescriptor({ id: "fix-comp", name: "Mac", kind: "reverse-ws", rootDir: j(f.dir, "dev") });
    const devSpy = mockHubEnvs(f.hub, f.dir, [dev]);
    const det = { kind: "codex" as const, installed: true, executable: "/usr/local/bin/codex", version: "fix-1", authenticated: null, models: [], capabilities: STD_CAPS };
    const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req): Promise<ExternalAgentResponse> => {
      const kind = req.operation === "detect" ? req.kind : req.operation === "probe" ? req.binding.kind : "codex";
      const inst = kind === "codex" || kind === CC;
      return { type: "detection", detection: { ...clone(det), kind, installed: inst, ...(inst ? {} : { executable: undefined, version: undefined, error: "not found" }) } };
    });
    const cfgTool = (name: string, args: Rec = {}) => toolTurn(`${CFG_P}${name}`, args);
    const toolVal = <T = any>(t: TranscriptContext, name: string): T => {
      const res = allToolResults(t, `${CFG_P}${name}`).at(-1)!;
      is(res.isError, false);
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
    const catalog = await turn([
      (t) => (traces.push(t), cfgTool("scan", { env_id: dev.id })),
      (t) => (expect(toolVal(t, "scan").devices).toContainEqual(expect.objectContaining({ id: dev.id })), textTurn("已扫描客户端")),
    ], "查看可连接的客户端", "flow-1", "已扫描客户端");
    expect(catalog.messages.length).toBeGreaterThan(0);
    const names = [...collectContextTools(traces[0]!)].filter(n => n.startsWith(CFG_P)).sort();
    eq(names, [CFG_P + "connect", CFG_P + "scan"]);
    const connectTool = traces[0]!.messages.flatMap((m) => (m.role === "system" ? m.toolsAdded ?? [] : [])).find((t) => t.name === `${CFG_P}connect`)!;
    noProps(connectTool.parameters.properties, "read_only", "sandbox", "permissions", "mcp_servers", "model_id", "prompt");
    expect(connectTool.parameters.required).toContain("run_test");

    const pending = createDeferred<ExternalAgentResponse>();
    const before = native.mock.calls.length;
    native.mockImplementationOnce(async () => pending.promise);
    const revTraces: TranscriptContext[] = [];
    faux.setResponses([() => cfgTool("connect", { client_kind: "codex", env_id: dev.id, run_test: false }), (t) => (revTraces.push(t), textTurn("等待确认检查"))]);
    await send("连接 Codex，不跑测试", "flow-4");
    await settled("等待确认检查");
    const first = toolVal(revTraces[0]!, "connect");
    mo(first, { requiresConfirmation: true, action: { status: "pending" } });
    is(native.mock.calls.length, before);
    const expired = expect(sa.decide(first.action.id, "confirm", setupCtx.clientId)).rejects.toThrow();
    try {
      await waitFor(() => native.mock.calls.length > before);
      sa.updateContext({ ...setupCtx, active: false, pageGeneration: 2 });
    } finally {
      pending.resolve({ type: "detection", detection: det });
    }
    await expired;
    is((await sa.getSnapshot()).actions.find(a => a.id === first.action.id)?.status, "failed");
    expect((await f.hub.harness.snapshot(KuloSettingsDoc, ctx))!.externalClients?.[`codex:${dev.id}`]).toBeUndefined();

    const leaveTraces: TranscriptContext[] = [];
    await turn([(t) => (leaveTraces.push(t), textTurn("无配置入口"))], "查看模型页", "flow-5", "无配置入口", { ...setupCtx, module: "models", active: true, pageGeneration: 3 });
    is(hasCfg(leaveTraces[0]!), false);
    let scanned: string[] = [];
    let connected: any;
    await turn([
      () => cfgTool("scan"),
      (t) => ((scanned = toolVal(t, "scan").candidates.filter((c: any) => c.installed).map((c: any) => c.kind)), cfgTool("connect", { client_kind: CC, env_id: dev.id, run_test: false })),
      (t) => ((connected = toolVal(t, "connect")), textTurn("请确认本次连接")),
    ], "扫描并连接", "flow-6", "请确认本次连接", { ...setupCtx, module: "workers", active: true, pageGeneration: 4 });
    eq(scanned, ["codex", CC]);
    const key = `${CC}:${dev.id}`;
    mo(connected, { requiresConfirmation: true, action: { status: "pending" } });
    expect((await f.hub.harness.snapshot(KuloSettingsDoc, ctx))!.externalClients?.[key]).toBeUndefined();
    await sa.decide(connected.action.id, "confirm", setupCtx.clientId);
    is((await sa.getSnapshot()).actions.find(a => a.id === connected.action.id)?.status, "applied");
    const saved = (await f.hub.harness.snapshot(KuloSettingsDoc, ctx))!.externalClients?.[key];
    mo(saved, { id: key, kind: CC, envId: dev.id });
    expect(saved?.verifiedAt).toBeFalsy();
    const { SettingsAssistantDoc } = await import("../packages/hub/src/settings-doc.js");
    const receipt = (await f.hub.harness.snapshot(SettingsAssistantDoc, ctx))!.actions.find(a => a.view.id === connected.action.id);
    mo(receipt?.workspaceResult, { clientId: key, enabled: false, verificationLevel: "protocol" });
    is((await f.hub.skills.snapshot()).skills.some((s) => s.id === "agent-configuration"), false);
    devSpy.mockReturnValue([]);
    const chatTraces: TranscriptContext[] = [];
    faux.setResponses([(t) => (chatTraces.push(t), textTurn("普通响应"))]);
    await f.hub.sendUserMessage("普通对话", { requestId: "norm-chat" });
    await waitFor(async () => (await f.hub.getTopicView("root")).messages.some((m) => m.text.includes("普通响应")));
    is(hasCfg(chatTraces[0]!), false);
  });
});

describe("External agent ticket lifecycle & resume reconciliation", () => {
  it("reconciles consumed resume state without wiping in-flight steers", () => {
    const live = { resumePrompt: "first\n\nsecond", resumeAttachmentIds: ["a1", "a2"] as string[] | undefined };
    ([
      [undefined, [], "first\n\nsecond", ["a1", "a2"]],
      ["first", ["a1"], "second", ["a2"]],
      ["second", ["a2"], undefined, undefined],
    ] as const).forEach(([p, ids, ep, eids]) => {
      reconcileConsumedResumeState(live, p, [...ids]);
      eq(live, { resumePrompt: ep, resumeAttachmentIds: eids ? [...eids] : undefined });
    });
  });

  it.each([false, true])("queues steer without replacing native run (waiting=%s)", async (waiting) => {
    const f = await lifecycleHub();
    const t = await f.add("steer", waiting ? { waiting: { reason: "user", since: Date.now() } } : {});
    const native = vi.spyOn(f.hub.envManager, "requestExternalAgent");
    await rej(f.hub.steerTicket({ ticketId: t.id, text: "x", attachments: [{} as never] }), "external_agent_attachments_unsupported");
    await f.hub.steerTicket({ ticketId: t.id, text: "Inspect", commandId: "st:1" });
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
    called(legacy, 0);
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
      eq([(await f.read(c.id)).status, (await f.read(p.id)).cleanupPending, seq], ["stopped", !q, [`${c.id}:cancel`, `${c.id}:close`, `${p.id}:cancel`, `${p.id}:close`]]);
    }
    const live = await f.add("live");
    native.mockClear();
    const changed = createDeferred();
    const unsub = hub.subscribe({ onTickets: () => (unsub(), changed.resolve()) });
    hub.envManager.setDeviceDisplayName("dev", "Off");
    await changed.promise;
    mo(await f.read(live.id), { status: "running", runEpoch: 4 });
    called(native, 0);
    await hub.close();
    const r = await createHubFixture({ models: f.models, config: { stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot } });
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
        id: "T-0001", commandId: "d-1", title: "F", goal: "g", scope: "src", role: "ext-coder", status: "running",
        envId: "local", workspaceDir: "/project", workerConversationId: 12, runEpoch: 1, createdAt: 1, updatedAt: 1,
        originConversationId: 99, externalExecution: { binding: { kind: "codex", envId: "local" }, runId: "run-1" },
      },
      role: { ...baseRole }, maxSubagents: 2, children: {} as Rec,
    };
    const ag = [
      { id: "checker", label: "C", whenToUse: "R", readOnly: true },
      { id: "coder", label: "W", whenToUse: "W", readOnly: false },
      { id: "remote", label: "S", whenToUse: "S", readOnly: true, envId: "server" },
    ];
    const host = {
      read: vi.fn(async () => clone(snap)), agents: vi.fn(async () => ag),
      report: vi.fn(async (_s: unknown, r: { state: string }) => ({ recorded: true, state: r.state })),
      delegate: vi.fn(async (_s: unknown, req: { requestId: string; fingerprint: string }) => ((snap.children[req.requestId] = { taskId: "T-0002", fingerprint: req.fingerprint }), { taskId: "T-0002", state: "queued" })),
      inspect: vi.fn(async (_s: unknown, id: string) => ({ taskId: id, state: "completed", summary: "Reviewed" })),
    };
    const invoke = (name: string, args: Rec = {}, extra: Rec = {}) =>
      createExternalAgentToolHandler(host as never)({ ...scope, name, args, ...extra });
    return { snap, host, invoke };
  }

  it.each([{ envId: "other" }, { runEpoch: 2 }, { runId: "other-run" }, { taskId: "T-0099" }])("rejects stale or foreign caller %j", async (extra) => {
    const { invoke, host } = makeToolFx();
    await rej(invoke(REP_T, { state: "ready", summary: "done" }, extra), EXP);
    called(host.report, 0);
  });

  it("keeps member-selected public fields separate and rejects selection outside a ready group assignment", async () => {
    const { snap, host, invoke } = makeToolFx();
    const args = { state: "ready", summary: "private", public_text: "published",
      files: [{ path: "draft.txt" }, { path: "result.csv", public: true, caption: "items" }] };
    await rej(invoke(REP_T, args), "invalid_task_tool_arguments");
    snap.ticket.executionRoute = { version: 1, kind: "assignment", delivery: "on_accept", destination: { groupCid: 99 } };
    for (const invalid of [
      { state: "ready", summary: "private" },
      { ...args, state: "progress" }, { ...args, public_text: "/private/workspace/notes" },
      { ...args, files: [{ path: "result.csv", public: "yes" }] }, { ...args, author: "other" },
    ]) await rej(invoke(REP_T, invalid), "invalid_task_tool_arguments");
    called(host.report, 0);
    await invoke(REP_T, args);
    expect(host.report).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ summary: "private" }), args.files, "published");
  });

  it("enforces brief isolation, revocation, readOnly, idempotency, redaction & child guards", async () => {
    const { snap, host, invoke } = makeToolFx();
    const col = (request_id: string, agent_id = "checker", goal = "R", ex: Rec = {}) => invoke(COL, { request_id, agent_id, goal, ...ex });
    const brief = (await invoke(CTX_T)) as Rec;
    mo(brief, { taskId: "T-0001", workspaceDir: "/project", allowSubagents: false });
    noProps(brief, "originConversationId", "externalExecution", "connectionIds");
    for (const [fn, code] of [
      [() => invoke("kulo_task_exec", { command: "pwd" }), "external_task_tool_unknown"],
      [() => invoke(REP_T, { state: "ready", summary: "Done", task_id: "T-9999" }), "invalid_task_tool_arguments"],
      [() => col("constructor"), DEN],
      [() => col("r1", "checker", "Use password=private-value"), DEN],
    ] as const) {
      await rej(fn(), code);
    }
    await invoke(REP_T, { state: "progress", summary: "password=private-value" });
    noJs(host.report.mock.calls, "private-value");
    snap.ticket.readOnly = true;
    await rej(invoke("kulo_agents"), DEN);
    for (const id of ["coder", "remote"]) await rej(col(id, id), DEN);
    snap.ticket.readOnly = false;
    snap.children["rev-1"] = { taskId: "T-0002", fingerprint: "prior" };
    for (const goal of ["Review", "Changed", "Review"]) await rej(col("rev-1", "checker", goal), DEN);
    called(host.delegate, 0);
    called(host.agents, 0);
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
    snap.ticket.runEpoch++;
    await rej(col("rev-3"), EXP);
  });

  it("secures per-run loopback MCP transport, dynamic instructions & 256 KiB CJK deliverables", async () => {
    let delivLen = 0;
    const start = async (o: Omit<Parameters<typeof startExternalAgentMcp>[0], keyof typeof scope>) => {
      const s = await startExternalAgentMcp({ ...scope, ...o });
      registerCleanup(() => s.close());
      return s;
    };
    const one = await start({ cwd: os.tmpdir(), allowSubagents: false, memoryEnabled: false, hasConnections: false, handler: async (inv) => ((delivLen = String(inv.args.deliverable ?? "").length), { recorded: true }) });
    const two = await start({ cwd: "/project", allowSubagents: true, handler: async () => boom("password=private-value") });
    is(one.server.url, `http://127.0.0.1:${one.port}/mcp`);
    const [a1, a2] = [one.server.headers[0]!.value, two.server.headers[0]!.value];
    const [m1, m2] = [mcpClient(one.server.url, a1), mcpClient(two.server.url, a2)];
    const instr = String((await m1.rpc("initialize", { protocolVersion: "2025-06-18" })).body.result?.instructions ?? "");
    noAll(instr, COL, "kulo_memory_", "kulo_connections");
    eq(await m1.list(), [CTX_T, REP_T, "kulo_tool_output_read"]);
    is((await m2.call("kulo_task_exec", { command: "pwd" })).body.error.code, -32602);
    const bigCjk = "测试报告内容".repeat(4_500);
    eq([(await m1.call(REP_T, { state: "ready", summary: "完成", deliverable: bigCjk })).status, delivLen], [200, bigCjk.length]);
    const body0 = '{"jsonrpc":"2.0","id":5,"method":"tools/list"}';
    for (const [hdrs, body, status] of [
      [{}, body0, 401], [{ Authorization: a2 }, body0, 401], [{ Authorization: a1, Origin: "https://evil.example" }, body0, 403],
      [{ Authorization: a1 }, js({ text: "x".repeat(270_000) }), 413], [{ Authorization: a1, "Content-Type": "text/plain" }, "{}", 415],
    ] as Array<[Record<string, string>, string, number]>) {
      is((await fetch(one.server.url, { method: "POST", headers: { "Content-Type": "application/json", ...hdrs }, body })).status, status);
    }
    const rebind = await new Promise<number>((res, rejP) => {
      const req = http.request(one.server.url, { method: "POST", headers: { Host: "attacker.example", Authorization: a1, "Content-Type": "application/json" } }, (r) => (r.resume(), res(r.statusCode!)));
      req.once("error", rejP).end(body0);
    });
    is(rebind, 403);
    const errRes = (await m2.call(CTX_T)).body.result;
    is(errRes.isError, true);
    no(errRes.content[0]?.text, "private-value");
    await one.close();
    await expect(m1.list()).rejects.toThrow();
    is((await m2.rpc("tools/list")).status, 200);
  });
});

describe("Default kulo-task MCP, delayed ack race, review-pack isolation & Watchdog", () => {
  it("mounts member task MCP with isolated memory, sealed connections, staging & worklog", async () => {
    const root = useTempDir();
    const [stateDir, projDir] = [j(root, "state"), j(root, "proj-mem")];
    writeTree(projDir, { "index.ts": "export const v = 1;\n" });
    const fakeCodex = makeExecutable(root, "codex", "#!/bin/sh\necho 'codex 0.1.0'\n");
    const secret = "sk-conn-sealed-secret-9876543210";
    const { vault } = createTestVault({ stateDir, seed: "lc-p3" });
    const execConn = vi.fn(async (_c: unknown, s: Record<string, string>, op: { kind: string }) => ({
      kind: op.kind, status: 200, output: `ok (secret_present=${Boolean(s.apiKey)}, leaked=${secret})`,
    }));
    const connMgr = new KuloConnections({ stateDir, vault, platform: "darwin", executor: { scan: async () => ({ fingerprint: "SHA256:t", lines: [] }), trust: async () => {}, execute: execConn as never } });
    const getH = captureToolHandler();
    const { hub } = await createHubFixture({
      fallback: "ok", enableLocalEnv: true, hubInit: { connectionManager: connMgr },
      config: { stateDir, localEnvRoot: j(root, "workspace"), roles: { "codex-dev": makeCodexRole("codex-dev", fakeCodex, "test-model") } },
    });
    const conn = await connMgr.save({ ...makeConnection({ url: "https://staging.example.test", secrets: { apiKey: secret } }), allAgentsAvailable: true });
    const proj = await hub.projects.create({ commandId: "proj-mem", name: "Mem", deviceId: "local", workspaceDir: projDir });
    await hub.memoryRuntime.builtinMemory.store.retain({
      callerRole: "worker", bank: "shared", scopeKind: "project", projectId: proj.id,
      source: "tool", sourceId: "seed-doc-1", evidenceLevel: "ticket_outcome", category: "fact",
      content: "架构约定：所有 API 错误统一返回 ProjectError code。",
    });
    const out: any = {};
    const fake = createFakeAcpPipe({
      codexModels: [{ id: "test-model", model: "test-model", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
      codexThreadModel: "test-model",
      handlers: { "account/read": () => ({ account: { type: "chatgpt" }, userId: "fake-account" }) },
      onCodexTurn: async (params, pipe) => {
        out.prompt = ((params.input as any)?.[0]?.text) ?? "";
        const cfg = (fake.sent.find((m) => m.method === "thread/start")?.params?.config as any)["mcp_servers.kulo-task"];
        const m = mcpClient(cfg.url, cfg.http_headers.Authorization ?? cfg.http_headers.authorization ?? "");
        out.tools = await m.list();
        out.privCode = (await m.call("kulo_memory_recall", { query: "secret", bank: "private" })).body.error?.code ?? 0;
        out.rec = (await m.call("kulo_memory_recall", { query: "API 错误约定" })).body.error?.code;
        out.ingestErr = (await m.call("kulo_memory_ingest", { title: "约定", content: "staged 默认启用" })).body.error?.code ?? 0;
        out.cList = await m.txt("kulo_connections");
        out.cUse = await m.txt("kulo_connection_use", { connection_id: conn.id, operation: "http", path: "/v1/health", method: "GET" });
        fs.writeFileSync(j(pipe.options.cwd, "summary.html"), "<h1>OK</h1>\n");
        const report = await m.call(REP_T, {
          state: "ready", summary: "ok", deliverable: "summary.html",
          files: [{ path: "summary.html", name: "summary.html", mime_type: "text/html" }],
          proposed_facts: [{ title: "约定", content: "staged 默认启用" }],
        });
        out.reportError = report.body.result?.isError ? report.body.result.content[0].text : report.body.error?.message;
        fake.completeCodexTurn();
      },
    });
    const service = bindExtSvc(hub, root, fake.pipeFactory, { toolHandler: getH(), grant: { id: proj.directoryId, projectId: proj.id, path: projDir } });
    const member = await createCodexMember(hub, service, fakeCodex, "Coder", "test-model");
    const card = await hub.dispatchTicket({ commandId: "dispatch-p3", title: "API", goal: "检查 API 并生成报告", scope: "**", memberId: member.id, projectId: proj.id, connectionIds: [conn.id] });
    const done = await readyTkt(hub, card.id);
    hasAll(out.tools, CTX_T, REP_T, "kulo_connections", "kulo_connection_use", "kulo_browser", "kulo_desktop", "kulo_skill");
    no(out.tools, "kulo_memory_recall");
    no(out.tools, "kulo_living_summary");
    no(out.prompt, "ProjectError code");
    is(out.rec, -32602);
    no(out.tools, "kulo_memory_ingest");
    no(out.tools, COL);
    expect(out.reportError).toBeUndefined();
    expect(done.latestReport?.proposedFacts).toBeUndefined();
    eq([out.privCode, out.ingestErr, execConn.mock.calls.length, done.latestReport?.attachments?.[0]?.name], [-32602, -32602, 1, "summary.html"]);
    ([[out.cList, conn.id], [out.cUse, "secret_present=true"]] as const)
      .forEach(([val, sub]) => has(val, sub));
    no(out.cList, secret);
    no(out.cUse, secret);
    const hits = await hub.memoryRuntime.builtinMemory.store.recall("staged 默认启用", {
      callerRole: "worker", bank: "shared", projectId: proj.id, scopeFilter: "project", limit: 5,
    });
    expect(hits.some(h => h.content.includes("staged 默认启用"))).toBe(false);
  });

  it("never substitutes a same-named live file while the staged location is unknown", async () => {
    const pending = (run: ExternalAgentRun) => ({ ...run, stagedCwd: undefined });
    const f = await hubDispatchFx({
      roles: { [CC]: makeNativeRole(CC, { readOnly: false }) }, ack: pending, inspect: pending,
    });
    const root = j(f.dir, "live");
    writeTree(root, { "summary.html": "private-live-content" });
    const proj = await f.hub.projects.create({ commandId: "live", name: "Live", deviceId: CA, workspaceDir: root });
    const card = await f.dispatch("no-staged-cwd", { role: CC, projectId: proj.id, workspaceMode: "staged" });
    const run = await waitFor(() => f.reqs.find(r => r.taskId === card.id));
    expect(run.workspaceMode).toBe("staged");
    const pendingContext = await f.taskTool(run, CTX_T);
    expect(pendingContext).toMatchObject({ taskId: card.id, workspaceMode: "staged" });
    expect(pendingContext).not.toHaveProperty("workspaceDir");
    expect(pendingContext).not.toHaveProperty("stagedCwd");
    for (const path of ["summary.html", j(root, "summary.html")]) {
      await rej(f.taskTool(run, REP_T, {
        state: "ready", summary: "should not attach", files: [{ path }],
      }), "artifact_workspace_unavailable");
    }
    expect((await f.hub.harness.snapshot(KuloStateDoc, ctx))!.workerArtifacts?.[card.id]).toBeUndefined();
    await f.hub.stopTicket(card.id, "end fixture");
  });

  it("preserves in-flight steer & Claude cache instructions, isolates review packs & effectiveReadOnly", async () => {
    const ackGate = createGate();
    let [fin1, fin2, finRo, sId, roId] = [false, false, false, "", ""];
    const mkRole = (id: string, kind: "codex" | "claude-code", ex: Partial<RolePreset> = {}): RolePreset => makeRolePreset({
      id, provider: "native", modelId: kind === "codex" ? "gpt-5-codex" : "claude-sonnet", external: { kind, envId: "comp-a", verifiedAt: TS }, ...ex,
    });
    const f = await hubDispatchFx({
      envId: "comp-a", envCaps: ["worker-isolation", ...EXTERNAL_AGENT_NODE_CAPABILITIES], fallback: "OK", maxConcurrentWorkers: 2,
      roles: { [CC]: mkRole(CC, CC), "ro-codex": mkRole("ro-codex", "codex", { readOnly: true, allowSubagents: true }), "ro-claude": mkRole("ro-claude", CC, { readOnly: true }) },
      onRun: async (req) => {
        if (req.taskId === sId && req.runEpoch === 1) {
          await ackGate.promise;
        }
      },
      inspect: (r) => ((r.taskId === sId && !(r.runEpoch === 1 ? fin1 : fin2)) || (r.taskId === roId && !finRo) ? r : doneRun(r)),
    });
    const projDir = j(f.dir, "demo");
    fs.mkdirSync(projDir, { recursive: true });
    const proj = await f.hub.projects.create({ commandId: "p-c", name: "C", deviceId: "comp-a", workspaceDir: projDir });
    const up = (name: string, text: string, mimeType = "text/plain") => f.hub.uploads.saveUpload({ name, mimeType, bytes: Buffer.from(text) });
    const reqOf = (id: string) => f.reqs.find((r) => r.taskId === id);
    const sCard = await f.dispatch("d-steer", { role: CC, scope: "src/**", projectId: proj.id });
    sId = sCard.id;
    await waitFor(() => f.reqs.length === 1);
    const extraId = up("extra.txt", "EXTRA_NOTE").id;
    await f.hub.steerTicket({ commandId: "st-ack", ticketId: sCard.id, text: "INFLIGHT_STEER_SURVIVES", attachments: [{ id: extraId }] });
    ackGate.resolve();
    await waitFor(async () => Boolean((await tkt(f.hub, sCard.id))?.externalExecution?.stagedCwd));
    const req0 = f.reqs[0]!;
    const sCtx = (await f.taskTool(req0, CTX_T)) as Rec;
    is(sCtx.workspaceDir, sCtx.stagedCwd);
    expect(sCtx.workspaceDir).not.toBe(projDir);
    fin1 = true;
    await waitFor(() => f.reqs.length === 2);
    hasAll(f.reqs[1]!.prompt, "INFLIGHT_STEER_SURVIVES", "extra.txt");
    is(f.reqs[1]!.developerInstructions, req0.developerInstructions);
    fin2 = true;
    await readyTkt(f.hub, sCard.id);
    const sum = up("summary.md", "USER_SUMMARY", "text/markdown");
    const revCard = await f.dispatch("d-rev", { role: "ro-codex", scope: "src/**", projectId: proj.id, reviewTicketId: sCard.id, attachmentIds: [sum.id] });
    await readyTkt(f.hub, revCard.id);
    const revP = reqOf(revCard.id)!.prompt;
    is(fs.readFileSync(revP.match(/([^\s]+inputs\/01-summary\.md)/)![1]!, "utf8"), "USER_SUMMARY");
    has(fs.readFileSync(revP.match(new RegExp(`([^\\s]+inputs/review-${sCard.id}/[^\\s]+summary\\.md)`))![1]!, "utf8"), sCard.id);
    const roCard = await f.dispatch("d-ro", { role: "ro-codex", scope: "**" });
    roId = roCard.id;
    const roReq = await waitFor(() => reqOf(roCard.id));
    await rej(f.taskTool(roReq, "kulo_agents"), DEN);
    await rej(f.taskTool(roReq, COL, { request_id: "w1", agent_id: CC, goal: "Edit" }), DEN);
    has(String(((await f.taskTool(roReq, REP_T, { state: "ready", summary: "Done" })) as Rec).instruction ?? ""), "End your turn immediately");
    finRo = true;
    await readyTkt(f.hub, roCard.id);
  });

  it("alerts Watchdog on stalled run (exempting pending permissions) and recovers via interrupt+steer", async () => {
    const root = useTempDir();
    const fakeAgy = makeExecutable(root, "agy", "#!/bin/sh\necho 'agy 1.0.0'\n");
    const agyExt = { kind: AGY, envId: "local", executable: fakeAgy, verifiedAt: TS };
    const { hub } = await createHubFixture({
      fallback: "[WATCHDOG_OK]", enableLocalEnv: true, hubInit: { watchdogCheckIntervalMs: 40, watchdogStallMsOverride: 140 },
      config: { localEnvRoot: j(root, "workspace"), watchdogMinutes: 1, roles: { "agy-coder": makeRolePreset({ id: "agy-coder", external: agyExt }) } },
    });
    let runs = 0;
    const fake = createFakeAcpPipe({
      sessionIdPrefix: "acp-keep", autoFinish: false,
      onTurn: (turn) => {
        if (++runs === 1) {
          return turn.emitTool("Running slow grep");
        }
        turn.emitText("Recovered in resumed session.");
        turn.finish();
      },
    });
    bindExtSvc(hub, root, fake.pipeFactory);
    const watcher = await saveClientMember(hub, "Watcher", { ...mockChatClient(AGY), executable: fakeAgy, models: [{ id: "gemini-4-neon", name: "Neon" }] });
    const old = Date.now() - 10_000;
    await seedKuloTicket(hub, "local", "T-perm", {
      role: "agy-coder", status: "running", workspaceDir: j(root, "workspace", "table", "T-perm"), createdAt: old, updatedAt: old, startedRunningAt: old,
      externalExecution: { binding: agyExt, runId: "run-perm-1", lastActivityAt: old, pendingPermissions: [{ id: "p-1", title: "Approve?", choices: [{ id: "yes", label: "Yes" }] }] },
    });
    const ents = async (kind: string) => (await hub.rootConversation.entries({}, 100, undefined, ctx)).items.filter((e) => e.kind === kind);
    const card = await hub.dispatchTicket({ commandId: "d-st", title: "S", goal: "g", scope: "**", memberId: watcher.id });
    await waitFor(async () => {
      const ids = (await ents("kulo.worker_watchdog")).map((e) => (e.data as any)?.ticketId);
      return ids.includes(card.id) && !ids.includes("T-perm");
    });
    const insp = await hub.inspectWorker(card.id, ctx);
    mo(insp.external, { kind: AGY, sessionId: "acp-keep-1" });
    is(insp.recentEntries.some((e) => e.summary.includes("[tool] Running slow grep")), true);
    await hub.steerTicket({ commandId: "st-int", ticketId: card.id, text: "Skip grep.", interrupt: true }, ctx);
    const done = await readyTkt(hub, card.id, 2);
    eq([fake.sent.filter((m) => m.method === "session/new").length, fake.sent.find((m) => m.method === "session/resume")?.params?.sessionId], [1, "acp-keep-1"]);
    has(done.latestReport?.deliverable, "Recovered in resumed session.");
    await waitFor(async () => {
      const r = (await ents("kulo.worker_relay")).filter((e) => (e.data as any)?.ticketId === card.id);
      return r.length === 1 && (r[0]!.data as any).state === "ready";
    });
  });
});

function makeDriver(kind: ExternalDriverContext["binding"]["kind"], acpOpts: FakeAcpHarnessOptions = {}, ctxPatch: Partial<ExternalDriverContext> = {}) {
  const root = useTempDir();
  const [cwd, inputsDir] = [j(root, "work"), j(root, "inputs")];
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(inputsDir, { recursive: true });
  const fake = createFakeAcpPipe({
    codexModels: [{ id: "native-alias", model: "native-model", displayName: "Native", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }], serviceTiers: [{ id: "fast", name: "Fast", description: "Faster" }, { id: "ultrafast", name: "Ultra Fast", description: "Fastest" }], defaultServiceTier: "default" }],
    configOptions: [cfgOpt("model", "model", [["native-model", "Native"]], "native-model"), cfgOpt("thinking", "thought_level", [["high", "High"]])],
    ...acpOpts,
  });
  const events: Array<[string, string]> = [];
  const dCtx: ExternalDriverContext = {
    binding: { kind, envId: "local" }, executable: EXE, cwd, prompt: "native task", timeoutMs: 10_000,
    readOnly: false, controlRoot: j(root, "control"), inputsDir, servers: [],
    event: vi.fn((t, x) => events.push([t, x])), activity: vi.fn(), session: vi.fn(),
    submitted: vi.fn(), complete: vi.fn(), permission: vi.fn(async () => "0"), pipe: fake.pipeFactory, ...ctxPatch,
  };
  return {
    root, cwd, inputsDir, fake, ctx: dCtx, events,
    sent: (m: string) => fake.sent.filter((x) => x.method === m),
    sentParams: (m: string) => fake.sent.find((x) => x.method === m)?.params,
    hasMethod: (m: string) => fake.sent.some((x) => x.method === m),
    rpc: async (id: number, method: string, params: unknown) => (fake.emit({ jsonrpc: "2.0", id, method, params }), waitFor(() => fake.sent.find((m) => m.id === id && !m.method))),
  };
}

async function runDrv(kind: ExternalDriverContext["binding"]["kind"], acpOpts: FakeAcpHarnessOptions = {}, ctxPatch: Partial<ExternalDriverContext> = {}, probe?: boolean) {
  const f = makeDriver(kind, acpOpts, ctxPatch);
  const res = kind === "codex" ? await connectCodex(f.ctx, probe) : await connectAcp(f.ctx, probe);
  registerCleanup(() => res.driver.close());
  return { ...f, res };
}

describe("Tri-state effort capability, xhigh & ACP telemetry", () => {
  it("resolves tri-state effort policy, ACP modelState/suffix variants & settings cleanup", () => {
    const allEff = ["low", "medium", "high", "xhigh"];
    eq(FALLBACK_EXTERNAL_EFFORTS.antigravity, allEff);
    const siblings: ExternalAgentModelInfo[] = [{ id: "claude-opus", name: "Claude Opus", efforts: ["low", "high", "xhigh"] }, { id: "orchestrator-neon", name: "Orchestrator (Neon)" }];
    ([
      [{ efforts: ["low", "high", "xhigh"], effortCapability: "supported" as const }, undefined, { capability: "supported", showSelector: true, efforts: ["low", "high", "xhigh"], usesFallback: false }],
      [{ effortCapability: "unsupported" as const }, undefined, { capability: "unsupported", showSelector: false, efforts: [], usesFallback: false }],
      [{ effortCapability: "unknown" as const }, undefined, { capability: "unknown", showSelector: true, efforts: allEff, usesFallback: true }],
      [siblings[1], siblings, { capability: "unsupported", showSelector: false, efforts: [], usesFallback: false }],
    ] as const).forEach(([m, sibs, exp]) => eq(resolveExternalModelEffortPolicy(m, AGY, sibs), exp));

    const agyState = extractModelsFromAcpModelState({
      currentModelId: "claude-opus?thinkingLevel=high",
      availableModels: [
        ...varModels("claude-opus", "Claude Opus", "?thinkingLevel=", allEff),
        { modelId: "orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    });
    eq(agyState.models, [
      { id: "claude-opus", name: "Claude Opus", efforts: allEff, effortCapability: "supported", isDefault: true },
      { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },
    ]);
    eq(
      extractModelsFromAcpModelState({ availableModels: [{ modelId: "solo", name: "Solo", _meta: { supportsReasoningEffort: false } }] }).models,
      [{ id: "solo", name: "Solo", effortCapability: "unsupported" }],
    );
    eq(
      extractModelsFromAcpModelState({ availableModels: [{ modelId: "plain", name: "Plain" }] }).models,
      [{ id: "plain", name: "Plain", effortCapability: "unknown" }],
    );

    const cfg = modelsFromConfig({
      configOptions: [
        cfgOpt("model", "model", [
          ["gemini-4-neon", "Gemini 4 Neon"], ["gemini-4-carbon", "Gemini 4 Carbon"],
          ["gemini-4-hydrogen", "Gemini 4 Hydrogen"], ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
        ], "gemini-4-carbon"),
        cfgOpt("thought_level", "thought_level", ["low", "medium", "high"], "high"),
        cfgOpt("mode", "mode", [], "plan"),
      ],
      modes: { currentModeId: "legacy" },
      models: {
        currentModelId: "gemini-4-carbon-high",
        availableModels: [
          ...varModels("gemini-4-neon", "Gemini 4 Neon", "-", allEff),
          ...varModels("gemini-4-carbon", "Gemini 4 Carbon", "-", ["low", "medium", "high"]),
          ...varModels("gemini-4-hydrogen", "Gemini 4 Hydrogen", "-", ["high", "xhigh"]),
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
    });
    const byId = (id: string) => cfg.models.find((m) => m.id === id);
    eq([
      cfg.currentModeId, byId("gemini-4-neon")?.efforts, byId("gemini-4-hydrogen")?.efforts,
      byId("gemini-4-carbon")?.isDefault, byId("gemini-pro-orchestrator-neon")?.effortCapability,
    ], ["plan", allEff, ["high", "xhigh"], true, "unsupported"]);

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
    const modelOpts: Array<[string, string]> = [["claude-opus", "Opus"], ["orchestrator-neon", "Orch"]];
    const agyHandlers = {
      "session/new": () => ({
        sessionId: "agy-s1",
        configOptions: [cfgOpt("model", "model", modelOpts, "claude-opus"), cfgOpt("thought_level", "thought_level", ["low", "medium", "high", "xhigh"])],
        models: { currentModelId: "claude-opus?thinkingLevel=high", availableModels: [...varModels("claude-opus", "Opus", "?thinkingLevel=", ["low", "xhigh"]), { modelId: "orchestrator-neon", name: "Orch" }] },
      }),
      "session/set_config_option": (msg: { params?: Rec }) =>
        msg.params?.configId === "model" && msg.params?.value === "orchestrator-neon"
          ? { configOptions: [cfgOpt("model", "model", modelOpts, "orchestrator-neon")] } : {},
    };
    const runAgy = async (modelId: string, thinkingLevel: string) => {
      const d = await runDrv(AGY, { handlers: agyHandlers }, { modelId, thinkingLevel, trustMode: "trusted", permission: vi.fn(async () => "allow") }, false);
      is(d.hasMethod("session/set_mode"), false);
      return { d, cfgs: d.sent("session/set_config_option").map((m) => m.params) };
    };
    eq((await runAgy("claude-opus", "xhigh")).cfgs, [{ sessionId: "agy-s1", configId: "model", value: "claude-opus" }, { sessionId: "agy-s1", configId: "thought_level", value: "xhigh" }]);
    const orch = await runAgy("orchestrator-neon", "high");
    eq(orch.cfgs, [{ sessionId: "agy-s1", configId: "model", value: "orchestrator-neon" }]);
    called(orch.d.ctx.submitted);

    const [usages, modes]: [Rec[], Rec[]] = [[], []];
    const permFn = vi.fn(async () => "allow");
    const tel = await runDrv(AGY, {
      autoFinish: false,
      handlers: {
        "session/resume": (_m, pipe) => {
          ([
            ["foreign", { sessionUpdate: "usage_update", used: 99999, size: 100000 }], ["foreign", { sessionUpdate: "current_mode_update", currentModeId: "rogue" }],
            ["sess-r", { sessionUpdate: "usage_update", used: 0, size: 200000 }], ["sess-r", { sessionUpdate: "current_mode_update", currentModeId: "plan" }],
          ] as const).forEach(([sid, u]) => pipe.emit(updFrame(sid, u)));
          return { sessionId: "sess-r", modes: { currentModeId: "default" }, configOptions: [cfgOpt("model", "model", [["claude-opus", "Opus"]], "claude-opus")] };
        },
        "session/set_config_option": (_m, pipe) => (pipe.emit(updFrame("sess-r", { sessionUpdate: "usage_update", used: 1200, size: 0 })), {}),
      },
    }, { modelId: "claude-opus", sessionId: "sess-r", runEpoch: 2, permission: permFn, contextUsage: (u, s) => usages.push({ ...u, ...s }), sessionMode: (mode, s) => modes.push({ mode, ...s }) }, false);
    len(usages, 2);
    mo(usages[0], { usedTokens: 0, contextWindow: 200_000, percent: 0, sessionId: "sess-r", runEpoch: 2 });
    mo(usages[1], { usedTokens: 1200, sessionId: "sess-r", runEpoch: 2 });
    eq([usages[1]?.percent, modes], [undefined, [{ envId: "local", mode: "plan", sessionId: "sess-r", runEpoch: 2 }]]);
    const refused = await tel.rpc(501, "session/request_permission", { sessionId: "unknown-subagent", ...acpPerm("sub-1", "rm -rf") });
    mo(refused.error, { code: -32603, message: expect.stringMatching(/Client refused/i) });
    called(permFn, 0);
  });

  it("avoids Env/Hub telemetry write amplification, filters stale packets & protects ~/.agents", async () => {
    const baseRun: ExternalAgentRun = { id: R2, taskId: "T-1", runEpoch: 2, kind: AGY, sessionId: "sess-2", state: "running", text: "", events: [], permissions: [], nextSequence: 1 };
    eq([isExternalAgentResponse({ type: "run", run: { ...baseRun, contextUsage: { usedTokens: 0, updatedAt: 100 }, activeSessionMode: "plan" } }), isExternalAgentResponse({ type: "run", run: { ...baseRun, contextUsage: { usedTokens: 10, percent: 50, updatedAt: 100 } } })], [true, false]);
    ([
      [{ usedTokens: 0, contextWindow: 128_000, updatedAt: 1 }, { usedTokens: 0, contextWindow: 128_000, percent: 0, updatedAt: 1 }],
      [{ usedTokens: 500, contextWindow: -10, updatedAt: 1 }, { usedTokens: 500, updatedAt: 1 }],
      [{ usedTokens: -1, contextWindow: 1000, updatedAt: 1 }, undefined],
    ] as const).forEach(([inp, exp]) => eq(normalizeExternalContextUsage(inp), exp));

    const root = useTempDir();
    const cwd = j(root, "work");
    fs.mkdirSync(cwd);
    const fake = createFakeAcpPipe({ autoFinish: false, handlers: { "session/new": () => ({ sessionId: "agy-live-1", modes: { currentModeId: "default" } }) } });
    const { svc } = mkExtSvc(root, { sub: "private", pipeFactory: fake.pipeFactory });
    const insp = async () => {
      const r = await svc.request({ operation: "inspect", runId: "kulo:external:T-10:1" });
      return r.type === "run" ? r.run : undefined;
    };
    await svc.request({ operation: "run", binding: { kind: AGY, envId: "local", executable: EXE }, taskId: "T-10", runEpoch: 1, requestId: "kulo:external:T-10:1", prompt: "hi", cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000 });
    await waitFor(async () => (await insp())?.state === "running");
    fake.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } }, "agy-live-1");
    await waitFor(async () => (await insp())?.events.some((e) => e.text === "Thinking..."));
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    [2500, 5000, 7500].forEach((used) => fake.emitUpdate({ sessionUpdate: "usage_update", used, size: 100_000 }, "agy-live-1"));
    fake.emitUpdate({ sessionUpdate: "usage_update", used: 999_999, size: 1_000_000 }, "old-sess");
    await waitFor(async () => (await insp())?.contextUsage?.usedTokens === 7500);
    called(writeSpy, 0);
    writeSpy.mockRestore();

    const cache = new ExternalTelemetryCache();
    ([[2, "sess-2", 4000, 2, 200, "plan", true], [1, "sess-1", 99_999, 50, 999, undefined, false], [2, "old", 88_888, 44, 999, undefined, false], [2, "sess-2", 1000, 1, 100, undefined, false]] as const)
      .forEach(([ep, sid, used, pct, at, mode, exp]) => is(cache.update({
        ticketId: "T-1", envId: "mac-1", runEpoch: ep, sessionId: sid,
        contextUsage: { usedTokens: used, contextWindow: 200_000, percent: pct, updatedAt: at },
        ...(mode ? { activeSessionMode: mode } : {}),
      }).changed, exp));
    eq([cache.get("T-1", { envId: "mac-1", runEpoch: 2, sessionId: "sess-2" })?.activeSessionMode, cache.get("T-1", { envId: "mac-1", runEpoch: 1 })], ["plan", undefined]);

    const ticket: TicketRecord = {
      id: "T-1", commandId: "c1", title: "T", goal: "G", scope: "S", role: "agy", status: "running", envId: "mac-1", workspaceDir: "/tmp/work", workerConversationId: 1, runEpoch: 2, createdAt: 1, updatedAt: 1,
      externalExecution: { binding: { kind: AGY, envId: "mac-1" }, runId: R2, sessionId: "sess-2", lastSequence: 0, pendingPermissions: [], phase: "investigating" },
    };
    const beforeSnap = js(ticket);
    applyExternalRunSnapshotToTicket(ticket, { ...baseRun, phase: "investigating", contextUsage: { usedTokens: 8000, contextWindow: 200_000, percent: 4, updatedAt: 300 }, activeSessionMode: "plan" }, 2, (v) => v);
    is(js(ticket), beforeSnap);
    const sentinel = "sk-test-sentinel-secret-9876543210";
    const redact = (v: string) => v.split(sentinel).join("[已隐藏]");
    applyExternalRunSnapshotToTicket(ticket, { ...baseRun, state: "completed", phase: "responding", contextUsage: { usedTokens: 0, updatedAt: 400 }, activeSessionMode: `mode-${sentinel}` }, 2, redact);
    const { models } = createScriptedModels({ provider: "test", modelId: "m1" });
    const harness = await Harness.open(wrapRedactedStorage(new MemoryStorage(), redact), { models, registry: createRegistry() }, ctx);
    registerCleanup(() => harness.close(ctx));
    await harness.commit(async (tx) => void ((await tx.doc(KuloStateDoc)).tickets[ticket.id] = clone(ticket)), ctx);
    const saved = (await harness.snapshot(KuloStateDoc, ctx))?.tickets[ticket.id];
    eq(saved?.externalExecution?.contextUsage, { usedTokens: 0, updatedAt: 400 });
    no(saved?.externalExecution?.activeSessionMode, sentinel);

    has(defaultProtectedPaths("/tmp/fh"), "/tmp/fh/.agents");
    const home = os.homedir();
    const skillPath = j(home, ".agents", "skills", "demo", "SKILL.md");
    ([[skillPath, false, AGY, false], [skillPath, true, AGY, true], [j(home, ".agents", "skills", "auth.json"), false, AGY, true], [j(home, ".agents", "config.json"), false, AGY, true], [skillPath, false, "grok", true]] as const)
      .forEach(([p, wr, kind, exp]) => is(isProtectedAcpPath(p, wr, kind), exp));
    const sbState = useTempDir();
    has(buildWorkerSandboxProfile({ writablePaths: [cwd], executable: EXE, protectedPaths: [sbState] }), j(home, ".agents").replace(/\\/g, "/"));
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
    is(allSkills.some((s) => s.id === "poisoned-skill" || s.name === "poisoned-skill"), false);
  });
});

describe("External agent quota validation, probes & passive hooks", () => {
  it("validates quota schemas, scrubs PII, parses Claude usage/rate-limits & isolates options", () => {
    eq([isExternalAgentRequest({ operation: "quota", binding: loc("codex") }), isExternalAgentRequest({ operation: "quota", binding: loc("codex"), extra: 1 })], [true, false]);
    const w5 = { id: "p", label: "5h" };
    const valid: ExternalAgentQuotaProbeResult = {
      kind: "codex", status: "ok", source: "live", fetchedAt: TS, planLabel: "Plus", ordinaryUsageAllowed: true,
      windows: [{ id: "codex:primary", label: "5h", usedPercent: 0, windowMinutes: 300, resetsAt: TS + 3_600_000, severity: "normal" }],
      credits: { hasCredits: true, unlimited: false, balanceText: "$12.50" },
    };
    eq([isValidQuotaProbeResult(valid), isExternalAgentResponse({ type: "quota", quota: valid }), isExternalAgentResponse({ type: "quota", quota: valid, leaked: true })], [true, true, false]);
    [
      { ...valid, email: "a@b.com" }, { ...valid, windows: [{ ...w5, usedPercent: Number.NaN }] },
      { ...valid, windows: [{ ...w5, usedPercent: 101 }] }, { ...valid, windows: [{ id: "p", label: "5h\n", usedPercent: 10 }] },
      { ...valid, windows: Array.from({ length: 17 }, (_, i) => ({ id: `w${i}`, label: "5h", usedPercent: 1 })) }, { ...valid, credits: { hasCredits: true, balanceText: "alice@corp.com" } },
    ].forEach((bad) => is(isValidQuotaProbeResult(bad), false));
    const clean = sanitizeQuotaError("Auth error for alice@corp.com at /Users/alice/.claude/settings.json (123e4567-e89b-12d3-a456-426614174000) key sk-1234567890abcdef1234567890\nnext")!;
    hasAll(clean, "[email]", "[path]", "[id]");
    noRe(clean, /alice@corp|\/Users\/alice|sk-1234567890|[\r\n]/);
    ([
      ["codex", "plus", "Plus"], ["codex", "unknown", undefined], [CC, "max", "Max"], [CC, "custom_org", undefined],
      [CC, "constructor", undefined], ["codex", "toString", undefined], ["constructor" as never, "pro", undefined],
    ] as const)
      .forEach(([k, raw, exp]) => is(normalizeQuotaPlanLabel(k, raw), exp));
    is(normalizeQuotaTimestampMs("2026-02-28T10:00:00Z"), 1772272800000);
    for (const badTs of ["2026-02-31T10:00:00Z", "2026-02-29T10:00:00Z", "2026-04-31T08:00:00+08:00"]) {
      is(normalizeQuotaTimestampMs(badTs), undefined);
    }
    eq([formatQuotaCurrencyAmount(1250, "USD"), formatQuotaCurrencyAmount(500, "JPY")], ["$12.50", "¥500"]);

    const active = parseClaudeControlUsageResponse({
      subscription_type: "max", rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42.4, resets_at: "2026-11-22T10:00:00Z" }, seven_day: { utilization: 61, resets_at: "2026-11-29T00:00:00Z" },
        model_scoped: [{ display_name: "Opus", utilization: 85, resets_at: "2026-11-29T00:00:00Z" }],
        extra_usage: { is_enabled: true, used_credits: 360, monthly_limit: 2000, utilization: 18, currency: "USD" },
      },
    }, TS);
    eq(active.windows.map((w) => [w.id, w.usedPercent, w.severity]), [["five_hour", 42, "normal"], ["seven_day", 61, "normal"], ["model:opus", 85, "warning"]]);
    mo(active.credits!, { hasCredits: true, isExtraUsage: true, balanceText: "$3.60 / $20.00" });

    const overage = parseClaudeRateLimitEvent({ status: "rejected", rateLimitType: "five_hour", utilization: 1.08, resetsAt: 1_760_000_000, isUsingOverage: true }, TS)!;
    mo(overage.windows[0], { id: "five_hour", usedPercent: 100, severity: "exhausted" });
    const unified = parseClaudeRateLimitEvent({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1_760_000_100 }, seven_day: { utilization: 0.81, resetsAt: 1_760_500_000 } } }, TS)!;
    eq(unified.windows.map((w) => [w.id, w.usedPercent, w.severity]), [["five_hour", 42, "normal"], ["seven_day", 81, "warning"]]);
    const merged = mergeQuotaProbeResults(active, overage);
    eq([merged.windows.find((w) => w.id === "five_hour")?.usedPercent, merged.windows.find((w) => w.id === "seven_day")?.usedPercent], [100, 61]);
    mo(quotaClaudeOptions("/usr/local/bin/claude", "/tmp/kulo-quota"), { settingSources: ["user"], permissionMode: "default", strictMcpConfig: true, mcpServers: {}, tools: [], settings: { disableAllHooks: true } });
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
              codex: { limitId: "codex", primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_760_000_100 }, secondary: { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1_760_600_000 }, credits: { hasCredits: true, unlimited: false, balance: "12.5" } },
            },
          };
        },
      },
    });
    const probeOpts = (pipeFactory: typeof codexFake.pipeFactory) => ({ executable: EXE, cwd: root, controlRoot: j(root, "ctrl"), pipeFactory });
    const cRes = await probeCodexQuota(probeOpts(codexFake.pipeFactory));
    eq([codexFake.latestPipe?.options.args, cRes.planLabel, cRes.windows.map((w) => [w.id, w.usedPercent, w.severity])], [["app-server", "-c", "mcp_servers={}"], "Plus", [["codex:primary", 42, "normal"], ["codex:secondary", 83, "warning"], ["spark:primary", 15, "normal"]]]);
    noJs(cRes, "hidden@example.com");

    const apiKeyFake = createFakeAcpPipe({ codexAccount: { type: "apiKey" } });
    const apiRes = await probeCodexQuota(probeOpts(apiKeyFake.pipeFactory));
    eq([apiRes.status, apiKeyFake.sent.some((m) => m.method === "account/rateLimits/read")], ["api_key_billing", false]);

    const observed: ExternalAgentQuotaProbeResult[] = [];
    const passive = await runDrv("codex", {}, { quota: (q) => observed.push(q) });
    passive.fake.emit({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1_760_000_000 } } } });
    passive.fake.completeCodexTurn();
    eq([observed[0]?.windows[0]?.usedPercent, passive.hasMethod("account/rateLimits/read")], [55, false]);

    const noPipe = async () => boom("no spawn");
    const gBase = { executable: EXE, cwd: root, pathEnv: "", runtimePaths: [] as string[] };
    mo(await probeGrokQuota({ ...gBase, pipeFactory: noPipe, hasApiKey: false, runner: async () => ({ code: 0, stdout: "Usage limits are managed by your team.\n", stderr: "" }) }), { kind: "grok", status: "ok", planLabel: "Team", windows: [] });
    is((await probeGrokQuota({ ...gBase, pipeFactory: noPipe, hasApiKey: true, runner: async () => ({ code: 1, stdout: "", stderr: "Error: not signed in" }) })).status, "api_key_billing");
    const grokPipe = createFakeAcpPipe({ handlers: { "_x.ai/billing": () => ({ subscriptionTier: "supergrok", config: { creditUsagePercent: 37.6, currentPeriod: { end: "2026-11-23T00:00:00Z" } } }) } });
    const gFall = await probeGrokQuota({ ...gBase, pipeFactory: grokPipe.pipeFactory, hasApiKey: false, runner: async () => ({ code: 1, stdout: "", stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead." }) });
    mo(gFall, { status: "ok", planLabel: "SuperGrok" });
    mo(gFall.windows[0], { id: "period", usedPercent: 38 });
    is((await probeClaudeQuota({ executable: EXE, cwd: root, controlRoot: j(root, "ctrl"), queryFn: (() => ({ initializationResult: async () => ({}), close: () => {} })) as never })).status, "unavailable");

    let sdkCalled = false;
    const { svc, reg } = mkExtSvc(root, {
      sub: "",
      claudeAuthStatus: async () => ({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }),
      claudeQuotaProbe: async () => ((sdkCalled = true), { kind: CC, status: "ok", source: "live", fetchedAt: Date.now(), windows: [] }),
    });
    mo(await svc.request({ operation: "quota", binding: exe(CC) }), { type: "quota", quota: { status: "api_key_billing" } });
    is(sdkCalled, false);
    mo(await svc.request({ operation: "quota", binding: loc(AGY) }), { type: "quota", quota: { kind: AGY, status: "unsupported", windows: [] } });

    const writeReceipt = (runId: string, latestQuota: unknown) => writeJson(j(svc.rootDir, `${sha(Buffer.from(runId))}.json`), {
      version: 1, fingerprint: runId, cwd: root, executable: EXE, readOnly: true,
      run: { id: runId, taskId: runId, runEpoch: 1, kind: "codex", state: "completed", text: "ok", events: [], permissions: [], nextSequence: 1, quiescent: true, latestQuota },
    });
    writeReceipt("run-corrupt", { kind: "codex", status: "ok", source: "passive_run", fetchedAt: 1, windows: [{ id: "p", label: "5h", usedPercent: null }] });
    writeReceipt("run-valid", { kind: "codex", status: "ok", source: "passive_run", fetchedAt: 1000, windows: [{ id: "p", label: "5h", usedPercent: 30 }] });
    const { svc: svc2 } = mkExtSvc(root, { projectRegistry: reg });
    const healed = await svc2.request({ operation: "inspect", runId: "run-corrupt" });
    eq([isExternalAgentResponse(healed), healed.type === "run" ? healed.run.latestQuota : "bad"], [true, undefined]);
    const [full, compact] = await Promise.all([svc2.request({ operation: "inspect", runId: "run-valid" }), svc2.request({ operation: "inspect", runId: "run-valid", compact: true })]);
    eq([full.type === "run" && full.run.latestQuota?.windows[0]?.usedPercent, compact.type === "run" && compact.run.latestQuota], [30, undefined]);
  });
});

describe("ExternalAgentQuotaService caching, Hub HTTP & WS capability guards", () => {
  it("enforces TTL, tiered cooldowns, failure retention, Singleflight, passive merge & eviction", async () => {
    let nowMs: number = TS;
    let connState: "online" | "reconnecting" | "offline" = "online";
    let envCaps = ["external-agents", Q_CAP];
    let clients: ExternalClientConnection[] = [
      { id: "codex:local", ...loc("codex"), models: [], updatedAt: 1 },
      { id: `${CC}:remote`, kind: CC, envId: "remote", models: [], updatedAt: 1 },
      { id: `${AGY}:local`, ...loc(AGY), models: [], updatedAt: 1 },
    ];
    let [codexCalls, codexMode, releaseSlow]: [number, "ok" | "fail" | "unauth", (() => void) | undefined] = [0, "ok", undefined];
    const envs: Record<string, EnvNodeDescriptor> = { local: makeEnvDescriptor({ id: "local", capabilities: ["external-agents", Q_CAP] }), remote: makeEnvDescriptor({ id: "remote", kind: "reverse-ws", capabilities: envCaps }) };
    const service = new ExternalAgentQuotaService({
      getClients: () => clients,
      getEnvDescriptor: (id) => (id === "remote" ? { ...envs.remote!, capabilities: envCaps } : envs[id]),
      getEnvConnectionState: (id) => (id === "remote" ? connState : "online"),
      now: () => nowMs,
      requestQuota: async (_id, binding) => {
        if (binding.kind !== "codex") {
          return qRes(CC, "ok", nowMs, { planLabel: "Max" });
        }
        codexCalls += 1;
        if (releaseSlow) {
          const cb = releaseSlow;
          releaseSlow = undefined;
          cb();
          await new Promise((r) => setTimeout(r, 25));
        }
        if (codexMode === "fail") {
          boom("upstream 429 for user@corp.com");
        }
        if (codexMode === "unauth") {
          return qRes("codex", "unauthenticated", nowMs);
        }
        return qRes("codex", "ok", nowMs, { planLabel: "Plus", windows: [{ id: "codex:primary", label: "5h", usedPercent: 30 + codexCalls, severity: "normal" }] });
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

    const step = async (dt: number, opts: { clientId?: string; force: boolean }) => ((nowMs += dt), service.refresh(opts));
    await step(0, { force: false });
    is(codexCalls, 1);
    await step(60_000, { force: false });
    is(codexCalls, 1);
    await step(0, { clientId: "codex:local", force: true });
    is(codexCalls, 2);
    await step(5_000, { clientId: "codex:local", force: true });
    is(codexCalls, 2);

    codexMode = "fail";
    await step(11_000, { clientId: "codex:local", force: true });
    mo(item("codex:local"), { status: "ok", refreshError: expect.stringContaining("[email]") });
    is(item("codex:local")?.windows[0]?.usedPercent, 32);
    codexMode = "unauth";
    await step(3_500, { clientId: "codex:local", force: true });
    is(item("codex:local")?.status, "unauthenticated");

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
    eq([ingest(loc("codex"), -10_000), ingest(exe("codex", { executable: "/x" }), 1000), ingest(loc("codex"), 1000, [{ id: "codex:secondary", label: "7d", usedPercent: 77 }])], [false, false, true]);
    eq(item("codex:local")?.windows.map((w) => w.id), ["codex:primary", "codex:secondary"]);

    clients = clients.filter((c) => c.id !== "codex:local");
    service.reconcileClients(clients);
    is(item("codex:local"), undefined);
    eq(deriveConnectedExternalClients({ codex: { ...makeRolePreset({ id: "codex" }), external: loc("codex") } }, { [`${AGY}:local`]: { id: `${AGY}:local`, ...loc(AGY), models: [], updatedAt: 1 } }).map((c) => c.id), [`${AGY}:local`, "codex:local"]);
  });

  it("serves quota HTTP routes with CSRF guards & validates WS capability and cross-type rejection", async () => {
    const f = await createHubFixture({ http: true });
    const api = f.api!;
    const getRes = await api.get<{ serverTime: number; items: unknown[] }>("/api/external-clients/quotas");
    eq([getRes.status, getRes.headers.get("cache-control"), Array.isArray(getRes.data.items)], [200, "no-store", true]);
    for (const [body, headers, status] of [[{}, { "sec-fetch-site": "cross-site" }, 403], [{}, { origin: "https://evil.example" }, 403], [{ force: true }, { origin: f.server!.url }, 200]] as const) {
      is((await api.post("/api/external-clients/quotas/refresh", body, { headers })).status, status);
    }
    const manager = new EnvManager({ localRootDir: useTempDir(), authToken: "bridge-tok", envTokens: { "peer-1": "peer-sec-1" }, workerEnvIds: ["peer-1"] });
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
    mo(await manager.requestExternalAgent("peer-1", { operation: "quota", binding: { kind: AGY, envId: "peer-1" } }), { type: "quota", quota: { kind: AGY, status: "unsupported" } });

    manager.setDeviceCredential("peer-rogue", "rogue-sec");
    const rogue = await connectWsClient(wsUrl, { token: "bridge-tok" });
    rogue.send({ type: "env.register", envId: "peer-rogue", name: "Rogue", rootDir: peerRoot, platform: "darwin", arch: "arm64", token: "rogue-sec", capabilities: ["external-agents", Q_CAP] });
    await waitFor(() => manager.getEnvDescriptor("peer-rogue")?.online === true);
    rogue.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as { type?: string; requestId?: string };
      if (msg.type === "hub.external_agent_request" && msg.requestId) {
        rogue.send({ type: "env.external_agent_result", requestId: msg.requestId, result: qRes("codex", "ok", Date.now()) });
      }
    });
    await expect(manager.requestExternalAgent("peer-rogue", { operation: "inspect", runId: "run-xyz" })).rejects.toThrow("Invalid external agent response");
  });
});

function flavorRunReq(cwd: string, patch: Partial<NativeRunReq> = {}): NativeRunReq {
  return { operation: "run", binding: exe("codex"), taskId: "T-1", runEpoch: 1, requestId: R1, prompt: "Check source", cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000, ...patch };
}

function makeEnvService(acpOpts: FakeAcpHarnessOptions = {}, extra: ExtSvcOpts = {}) {
  const root = useTempDir();
  const cwd = j(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const registry = mkReg(root, "local", "private");
  const fake = createFakeAcpPipe({
    autoFinish: false,
    configOptions: [cfgOpt("model", "model", [['["deepseek","deepseek-chat"]', "DS"]]), cfgOpt("reasoning_effort", "thought_level", [["high", "High"]])],
    ...acpOpts,
  });
  const mkSvc = (ov: ExtSvcOpts = {}) => mkExtSvc(root, { projectRegistry: registry, pipeFactory: fake.pipeFactory, ...extra, ...ov }).svc;
  const service = mkSvc();
  const insp = async (id = R1, s = service) => {
    const r = await s.request({ operation: "inspect", runId: id });
    return r.type === "run" ? r.run : boom("Expected run");
  };
  return {
    root, cwd, registry, fake, service, mkSvc, insp,
    run: (patch: Partial<NativeRunReq> = {}, dir = cwd) => service.request(flavorRunReq(dir, patch)),
    probe: (kind: ExternalDriverContext["binding"]["kind"], executable = EXE, s = service) => s.request({ operation: "probe", binding: loc(kind, { executable }) }),
  };
}

describe("Native Codex, Claude Code & ACP drivers", () => {
  it("binds shortcut approvals to actual ACP arguments and an unchanged, unaliased workspace file", async () => {
    const s = makeEnvService(), doc = j(s.cwd, "README.md"), outside = j(s.root, "README.md");
    writeFile(doc, "Project"); writeFile(outside, "Outside");
    await s.run({ binding: exe("dsh"), readOnly: false });
    await waitFor(() => s.fake.sent.some(m => m.method === "session/prompt"));
    const ask = async (id: number, rawInput: Rec) => {
      s.fake.emit({ id, method: "session/request_permission", params: {
        sessionId: "acp-sess-1", toolCall: { toolCallId: String(id), title: "Read", kind: "read", name: "Read", rawInput },
        options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }],
      } });
      await waitFor(async () => (await s.insp()).permissions.length === id);
      return (await s.insp()).permissions.at(-1)!;
    };
    const first = await ask(1, { path: "README.md" });
    is(first.verifiedReadPath, "README.md");
    expect(first.operationHash).toMatch(/^[a-f0-9]{64}$/);
    const response = { operation: "respond" as const, runId: R1, permissionId: first.id, choiceId: "yes" };
    await rej(s.service.request({ ...response, operationHash: "0".repeat(64) }), /no longer active/);
    is((await ask(2, { path: outside })).verifiedReadPath, undefined);
    is((await ask(3, { path: "README.md", command: "other" })).verifiedReadPath, undefined);
    fs.unlinkSync(doc);
    fs.symlinkSync(outside, doc);
    is((await ask(4, { path: "README.md" })).verifiedReadPath, undefined);
    await rej(s.service.request({ ...response, operationHash: first.operationHash }), /target has changed/);
    await s.service.request({ operation: "cancel", runId: R1 });
  });

  it("handles Codex defaults, probe, serviceTier, approval, heartbeats, user input & validation", async () => {
    const f = await runDrv("codex");
    mo(f.fake.latestPipe?.options, { args: ["app-server"], isolated: false, env: {} });
    eq(f.sentParams("thread/start"), { cwd: f.cwd });
    eq(f.sentParams("turn/start"), { threadId: f.fake.latestThreadId, cwd: f.cwd, input: [{ type: "text", text: "native task", text_elements: [] }] });
    ["permissionProfile/list", "config/read", "account/read", "model/list"].forEach((m) => is(f.hasMethod(m), false));
    const tid = f.fake.latestThreadId;
    f.fake.emit({ method: "item/reasoning/summaryTextDelta", params: { threadId: tid, delta: "hmm" } });
    f.fake.emit({ method: "item/commandExecution/outputDelta", params: { threadId: tid, delta: "test" } });
    cWith(f.ctx.activity, "Reasoning...");
    cWith(f.ctx.activity, "Executing...");
    f.fake.emit({ method: "item/completed", params: { threadId: tid, item: { type: "agentMessage", text: "Fallback" } } });
    cEq(f.events, ["message", "Fallback"]);
    const p = await runDrv("codex", {}, {}, true);
    eq([p.hasMethod("model/list"), p.hasMethod("account/read"), p.res.authenticated], [true, true, true]);

    const decisions = ["decline", { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } }];
    const permission = vi.fn(async () => "1");
    const clarification = vi.fn(async () => [{ questionId: "q1", optionIndex: 1 }]);
    const tuned = await runDrv("codex", {}, { modelId: "native-model", thinkingLevel: "high", serviceTier: "ultrafast", permission, clarification });
    mo(tuned.res.models[0], { id: "native-model", defaultServiceTier: "default" });
    mo(tuned.sentParams("thread/start"), { model: "native-model", serviceTier: "ultrafast" });
    mo(tuned.sentParams("turn/start"), { model: "native-model", effort: "high", serviceTier: "ultrafast" });
    eq((await tuned.rpc(700, "item/commandExecution/requestApproval", { threadId: tuned.fake.latestThreadId, command: "node build.js", availableDecisions: decisions })).result, { decision: decisions[1] });
    const approvals = permission.mock.calls.length;
    eq((await tuned.rpc(701, "item/tool/requestUserInput", { threadId: tuned.fake.latestThreadId, questions: [{ id: "q1", header: "Target", question: "Pick?", options: [{ label: "A" }, { label: "B" }] }] })).result, { answers: { q1: { answers: ["B"] } } });
    eq([permission.mock.calls.length, clarification.mock.calls.length], [approvals, 1]);
    for (const [patch, err] of [[{ modelId: "native-model", serviceTier: "bad" }, "service tier"], [{ thinkingLevel: "unsupported" }, "thinking level"]] as const) {
      const bad = makeDriver("codex", {}, patch);
      await rej(connectCodex(bad.ctx), new RegExp(err));
      called(bad.ctx.submitted, 0);
    }
  });

  it("handles Codex dotted MCP, -32600 grace fallback, readOnly guards, localImage & resume", async () => {
    let rejectedGrace = false;
    const f = makeDriver("codex", {
      handlers: {
        "thread/start": (msg, pipe) => {
          const cfg = msg.params?.config as Rec | undefined;
          if (!rejectedGrace && cfg?.mcp_optional_startup_grace_ms !== undefined) {
            rejectedGrace = true;
            pipe.replyError(msg.id!, -32600, "unknown field `mcp_optional_startup_grace_ms`");
            return undefined;
          }
          return { thread: { id: "thread-opt-1" }, model: "gpt-5-codex" };
        },
      },
    }, { readOnly: true, developerInstructions: "Specialist.\nWorkspace Mode: staged clone", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44444/mcp", headers: [{ name: "Authorization", value: "Bearer tok" }] }] });
    const imgPath = j(f.inputsDir, "01-screen.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    fs.writeFileSync(imgPath, pngBytes);
    f.ctx.attachments = [{ id: "img-1", name: "screen.png", mimeType: "image/png", path: imgPath, size: pngBytes.length, sha256: sha(pngBytes) }];
    const res = await connectCodex(f.ctx);
    registerCleanup(() => res.driver.close());
    const starts = f.sent("thread/start");
    len(starts, 2);
    const [cfg0, cfg1] = starts.map((s) => s.params?.config as Rec);
    eq([cfg0?.mcp_optional_startup_grace_ms, cfg1?.mcp_optional_startup_grace_ms, cfg1?.mcp_servers, cfg1?.["mcp_servers.kulo-task"]], [10_000, undefined, undefined, { enabled: true, url: "http://127.0.0.1:44444/mcp", http_headers: { Authorization: "Bearer tok" } }]);
    const turn = f.sentParams("turn/start");
    const inputs = turn?.input as Array<Rec>;
    eq([turn?.sandboxPolicy, inputs[1]], [{ type: "readOnly" }, { type: "localImage", path: fs.realpathSync(imgPath) }]);
    has(inputs[0]?.text, "<kulo_instructions>");
    eq((await f.rpc(901, "item/fileChange/requestApproval", { threadId: "thread-opt-1", availableDecisions: ["accept", "decline"] })).result, { decision: "decline" });
    eq((await f.rpc(902, "item/permissions/requestApproval", { threadId: "thread-opt-1", permissions: { fileSystem: { write: [f.cwd] } } })).result, { permissions: {}, scope: "turn" });
    called(f.ctx.permission, 0);
    const f2 = await runDrv("codex", {}, { sessionId: "thread-opt-1", developerInstructions: "Specialist", prompt: "[Follow-up on Ticket T-1]\nCheck edge cases", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44445/mcp" }] });
    def((f2.sentParams("thread/resume")?.config as Rec)["mcp_servers.kulo-task"]);
    no((f2.sentParams("turn/start")?.input as Array<{ text: string }>)[0]?.text, "<kulo_instructions>");
  });

  it("configures Claude Code native options, thinking/service tiers, readOnly guards & MCP init hardening", async () => {
    const f = makeDriver(CC, {}, { permission: vi.fn(async () => "allow-suggested") });
    const base = nativeClaudeOptions(f.ctx);
    const member = nativeClaudeOptions({ ...f.ctx, noLocalClient: true, developerInstructions: "You are Neon." });
    mo(member, { systemPrompt: "You are Neon.", settingSources: [], settings: { disableAllHooks: true, autoMemoryEnabled: false } });
    noProps(base, "tools", "disallowedTools", "hooks", "sandbox", "permissionMode", "mcpServersDelivery", "strictMcpConfig", "mcpServers", "effort", "thinking");
    is(base.settingSources.join(","), "user,project,local");
    const sugg = [{ type: "setMode", mode: "acceptEdits", destination: "session" }];
    eq(await base.canUseTool!("Bash", { command: "native build" }, { toolUseID: "p-1", suggestions: sugg as never, signal: new AbortController().signal }), { behavior: "allow", updatedInput: { command: "native build" }, updatedPermissions: sugg });
    eq([claudeThinkingOptions("high"), claudeThinkingOptions("none"), claudeServiceTierOptions("fast"), claudeServiceTierOptions("default"), nativeClaudeOptions({ ...f.ctx, serviceTier: "fast" }).settings], [{ effort: "high" }, { thinking: { type: "disabled" } }, { settings: { fastMode: true } }, { settings: { fastMode: false } }, { fastMode: true }]);
    thr(() => claudeThinkingOptions("minimal"), "not supported");
    thr(() => claudeServiceTierOptions("unknown"), "not supported");

    const roPerm = vi.fn(async () => "allow-suggested");
    const ro = nativeClaudeOptions({ ...f.ctx, readOnly: true, workspaceMode: "read_only", developerInstructions: "Audit.", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44446/mcp" }], permission: roPerm });
    eq([ro.systemPrompt, Object.keys(ro.mcpServers ?? {}), ro.disallowedTools, ro.permissionMode], [{ type: "preset", preset: "claude_code", append: "Audit.", snapshot: true }, ["kulo-task"], ["Edit", "Write", "MultiEdit", "NotebookEdit"], "default"]);
    noProps(ro, "mcpServersDelivery");
    mo(await ro.canUseTool!("Edit", { file_path: "a.ts" }, { toolUseID: "t1", signal: new AbortController().signal }), { behavior: "deny" });
    eq(await ro.canUseTool!("Bash", { command: "git status" }, { toolUseID: "t2", suggestions: sugg as never, signal: new AbortController().signal }), { behavior: "allow", updatedInput: { command: "git status" } });
    eq((roPerm.mock.calls[0] as unknown[])[2], [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Reject" }]);
    const addRule = { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "git status" }], behavior: "allow", destination: "session" };
    eq(await ro.canUseTool!("Bash", { command: "git status" }, { toolUseID: "t3", suggestions: [...sugg, addRule] as never, signal: new AbortController().signal }), { behavior: "allow", updatedInput: { command: "git status" }, updatedPermissions: [addRule] });
    is(nativeClaudeOptions({ ...f.ctx, readOnly: false, workspaceMode: "read_only" }).permissionMode, "default");

    const srv = [{ name: "kulo-task", url: "http://127.0.0.1:44446/mcp", headers: [{ name: "Authorization", value: "Bearer secret" }] }];
    const mkQuery = (initFn: () => Promise<unknown>) => {
      let [closed, pulled, seenOpts]: [boolean, boolean, Rec | undefined] = [false, false, undefined];
      const queryFn = (({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Rec }) => {
        seenOpts = options;
        const it = prompt[Symbol.asyncIterator]();
        const pull = it.next().then((r) => {
          if (!r.done) pulled = true;
        });
        return {
          initializationResult: initFn,
          supportedModels: async () => [{ value: "default", displayName: "Default", supportsEffort: false, supportsAdaptiveThinking: false, supportsFastMode: false }],
          interrupt: async () => {},
          close: () => { closed = true; },
          async *[Symbol.asyncIterator]() { await pull; },
        };
      }) as unknown as Parameters<typeof connectClaude>[2];
      return { queryFn, state: () => ({ closed, pulled, seenOpts }) };
    };

    const notApplied = mkQuery(async () => ({ mcp_servers_applied: false }));
    const d1 = makeDriver(CC, {}, { servers: srv });
    await rej(connectClaude(d1.ctx, false, notApplied.queryFn), /did not apply required MCP servers.*2\.1\.326/);
    eq([d1.ctx.submitted.mock.calls.length, notApplied.state().closed, notApplied.state().pulled], [0, true, false]);
    noProps(notApplied.state().seenOpts!, "mcpServersDelivery");

    for (const rawErr of [
      "Claude Code process exited with code 1. This SDK sends MCP servers over stdin by default (--await-initialize), which needs Claude Code 2.1.326 or newer: update the Claude Code you start, or set mcpServersDelivery: 'argv'",
      "This Claude Code (version 2.1.300) is too old to read MCP servers over stdin, which is how this SDK sends them by default, or set mcpServersDelivery: 'argv'",
    ]) {
      const oldCli = mkQuery(async () => boom(rawErr));
      const dOld = makeDriver(CC, {}, { servers: srv });
      const err = await connectClaude(dOld.ctx, false, oldCli.queryFn).catch((e: unknown) => e as Error);
      expect(err).toBeInstanceOf(Error);
      has((err as Error).message, "2.1.326");
      no((err as Error).message, "argv");
      eq([dOld.ctx.submitted.mock.calls.length, oldCli.state().closed, oldCli.state().pulled], [0, true, false]);
    }

    const applied = mkQuery(async () => ({ mcp_servers_applied: true }));
    const dOk = makeDriver(CC, {}, { servers: srv });
    const okRes = await connectClaude(dOk.ctx, true, applied.queryFn);
    okRes.driver.close();
    eq([okRes.models.length, applied.state().closed], [1, true]);
  });

  it("rejects lossy ACP file reads without returning altered text, paths or file contents", async () => {
    const f = await runDrv("dsh", {}, {}, true);
    const file = j(f.cwd, "unreadable.txt");
    const args = { sessionId: f.fake.latestSessionId, path: file };
    fs.writeFileSync(file, Buffer.concat([Buffer.from("private line\n"), Buffer.from([0xe2, 0x82])]));
    for (const [id, range] of [[710, {}], [711, { line: 1, limit: 1 }]] as const) {
      const response = await f.rpc(id, "fs/read_text_file", { ...args, ...range });
      expect(response.result).toBeUndefined();
      eq(response.error, { code: -32603, message: "ACP text file requires valid UTF-8." });
    }
    const missing = await f.rpc(712, "fs/read_text_file", { ...args, path: j(f.cwd, "missing.txt") });
    eq(missing.error.message, "Client refused the agent request");
  });

  it("preserves UTF-8 BOM, literal replacement characters and emoji across ACP reads and writes", async () => {
    const f = await runDrv("dsh", {}, {}, true);
    const file = j(f.cwd, "unicode.txt");
    const args = { sessionId: f.fake.latestSessionId, path: file };
    const content = "\uFEFF中文\uFFFD\r\n🌍";
    mo(await f.rpc(713, "fs/write_text_file", { ...args, content }), { result: {} });
    mo(await f.rpc(714, "fs/read_text_file", args), { result: { content } });
    mo(await f.rpc(715, "fs/read_text_file", { ...args, line: 2, limit: 1 }), { result: { content: "🌍" } });
    for (const [id, text] of [[716, "bad\uD800"], [717, "\uDC00bad"]] as const) {
      const response = await f.rpc(id, "fs/write_text_file", { ...args, content: text });
      eq(response.error, { code: -32603, message: "ACP text file requires valid UTF-8." });
      eq(fs.readFileSync(file), Buffer.from(content));
    }
  });

  it("handles ACP fs/terminal, auto-mkdir, staged/readOnly guards & per-model efforts", async () => {
    const f = await runDrv("dsh", {}, { thinkingLevel: "high" }, true);
    mo(f.fake.latestPipe?.options, { args: ["--profile", "acp"], isolated: false });
    eq(f.sentParams("initialize")?.clientCapabilities, { fs: { readTextFile: true, writeTextFile: true }, terminal: true, session: { tokenUsage: {} } });
    const [file, sid] = [j(f.root, "outside.txt"), f.fake.latestSessionId];
    mo(await f.rpc(701, "fs/write_text_file", { sessionId: sid, path: file, content: "a\nb" }), { result: {} });
    mo(await f.rpc(702, "fs/read_text_file", { sessionId: sid, path: file, line: 2, limit: 1 }), { result: { content: "b" } });
    const tid = ((await f.rpc(703, "terminal/create", { sessionId: sid, command: EXE, args: ["-e", "process.stdout.write('native-result')"] })).result as { terminalId: string }).terminalId;
    mo(await f.rpc(704, "terminal/wait_for_exit", { sessionId: sid, terminalId: tid }), { result: { exitCode: 0 } });
    mo(await f.rpc(705, "terminal/output", { sessionId: sid, terminalId: tid }), { result: { output: "native-result", truncated: false } });
    is(await f.res.driver.cleanup!(), true);

    const staged = makeDriver(AGY, {
      autoFinish: false,
      handlers: {
        "session/new": () => ({
          sessionId: "acp-s1",
          configOptions: [cfgOpt("model", "model", [["g4-c", "G4 C"], ["g3-f", "G3 F"]], "g4-c"), cfgOpt("thought_level", "thought_level", ["low", "high"])],
          models: {
            currentModelId: "g4-c?thinkingLevel=high",
            availableModels: [{ modelId: "g4-c?thinkingLevel=low", name: "G4 C" }, { modelId: "g4-c?thinkingLevel=high", name: "G4 C" }, { modelId: "g3-f", name: "G3 F" }],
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
    await waitCalls(staged.ctx.activity);
    cWith(staged.ctx.activity, "Thinking...");

    const gitHook = j(staged.cwd, ".git/hooks/pre-commit");
    fs.mkdirSync(path.dirname(gitHook), { recursive: true });
    const devFile = j(staged.cwd, "devices.json");
    fs.writeFileSync(devFile, "{}");
    for (const [id, m, p] of [[801, "fs/write_text_file", { path: j(staged.root, "outside-staged.txt"), content: "no" }], [802, "fs/write_text_file", { path: gitHook, content: "#!/bin/sh\n" }], [804, "fs/read_text_file", { path: devFile }]] as const) {
      def((await staged.rpc(id, m, { sessionId: "acp-s1", ...p })).error);
    }
    const nested = j(staged.cwd, "sub", "dir", "ok.txt");
    mo(await staged.rpc(803, "fs/write_text_file", { sessionId: "acp-s1", path: nested, content: "staged ok" }), { result: {} });
    is(fs.readFileSync(nested, "utf8"), "staged ok");

    const ro = makeDriver("dsh", {}, { workspaceMode: "read_only", readOnly: true });
    ro.ctx.scratchNotesDir = j(ro.root, "notes");
    fs.mkdirSync(ro.ctx.scratchNotesDir);
    const roRes = await connectAcp(ro.ctx, true);
    registerCleanup(() => roRes.driver.close());
    def((await ro.rpc(805, "terminal/create", { sessionId: ro.fake.latestSessionId, command: EXE, args: ["-v"] })).error);
    const escTarget = j(ro.root, "escaped.txt");
    const escLink = j(ro.ctx.scratchNotesDir, "link.txt");
    fs.symlinkSync(escTarget, escLink);
    def((await ro.rpc(806, "fs/write_text_file", { sessionId: ro.fake.latestSessionId, path: escLink, content: "x" })).error);
    is(fs.existsSync(escTarget), false);
  });

  it("supports Grok, OpenCode, Kiro ACP flavor semantics & safe multimodal image caps", async () => {
    eq(parseGrokModelsOutput("You are not authenticated.\n  * grok-4.6 (default)\n  - grok-4.5\n"), { authenticated: false, models: [{ id: "grok-4.6", name: "Grok 4.6", isDefault: true }, { id: "grok-4.5", name: "Grok 4.5" }] });
    is(parseGrokModelsOutput("You are logged in as a@b.com\n").authenticated, true);
    stubEnv({ XAI_API_KEY: "" });
    is(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 0, output: "You are not authenticated." })), false);
    is(await detectGrokAuthenticated("/g", "/bin", async () => ({ code: 1, output: "You are logged in" })), null);
    stubEnv({ XAI_API_KEY: "xai-key" });
    const runner = vi.fn();
    is(await detectGrokAuthenticated("/g", "/bin", runner), true);
    called(runner, 0);
    eq(sortEffortTokens(["xhigh", "high", "medium", "low"]), ["low", "medium", "high", "xhigh"]);

    const grokInit = {
      protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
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
    eq([gProbe.fake.latestPipe?.options.args, gProbe.hasMethod("session/new"), gProbe.res.models[0]?.id], [["agent", "stdio"], false, "grok-4.6"]);

    const gRun = await runDrv("grok", {
      handlers: {
        initialize: () => grokInit, "session/new": () => ({ sessionId: "grok-s1" }),
        "session/prompt": (msg, pipe) => (pipe.emit({ method: "x.ai/session/prompt_complete", params: { sessionId: "grok-s1", promptId: (msg.params?._meta as any)?.promptId, stopReason: "end_turn" } }), undefined),
      },
    }, { readOnly: true, thinkingLevel: "xhigh" }, false);
    eq([gRun.fake.latestPipe?.options.args, gRun.sentParams("session/set_model")], [["--permission-mode", "default", "agent", "stdio"], { sessionId: "grok-s1", modelId: "grok-4.6", _meta: { reasoningEffort: "xhigh" } }]);
    await waitCalls(gRun.ctx.complete);
    cWith(gRun.ctx.complete, "completed");

    const gCancel = await runDrv("grok", { autoFinish: false, handlers: { initialize: () => grokInit, "session/new": () => ({ sessionId: "grok-s1" }) } }, {}, false);
    await gCancel.res.driver.cancel();
    eq(gCancel.sentParams("session/cancel"), { sessionId: "grok-s1", _meta: { cancelTrigger: "ctrl_c" } });

    const oc = await runDrv("opencode", {
      handlers: {
        "session/new": (_m, pipe) => {
          setTimeout(() => pipe.emit(updFrame("oc-1", { sessionUpdate: "config_option_update", configOptions: [cfgOpt("model", "model", [["gpt-5.4", "GPT-5.4"]], "gpt-5.4")] })), 25);
          return { sessionId: "oc-1" };
        },
      },
    }, {}, true);
    eq([oc.fake.latestPipe?.options.args, oc.res.models], [["acp"], [{ id: "gpt-5.4", name: "GPT-5.4", effortCapability: "unknown", isDefault: true }]]);

    const kiro = await runDrv("kiro", {
      configOptions: [cfgOpt("model", "model", [["auto", "Auto"]], "auto"), cfgOpt("effortLevel", "thinking", [["low", "Low"], ["high", "High"]])],
      onTurn: (t) => {
        t.emitUpdate({ sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" });
        t.emitUpdate({ sessionUpdate: "usage_update", used: 100, size: 1000 });
        t.finish();
      },
    }, { thinkingLevel: "high" }, false);
    eq([kiro.fake.latestPipe?.options.args, kiro.fake.seenConfigChanges[0]], [["acp", "--agent-engine=v3", "--auth-method=cli"], { sessionId: kiro.fake.latestSessionId, configId: "effortLevel", value: "high" }]);
    await waitCalls(kiro.ctx.activity);

    const mm = makeDriver("dsh", {
      httpMcp: false, image: true, capabilities: { sessionCapabilities: { systemPrompt: true } }, onTurn: (turn) => turn.finish("max_tokens"),
    }, { developerInstructions: "Sys", servers: [{ name: "kulo-task", url: "http://127.0.0.1:44447/mcp" }] });
    const mkImg = (dir: string, name: string, bytes: Buffer) => {
      const p = j(dir, name);
      fs.writeFileSync(p, bytes);
      return { p, bytes, hash: sha(bytes) };
    };
    const outImg = mkImg(mm.root, "secret.png", Buffer.alloc(64, 1));
    const linkImg = j(mm.inputsDir, "01-link.png");
    fs.symlinkSync(outImg.p, linkImg);
    const [g1, g2] = [
      mkImg(mm.inputsDir, "02-good1.png", Buffer.alloc(2.5 * 1024 * 1024, 2)),
      mkImg(mm.inputsDir, "03-good2.png", Buffer.alloc(2.5 * 1024 * 1024, 3)),
    ];
    const skipped: string[] = [];
    const safe = resolveSafeExternalImages({
      attachments: [
        { name: "link.png", mimeType: "image/png", path: linkImg }, { name: "out.png", mimeType: "image/png", path: outImg.p },
        { name: "bad.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length, sha256: "0".repeat(64) },
        { name: "good1.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length, sha256: g1.hash }, { name: "good2.png", mimeType: "image/png", path: g2.p, size: g2.bytes.length, sha256: g2.hash },
      ],
      expectedInputsDir: mm.inputsDir, maxCount: 4, maxFileBytes: 3 * 1024 * 1024, maxTotalBytes: 4 * 1024 * 1024, readBytes: true, onSkip: (r) => skipped.push(r),
    });
    eq(safe.map((s) => s.name), ["good1.png"]);
    ["symlinks", "outside authorized", "digest mismatch", "byte budget"].forEach((tok) => expect(skipped.some((s) => s.includes(tok)), tok).toBe(true));
    mm.ctx.attachments = [{ name: "good1.png", mimeType: "image/png", path: g1.p, size: g1.bytes.length }, { name: "good2.png", mimeType: "image/png", path: g2.p, size: g2.bytes.length }];
    const mmRes = await connectAcp(mm.ctx);
    registerCleanup(() => mmRes.driver.close());
    await waitCalls(mm.ctx.complete);
    cWith(mm.ctx.complete, "completed", expect.stringContaining("max_tokens"));
    eq(mm.sentParams("session/new")?.systemPrompt, { mode: "append", text: "Sys" });
    const blocks = mm.fake.seenPromptBlocks[0] ?? [];
    has(String(blocks[0]?.text), "HTTP MCP tools are unavailable");
    len(blocks.filter((b) => b.type === "image"), 1);
  });

  it("enforces executable/symlink denylists, PATH/env/path isolation, ACP registry & auth probes", async () => {
    ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/env", "/usr/bin/sudo", "/usr/bin/osascript"].forEach((bad) => is(isBlockedCustomAcpExecutableName(bad), true));
    ["/opt/homebrew/bin/kimi-code", "/usr/local/bin/node22", "/usr/local/bin/npx", "/Users/t/.local/bin/uvx"].forEach((ok) => is(isBlockedCustomAcpExecutableName(ok), false));
    const dir = useTempDir();
    const disguised = j(dir, "safe-agent");
    fs.symlinkSync("/bin/sh", disguised);
    thr(() => resolveExternalExecutable("acp", disguised), /generic shell/i);
    const legit = makeExecutable(dir, "my-acp-cli", "#!/bin/sh\necho ok\n");
    is(resolveExternalExecutable("acp", legit), legit);
    const sdkBin = makeExecutable(dir, "@anthropic-ai/claude-agent-sdk/cli.js", "#!/usr/bin/env node\n");
    const cLink = j(dir, "claude");
    fs.symlinkSync(sdkBin, cLink);
    thr(() => resolveExternalExecutable(CC, cLink), /Bundled Claude SDK/i);
    eq([isBundledClaudeSdkExecutable("/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"), isBundledClaudeSdkExecutable("/Users/dev/.local/bin/claude")], [true, false]);
    eq([validateCustomAcpArgs(["acp", "--verbose"]), validateCustomAcpArgs(["acp\nbad"]).ok, validateCustomAcpArgs(Array.from({ length: 17 }, (_, i) => `--a${i}`)).ok], [{ ok: true, value: ["acp", "--verbose"] }, false, false]);
    eq(parseLoginShellPathOutput("B\n__KULO_PATH_START__:/opt/homebrew/bin:rel::/usr/local/bin:/bad\x00p:/opt/homebrew/bin__KULO_PATH_END__"), ["/opt/homebrew/bin", "/usr/local/bin"]);
    const aug = augmentedNativePath("/usr/bin:/bin::./evil", ["/custom/bin"]).split(path.delimiter);
    eq([aug[0], aug.includes("./evil")], ["/custom/bin", false]);

    stubEnv({ KULO_AUTH_TOKEN: "kulo-priv", KULO_ENV_PEER_CONFIG: "priv", ANTHROPIC_API_KEY: "nat", HTTPS_PROXY: "http://p.invalid" });
    const env = nativeAgentEnvironment();
    eq([env.KULO_AUTH_TOKEN, env.KULO_ENV_PEER_CONFIG, env.ANTHROPIC_API_KEY, env.HTTPS_PROXY], [undefined, undefined, "nat", "http://p.invalid"]);
    const prot = defaultProtectedPaths("/tmp/fh");
    [".grok", ".cursor", ".opencode", ".kiro", ".copilot", ".gemini", ".antigravity", ".dsh"].forEach((sub) => has(prot, j("/tmp/fh", sub)));
    const home = os.homedir();
    ([[".gemini/config/skills/oauth-setup/SKILL.md", false, false], [".gemini/config/skills/oauth-setup/SKILL.md", true, true], [".gemini/config/skills/auth.json", false, true], [".gemini/config/skills/state.sqlite", false, true], [".grok/skills/demo/SKILL.md", false, true], [".gemini/oauth_creds.json", false, true]] as const)
      .forEach(([rel, wr, exp]) => is(isProtectedAcpPath(j(home, rel), wr, AGY), exp));
    eq([isSensitiveCredentialFilename("/tmp/skills/oauth-setup/SKILL.md"), isSensitiveCredentialFilename("/tmp/skills/.env.local")], [false, true]);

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
    ([["Authentication required", -32000, true], ["", -32000, true], ["Please sign in", undefined, true], ["HTTP 404: session not found", -32000, false]] as const)
      .forEach(([msg, code, exp]) => is(isAcpAuthRequiredError(code !== undefined ? Object.assign(new Error(msg), { code }) : new Error(msg)), exp));
    stubEnv({ XAI_API_KEY: "" });
    const spyPipe = vi.fn();
    const gSvc = makeEnvService({}, { pipeFactory: spyPipe });
    const fakeGrok = makeExecutable(gSvc.root, "grok", "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo \"grok 1.0.92\" && exit 0\n[ \"$1\" = \"models\" ] && echo \"You are not authenticated.\" && exit 0\nexit 1\n");
    mo(await gSvc.probe("grok", fakeGrok), { type: "detection", detection: { installed: true, authenticated: false, version: "grok 1.0.92" } });
    called(spyPipe, 0);
    const fakeAgy = makeExecutable(gSvc.root, "agy", "#!/bin/sh\necho 1.5.15\n");
    const uRes = await makeEnvService({ sessionNewError: { code: -32000, message: "Authentication required" } }).probe(AGY, fakeAgy);
    mo(uRes, { type: "detection", detection: { installed: true, authenticated: false } });
    if (uRes.type === "detection") {
      is(uRes.detection.error, undefined);
    }
    mo(await makeEnvService({ sessionNewError: { code: -32000, message: "Workspace root rejected" } }).probe(AGY, fakeAgy), { type: "detection", detection: { installed: true, authenticated: null, error: expect.stringContaining("Workspace root rejected") } });

    eq(getAcpFlavor("hermes")?.macAppPaths?.("/Users/demo"), [
      "/Applications/Hermes Agent.app/Contents/Resources/agent-payload/bin/hermes-acp",
      path.join("/Users/demo", "Applications", "Hermes Agent.app", "Contents", "Resources", "agent-payload", "bin", "hermes-acp"),
    ]);
    const noisyHermes = makeExecutable(gSvc.root, "hermes-noisy", "#!/bin/sh\necho 'Failed to load user provider plugin google' >&2\necho '1.0.0'\n");
    mo(await gSvc.service.request({ operation: "detect", kind: "hermes", executable: noisyHermes }), {
      type: "detection", detection: { installed: true, version: "1.0.0" },
    });
    const stderrOnlyHermes = makeExecutable(gSvc.root, "hermes-stderr", "#!/bin/sh\necho '1.2.3' >&2\n");
    mo(await gSvc.service.request({ operation: "detect", kind: "hermes", executable: stderrOnlyHermes }), {
      type: "detection", detection: { installed: true, version: "1.2.3" },
    });
    const silentHermes = makeExecutable(gSvc.root, "hermes-silent", "#!/bin/sh\nexit 0\n");
    const silentRes = await gSvc.service.request({ operation: "detect", kind: "hermes", executable: silentHermes });
    mo(silentRes, { type: "detection", detection: { installed: true } });
    if (silentRes.type === "detection") is(silentRes.detection.version, undefined);
  });
});

describe("External agent prompt layering, budgeting & runtime receipts", () => {
  it("layers prompts with XML safety, 16K context budgeting & legacy structured-dispatch downgrade", () => {
    const ticket = {
      id: "T-1001", title: "Refactor", goal: "Fix </task> in Array<string>", scope: "packages/hub/src/**", role: "codex", status: "running",
      envId: "computer-a", workspaceDir: "/secret/host/repo", scratchDir: "/tmp/kulo-scratch/T-1001", readOnly: false, runEpoch: 1, createdAt: 1, updatedAt: 1,
      workerConversationId: 10, originConversationId: 1, projectId: "proj-1", contextSummary: "Concise.",
      externalExecution: { binding: { kind: "codex", envId: "computer-a", verifiedAt: 1_700_000_000_000 }, workspaceMode: "staged", instructions: "Minimal diffs.", allowSubagents: false },
    } as TicketRecord;
    const mkPrompt = (ex: Rec) =>
      buildExternalAgentPrompt({ ticket, instructions: "Minimal diffs.", workspaceMode: "staged", projectName: "Moco", materialized: [], allowSubagents: false, memoryEnabled: false, hasConnections: false, ...ex });
    const min = mkPrompt({ recalledMemory: `[KULO_MEMORY_CONTEXT rec-1]\n${MEM_HDR}\nPrior </recalled_memory> fact`, materialized: [{ id: "a1", name: "m.png", mimeType: "image/png", path: "/tmp/m.png", size: 128 }] });
    hasAll(min.developerInstructions, "Working directory: Moco (project_id=proj-1)", "Workspace Mode: staged clone");
    noAll(min.developerInstructions, "/secret/host/repo", COL, "kulo_memory_recall", "kulo_connections");
    hasAll(min.userPrompt, "Array<string>", "&lt;/task>", "&lt;/recalled_memory>");
    no(min.userPrompt, "[KULO_MEMORY_CONTEXT rec-1]");
    const full = mkPrompt({ allowSubagents: true, memoryEnabled: true, hasConnections: true });
    noAll(full.developerInstructions, COL, "requiresParentYield");
    hasAll(full.developerInstructions, "kulo_memory_recall", "kulo_connections");

    const bOff = budgetExternalContextSections({ reviewContext: "R".repeat(9_000), boardContext: "B".repeat(5_000), contextSummary: "C".repeat(6_000), recalledMemory: `[KULO_MEMORY_CONTEXT r2]\n${MEM_HDR}\n${"M".repeat(6_000)}`, memoryEnabled: false });
    expect([bOff.reviewContext, bOff.boardContext, bOff.contextSummary, bOff.recalledMemory].reduce((n, s) => n + (s?.length ?? 0), 0)).toBeLessThanOrEqual(16_000);
    no(bOff.recalledMemory, "kulo_memory_recall");
    has(budgetExternalContextSections({ recalledMemory: "M".repeat(5_000), memoryEnabled: true }).recalledMemory, "kulo_memory_recall");
    is(stripMemoryContextHeader(`[KULO_MEMORY_CONTEXT s1]\n${MEM_HDR}\nFact A`), "Fact A");

    const baseArgs = { ticket, runEpoch: 1, runId: "kulo:external:T-1001:1", isResumingNativeSession: false, projectName: "Moco", materialized: [{ id: "img-1", name: "a.png", mimeType: "image/png", path: "/tmp/a.png", size: 100 }], hasConnections: false, memoryEnabled: false };
    const legacy = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents"] });
    is(Object.hasOwn(legacy, "developerInstructions"), false);
    has(legacy.prompt, "Workspace Mode: staged clone");
    const modern = buildExternalAgentRunRequest({ ...baseArgs, envCapabilities: ["external-agents", "external-agent-structured-dispatch"] });
    has(modern.developerInstructions, "Workspace Mode: staged clone");
    eq(modern.attachments?.length, 1);
    is(isExternalAgentRequest(modern), true);
    [{ ...modern, developerInstructions: "x".repeat(24_001) }, { ...modern, mcpServers: [{ name: "x", url: "http://evil" }] }, { ...modern, cwd: "relative" }, { ...modern, env: { TOKEN: "inline" } }, { ...modern, thinkingLevel: 1 }]
      .forEach((bad) => is(isExternalAgentRequest(bad), false));
  });

  it.each(["codex", CC, AGY, "dsh"] as const)("persists missing %s executable as failed receipt without replay when restored", async (kind) => {
    const factory = vi.fn();
    const s = makeEnvService({}, { pipeFactory: factory });
    const executable = j(s.root, "missing-bin");
    const req = flavorRunReq(s.cwd, { binding: loc(kind, { executable }) });
    const res = await s.service.request(req);
    mo(res, { type: "run", run: { id: req.requestId, kind, state: "failed", quiescent: true } });
    if (res.type === "run") {
      expect(res.run.error).toMatch(/executable was not found.*No task was submitted/s);
    }
    await s.service.close();
    writeFile(executable, "#!/bin/sh\nexit 0\n", 0o700);
    const reopened = s.mkSvc({ pipeFactory: factory });
    eq(await reopened.request(req), res);
    await rej(reopened.request({ ...req, prompt: "Changed" }), /reused with a different task/);
    called(factory, 0);
  });

  it.skipIf(process.platform === "win32")("rejects non-executable native client", async () => {
    const factory = vi.fn();
    const s = makeEnvService({}, { pipeFactory: factory });
    const executable = j(s.root, "non-exec");
    writeFile(executable, "nope", 0o600);
    mo(await s.run({ binding: loc(AGY, { executable }) }), { type: "run", run: { state: "failed", quiescent: true, error: expect.stringContaining("is not executable") } });
    called(factory, 0);
  });

  it("handles Codex dedup, uncertain restart, redaction, approvals & optional MCP bridge", async () => {
    stubEnv({ KULO_AUTH_TOKEN: "synthetic-private-management-value" });
    const calls: unknown[] = [];
    const s = makeEnvService({}, { toolHandler: async (inv) => (calls.push(inv), { reported: true }) });
    const req = flavorRunReq(s.cwd, { readOnly: false, allowSubagents: true });
    await s.service.request(req);
    await waitFor(() => s.fake.sent.some((m) => m.method === "turn/start"));
    await s.service.request(req);
    len(s.fake.sent.filter((m) => m.method === "turn/start"), 1);
    await rej(s.service.request({ ...req, prompt: "Other" }), /reused with a different task/);

    const srv = (s.fake.sent.find((m) => m.method === "thread/start")?.params?.config as Record<string, { url: string; http_headers: Record<string, string> }>)["mcp_servers.kulo-task"]!;
    const mc = mcpClient(srv.url, srv.http_headers.Authorization ?? srv.http_headers.authorization ?? "");
    no(await mc.list(), COL);
    has(await mc.list(), "kulo_child_task");
    await mc.call(REP_T, { state: "progress", summary: "ok" });
    mo(calls, [{ taskId: "T-1", envId: "local", name: REP_T }]);

    s.fake.emit({ method: "item/agentMessage/delta", params: { threadId: s.fake.latestThreadId, delta: "api_key=sk-live-secret-1234567890 synthetic-private-management-value" } });
    const receipts = fs.readdirSync(s.service.rootDir).filter((n) => n.endsWith(".json")).map((n) => fs.readFileSync(j(s.service.rootDir, n), "utf8")).join("");
    [(await s.insp()).text, receipts].forEach((txt) => noAll(txt, "sk-live-secret", "synthetic-private-management-value"));

    const nativeDecision = { acceptWithExecpolicyAmendment: { execpolicyAmendment: ["node"] } };
    s.fake.emit({ id: 77, method: "item/commandExecution/requestApproval", params: { threadId: s.fake.latestThreadId, availableDecisions: ["decline", nativeDecision] } });
    await waitFor(async () => (await s.insp()).permissions.length === 1);
    const perm = (await s.insp()).permissions[0]!;
    await rej(s.service.request({ operation: "respond", runId: R1, permissionId: perm.id, choiceId: "bad" }), /no longer active/);
    await s.service.request({ operation: "respond", runId: R1, permissionId: perm.id, choiceId: perm.choices[1]!.id });
    await waitFor(() => s.fake.sent.some((m) => m.id === 77 && !!m.result));
    eq(s.fake.sent.find((m) => m.id === 77)?.result, { decision: nativeDecision });

    const restarted = s.mkSvc({ pipeFactory: () => boom("No replay") });
    is((await s.insp(R1, restarted)).state, "uncertain");
    s.fake.completeCodexTurn();
    await waitFor(async () => (await s.insp()).quiescent === true);
    await s.run({ runEpoch: 2, requestId: R2, sessionId: s.fake.latestThreadId });
    await waitFor(() => s.fake.sent.some((m) => m.method === "thread/resume"));
  });

  it.each([true, false])("uses ACP resume=%s without mixing replayed history", async (resume) => {
    const s = makeEnvService({
      resume,
      replayOnResume: [
        updFrame("acp-sess-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD" } }),
        { id: "load-perm", method: "session/request_permission", params: { sessionId: "acp-sess-1", ...acpPerm("old", "Old") } },
      ],
    });
    const binding = exe("dsh");
    await s.run({ binding, modelId: '["deepseek","deepseek-chat"]', thinkingLevel: "high" });
    await waitFor(() => s.fake.sent.some((m) => m.method === "session/prompt"));
    cEq(s.fake.seenConfigChanges, { sessionId: "acp-sess-1", configId: "model", value: '["deepseek","deepseek-chat"]' });
    cEq(s.fake.seenConfigChanges, { sessionId: "acp-sess-1", configId: "reasoning_effort", value: "high" });
    s.fake.emitFinish("end_turn");
    await waitFor(async () => (await s.insp()).quiescent === true);
    await s.run({ binding, runEpoch: 2, requestId: R2, sessionId: "acp-sess-1" });
    await waitFor(() => s.fake.sent.filter((m) => m.method === "session/prompt").length === 2);
    eq([s.fake.sent.some((m) => m.method === (resume ? "session/resume" : "session/load")), (await s.insp(R2)).text, s.fake.sent.find((m) => m.id === "load-perm")?.result], [true, "", { outcome: { outcome: "cancelled" } }]);
    s.fake.emitText("CURRENT TURN");
    is((await s.insp(R2)).text, "CURRENT TURN");
    await s.service.request({ operation: "cancel", runId: R2 });
    is((await s.insp(R2)).state, "cancelled");
  });

  it("enforces grants, concurrent read_only runs, setup cleanup, protected parent & probe isolation", async () => {
    const s = makeEnvService({ httpMcp: false });
    const project = j(s.root, "project");
    writeFile(j(project, "index.ts"), "export const x = 1;\n");
    const grant = s.registry.authorize({ projectId: "P-1", path: project, operationId: "g-1" });
    await rej(s.run({ projectId: "P-1", directoryId: grant.directoryId, grantRevision: 99 }, project), /.*/);
    await rej(s.run({ sessionId: "unowned" }), /does not belong/);
    await rej(s.run({}, s.registry.privateDirectory), /protected/);
    const esc = j(s.cwd, "escape");
    fs.symlinkSync(useTempDir(), esc, process.platform === "win32" ? "junction" : "dir");
    await rej(s.run({}, esc), /requires a current project/);

    const roPatch = { binding: exe(AGY), workspaceMode: "read_only" as const, projectId: "P-1", directoryId: grant.directoryId, grantRevision: grant.revision };
    const [r1, r2] = [await s.run({ ...roPatch, taskId: "T-RO-1", requestId: "kulo:external:T-RO-1:1" }, project), await s.run({ ...roPatch, taskId: "T-RO-2", requestId: "kulo:external:T-RO-2:1" }, project)];
    is(r1.type === "run" && r2.type === "run" && r1.run.stagedCwd !== r2.run.stagedCwd, true);
    for (const runId of ["kulo:external:T-RO-1:1", "kulo:external:T-RO-2:1"]) {
      await s.service.request({ operation: "close", runId });
    }
    const setupDir = j(s.root, "table", "agent-setup-test");
    await s.run({ binding: exe(AGY), taskId: "agent-setup-test", requestId: "agent-setup-test:verify", readOnly: false }, setupDir);
    is(fs.existsSync(setupDir), true);
    await s.service.request({ operation: "close", runId: "agent-setup-test:verify", discardStaged: true });
    is(fs.existsSync(setupDir), false);

    for (const kind of ["codex", "dsh", AGY] as const) {
      const pRes = await s.probe(kind);
      mo(pRes, { type: "detection", detection: { installed: true } });
      if (pRes.type === "detection") {
        is(pRes.detection.error, undefined);
      }
    }
    is(s.fake.sent.some((m) => m.method === "permissionProfile/list"), false);

    const stateDir = useTempDir();
    const wsRoot = j(stateDir, "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });
    const parentReg = mkReg(wsRoot, "local", ".kulo-env");
    const parentRegWithProt = new ProjectDirectoryRegistry({ deviceId: "local", filePath: parentReg.filePath, scratchRoot: j(wsRoot, "scratch"), getProtectedPaths: () => [stateDir] });
    const { svc: parentSvc } = mkExtSvc(wsRoot, { rootDir: wsRoot, projectRegistry: parentRegWithProt, pipeFactory: s.fake.pipeFactory });
    const pProbe = await s.probe(AGY, EXE, parentSvc);
    mo(pProbe, { type: "detection", detection: { installed: true } });
    if (pProbe.type === "detection") {
      is(pProbe.detection.error, undefined);
    }
    await rej(parentSvc.request(flavorRunReq(j(wsRoot, ".kulo-env"), { taskId: "T-B1", requestId: "kulo:external:T-B1:1" })), /protected/);
    await rej(parentSvc.request(flavorRunReq(j(stateDir, "identity"), { taskId: "T-B2", requestId: "kulo:external:T-B2:1" })), /requires a current project|protected/);
  });
});
