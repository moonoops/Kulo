import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { EnvManager, ExternalAgentService, ProjectDirectoryRegistry, type ExternalAgentToolHandler } from "@kulo/env";
import type { KuloHub } from "@kulo/hub";
import {
  defaultRolePresets, isSupportedExternalAgentKind,
  type AgentConfigurationDraft, type AgentConfigurationWorkspace, type EnvNodeDescriptor,
  type ExternalAgentBinding, type ExternalAgentDetection, type ExternalAgentKind,
  type ExternalAgentRequest, type ExternalAgentResponse, type ExternalAgentRun,
  type KuloSettingsView, type RolePreset, type SettingsAssistantContext,
  type SettingsAssistantSnapshot, type TicketRecord,
} from "@kulo/protocol";
import { KuloAgentConfiguration, type AgentConfigurationSaveResult } from "../packages/hub/src/agent-configuration.js";
import { extractAgentDispatchIntent, resolveAgentDispatch } from "../packages/hub/src/agent-routing.js";
import type { KuloModelConfig } from "../packages/hub/src/config.js";
import { resolveComputerEnvBinding } from "../packages/hub/src/env-routing-policy.js";
import { externalAgentCollaborationFingerprint } from "../packages/hub/src/external-agent-tools.js";
import { KULO_GATEWAY_PROVIDER_ID, KULO_PROVIDER_ID, syncOpenAICompatibleModels } from "../packages/hub/src/models.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import {
  KuloSettingsDoc, SettingsUpdateError, applySettingsBlockUpdate,
  rollbackSettingsToSnapshot, syncExternalClientsInSettings,
} from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { collectContextTools, createHubFixture, textTurn, toolTurn } from "./helpers/hub-harness.js";
import { openTestHub } from "./helpers/secure-hub.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;
const nativeKinds = ["codex", "claude-code", "antigravity", "dsh"] as const;
const extAgentId = "external-local-codex";
const cfgPrefix = "kulo_agent_configuration_";
const setupCtx: SettingsAssistantContext = {
  module: "workers", active: true, pageGeneration: 1, appearance: "light",
  hasUnsavedChanges: false, clientId: "external-agent-settings-window",
};
const STD_CAPS = {
  resume: true, cancel: true, models: true, permissions: true,
  collaboration: true, terminalEvidence: "native" as const,
};
type NativeRunReq = Extract<ExternalAgentRequest, { operation: "run" }>;

beforeEach(() => {
  const origExists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((p) => (path.basename(String(p)) === ".env" ? false : origExists(p)));
  stubEnv({
    KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "", KULO_API_KEY: "",
    OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "", KULO_ENV_TOKENS: "",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const extRole = (binding: Partial<ExternalAgentBinding> = {}): RolePreset => makeRolePreset({
  id: extAgentId, label: "Local Codex", thinkingLevel: "auto",
  external: { kind: "codex", envId: "local", verifiedAt: 1, ...binding },
});

const makeSettingsDoc = (external?: RolePreset) => {
  const doc = KuloSettingsDoc.definition.initial();
  doc.roles = { coder: makeRolePreset({ thinkingLevel: "auto" }), ...(external ? { [extAgentId]: external } : {}) };
  return doc;
};

const saveExtRoles = (
  doc: ReturnType<typeof makeSettingsDoc>,
  patch: Record<string, RolePreset>,
  opts?: { externalAgents?: boolean; removeClientIds?: string[] },
) => applySettingsBlockUpdate(doc, "roles", doc.revisions.roles, { ...doc.roles, ...patch }, opts);

const saveScoped = (
  doc: ReturnType<typeof makeSettingsDoc>,
  patch: Record<string, RolePreset>,
) => saveExtRoles(doc, patch, { externalAgents: true });

const sampleModelConfig = (): KuloModelConfig => ({
  baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", apiKey: "",
  defaultProvider: KULO_GATEWAY_PROVIDER_ID, defaultModel: "pi-main-control",
  thinkingLevel: "off", contextWindow: 32_000,
  compaction: { enabled: false, reserveTokens: 4_000, keepRecentTokens: 8_000, backgroundTokens: 12_000 },
  customProviders: [],
});

const makeNativeRole = (kind: ExternalAgentKind, extra: Partial<RolePreset> = {}): RolePreset => ({
  id: kind, label: kind, whenToUse: `Use ${kind}`, prompt: `Execute with ${kind}.`,
  enabled: true, readOnly: true, allowSubagents: false,
  provider: "native-only", modelId: `${kind}-native-model-not-in-pi`,
  external: { kind, envId: "computer-a", verifiedAt: 1_700_000_000_000 },
  ...extra,
});

const doneRun = (run: ExternalAgentRun): ExternalAgentRun => ({
  ...run, state: "completed", text: `Verified ${run.kind} native result`,
  nextSequence: 2, quiescent: true,
  events: [{ sequence: 1, at: Date.now(), type: "state", text: "completed" }],
});

function mockHubEnvs(hub: KuloHub, dir: string, devices: EnvNodeDescriptor[], defaultId?: string) {
  const listSpy = vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => structuredClone(devices));
  vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => devices.find((d) => d.id === id));
  if (defaultId) {
    vi.spyOn(hub.envManager, "pickDefaultWorkerEnvId").mockReturnValue(defaultId);
    vi.spyOn(hub.envManager, "pickDefaultEnvId").mockReturnValue(defaultId);
  }
  vi.spyOn(hub.envManager, "createExecutionEnv").mockImplementation((_id, cwd) => new NodeExecutionEnv({ cwd }));
  vi.spyOn(hub.envManager, "authorizeProjectDirectory").mockImplementation(async (_id, inp) => ({
    projectId: inp.projectId, workspaceDir: inp.path, directoryId: `dir:${inp.path}`,
    revision: inp.revision ?? 1, scratchRoot: path.join(dir, "scratch"), platform: "linux",
  }));
  return listSpy;
}

async function hubDispatchFixture(options: {
  roles?: Record<string, RolePreset>;
  maxConcurrentWorkers?: number;
  loseRunAck?: boolean;
  acknowledge?: (run: ExternalAgentRun) => ExternalAgentRun;
  inspect?: (run: ExternalAgentRun) => ExternalAgentRun;
} = {}) {
  let installed: ExternalAgentToolHandler | undefined;
  const origSet = EnvManager.prototype.setExternalAgentToolHandler;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) installed = h;
    origSet.call(this, h);
  });
  const modelTools: string[][] = [];
  const f = await createHubFixture({
    prefix: "kulo-ext-hub-", modelId: "hub-model",
    respond: (t) => {
      modelTools.push([...collectContextTools(t)]);
      return "已收到结果。";
    },
    config: {
      maxConcurrentWorkers: options.maxConcurrentWorkers ?? 2,
      roles: options.roles ?? Object.fromEntries(nativeKinds.map((k) => [k, makeNativeRole(k)])),
    },
  });
  const devices = [
    ...["computer-a", "computer-b"].map((id) => makeEnvDescriptor({ id, name: id, kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: path.join(f.dir, id) })),
    makeEnvDescriptor({ id: "phone", name: "phone", kind: "reverse-ws", executionKind: "native-device", platform: "android", arch: "arm64", rootDir: "", capabilities: ["android-device", "android-native-v1"] }),
  ];
  mockHubEnvs(f.hub, f.dir, devices, "computer-b");
  const piCreateDir = vi.fn(async () => {
    throw new Error("No Pi worker");
  });
  const workerEnv = new NodeExecutionEnv({ cwd: path.join(f.dir, "mock-worker") });
  vi.spyOn(workerEnv, "createDir").mockImplementation(piCreateDir);
  const execution = vi.spyOn(f.hub.envManager, "createWorkerExecutionEnv").mockReturnValue(workerEnv);
  const cleanup = vi.spyOn(f.hub.envManager, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });

  const runs = new Map<string, ExternalAgentRun>();
  const persistedAtAdmission: TicketRecord[] = [];
  const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req) => {
    if (req.operation === "run") {
      const t = (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[req.taskId];
      if (!t) throw new Error("Sent native task before persisting ticket");
      persistedAtAdmission.push(structuredClone(t));
      const run: ExternalAgentRun = {
        id: req.requestId, taskId: req.taskId, runEpoch: req.runEpoch, kind: req.binding.kind,
        sessionId: req.sessionId ?? `native-session:${req.requestId}`, state: "running",
        text: "", events: [], permissions: [], nextSequence: 1, quiescent: false,
      };
      runs.set(run.id, run);
      if (options.loseRunAck) throw new Error("Acknowledgement lost");
      return { type: "run", run: options.acknowledge?.(structuredClone(run)) ?? structuredClone(run) };
    }
    if (req.operation === "detect" || req.operation === "probe") throw new Error("Unexpected rediscovery");
    const run = runs.get(req.runId);
    if (!run) throw new Error("Unknown native run");
    if (req.operation === "inspect") return { type: "run", run: options.inspect?.(structuredClone(run)) ?? doneRun(run) };
    const stop = req.operation === "cancel" || req.operation === "close";
    return { type: "run", run: { ...run, state: stop ? "cancelled" : run.state, quiescent: stop } };
  });

  const settled = (id: string, expected = "ready") => waitFor(async () => {
    const t = (await f.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[id];
    return t?.status === expected && t.cleanupPending !== true ? t : false;
  }, 12_000);
  const dispatch = (cmd: string, extra: Partial<Parameters<KuloHub["dispatchTicket"]>[0]> = {}) =>
    f.hub.dispatchTicket({ commandId: cmd, title: cmd, goal: "Read workspace", scope: "Workspace", role: "codex", ...extra });
  const runCalls = () => native.mock.calls.filter((c): c is [string, NativeRunReq] => c[1].operation === "run");
  const taskTool = (run: NativeRunReq, name: string, args: Record<string, unknown> = {}, scope: Partial<Parameters<ExternalAgentToolHandler>[0]> = {}) =>
    installed!({ envId: run.binding.envId, taskId: run.taskId, runId: run.requestId, runEpoch: run.runEpoch, cwd: run.cwd, allowSubagents: run.allowSubagents, ...scope, name, args });
  return { ...f, native, modelTools, piCreateDir, execution, cleanup, runs, persistedAtAdmission, settled, dispatch, runCalls, taskTool };
}

describe("External agent settings, routing & model isolation", () => {
  it("enforces scoped write boundaries, verification rules, capabilities, CAS & multi-persona lifecycle", () => {
    const doc0 = makeSettingsDoc();
    const snap0 = structuredClone(doc0);
    expect(() => saveExtRoles(doc0, { [extAgentId]: extRole() })).toThrow("请通过右侧对话连接外部智能体");
    expect(doc0).toEqual(snap0);

    for (const op of ["edit", "remove", "convert", "enable"] as const) {
      const d = makeSettingsDoc({ ...extRole({ verifiedAt: undefined }), enabled: false });
      const before = structuredClone(d);
      const next: Record<string, RolePreset> = structuredClone(d.roles);
      if (op === "remove") delete next[extAgentId];
      else if (op === "convert") delete next[extAgentId]!.external;
      else if (op === "enable") next[extAgentId]!.enabled = true;
      else next[extAgentId]!.label = "Changed";
      expect(() => applySettingsBlockUpdate(d, "roles", d.revisions.roles, next)).toThrow("外部智能体请通过智能体页面右侧对话修改");
      expect(d).toEqual(before);
    }

    const dNative = makeSettingsDoc(extRole());
    saveExtRoles(dNative, { coder: { ...dNative.roles.coder!, label: "Builder" } });
    expect(dNative.roles.coder?.label).toBe("Builder");

    for (const kind of nativeKinds) {
      const d = makeSettingsDoc();
      const role = { ...extRole({ kind }), provider: "unconfigured", modelId: '["native","m"]', thinkingLevel: "auto" as const };
      saveScoped(d, { [extAgentId]: role });
      expect(d.roles[extAgentId]).toMatchObject({ enabled: true, external: { kind, envId: "local", verifiedAt: 1 }, modelId: '["native","m"]' });
      expect(d.roles[extAgentId]?.provider).toBeUndefined();
      expect(d.roles[extAgentId]?.allowSubagents).toBe(false);
    }

    for (const badAt of [undefined, null, "now", Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => saveScoped(makeSettingsDoc(), { [extAgentId]: extRole({ verifiedAt: badAt as number }) }))
        .toThrow(SettingsUpdateError);
    }
    const dProto = makeSettingsDoc();
    saveScoped(dProto, { [extAgentId]: { ...extRole({ verifiedAt: undefined }), enabled: false } });
    expect(dProto.roles[extAgentId]?.enabled).toBe(false);
    expect(dProto.roles[extAgentId]?.external?.verifiedAt).toBeUndefined();

    for (const kind of ["grok-bot", "dots", "muse"] as const) {
      expect(() => saveScoped(makeSettingsDoc(), { [extAgentId]: extRole({ kind, experimental: true }) }))
        .toThrow("不能启用自动派发");
    }

    const dCas = makeSettingsDoc(extRole());
    expect(() => applySettingsBlockUpdate(dCas, "roles", dCas.revisions.roles - 1, dCas.roles, { externalAgents: true }))
      .toThrow("已被其他操作更新");
    expect(() => applySettingsBlockUpdate(
      dCas,
      "roles",
      dCas.revisions.roles,
      { [extAgentId]: { ...extRole(), enabled: false } },
      { externalAgents: true },
    )).toThrow("至少需要保留一个启用状态的 Worker");
    applySettingsBlockUpdate(dCas, "roles", dCas.revisions.roles, { coder: dCas.roles.coder! }, { externalAgents: true });
    expect(dCas.roles[extAgentId]).toBeUndefined();

    const caps = { ...STD_CAPS, models: false, collaboration: false, terminalEvidence: "observed" as const };
    for (const executable of ["/usr/local/bin/codex", "C:\\Apps\\Codex\\codex.exe"]) {
      const d = makeSettingsDoc();
      saveScoped(d, { [extAgentId]: extRole({ capabilities: caps, executable }) });
      expect(d.roles[extAgentId]?.external).toMatchObject({ capabilities: caps, executable });
    }

    const dMulti = makeSettingsDoc(extRole({ executable: "/usr/local/bin/codex", verifiedAt: 42 }));
    syncExternalClientsInSettings(dMulti, {
      "codex:local": [
        { id: "astra", name: "Astra", efforts: ["low", "high", "xhigh"], serviceTiers: [{ id: "fast", name: "Fast" }], isDefault: true },
        { id: "sol", name: "Sol", efforts: ["low", "medium"] },
      ],
    });
    saveExtRoles(dMulti, {
      "codex-arch": makeRolePreset({
        id: "codex-arch", label: "架构师", modelId: "astra",
        thinkingLevel: "xhigh", serviceTier: "fast", externalClientId: "codex:local",
      }),
      "codex-test": makeRolePreset({
        id: "codex-test", label: "测试员", modelId: "sol",
        thinkingLevel: "medium", externalClientId: "codex:local",
      }),
    });
    expect(dMulti.roles["codex-arch"]).toMatchObject({ serviceTier: "fast", external: { kind: "codex", verifiedAt: 42 } });
    expect(() => saveExtRoles(dMulti, { "codex-arch": { ...dMulti.roles["codex-arch"]!, serviceTier: "fast\nbad" } }))
      .toThrow("服务档位无效");
    applySettingsBlockUpdate(dMulti, "roles", dMulti.revisions.roles, { coder: dMulti.roles.coder! });
    expect(dMulti.externalClients?.["codex:local"]?.verifiedAt).toBe(42);
    const revBefore = dMulti.globalRevision;
    applySettingsBlockUpdate(
      dMulti,
      "roles",
      dMulti.revisions.roles,
      { coder: { ...dMulti.roles.coder!, thinkingLevel: "" } },
      { externalAgents: true, removeClientIds: ["codex:local"] },
    );
    expect(dMulti.externalClients).toBeUndefined();
    expect(dMulti.roles.coder?.thinkingLevel).toBe("auto");
    rollbackSettingsToSnapshot(dMulti, revBefore, dMulti.globalRevision);
    expect(dMulti.externalClients?.["codex:local"]?.verifiedAt).toBe(42);

    const dClaude = makeSettingsDoc();
    const bundled = "/App/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude";
    saveScoped(dClaude, {
      "claude-code": makeRolePreset({
        id: "claude-code", thinkingLevel: "adaptive", externalClientId: "claude-code:local",
        external: { kind: "claude-code", envId: "local", executable: bundled, verifiedAt: 1000 },
      }),
    });
    expect(dClaude.roles["claude-code"]?.thinkingLevel).toBe("adaptive");
    expect(dClaude.roles["claude-code"]?.external?.executable).toBeUndefined();
    saveScoped(dClaude, { "claude-code": { ...dClaude.roles["claude-code"]!, thinkingLevel: "disabled" } });
    expect(dClaude.roles["claude-code"]?.thinkingLevel).toBe("disabled");
    expect(() => saveScoped(dClaude, { "claude-code": { ...dClaude.roles["claude-code"]!, thinkingLevel: "bad level" } }))
      .toThrow(/思考深度/);
    dClaude.externalClients!["claude-code:local"]!.executable = bundled;
    syncExternalClientsInSettings(dClaude);
    expect(dClaude.externalClients!["claude-code:local"]!.executable).toBeUndefined();
  });

  it.each([
    { kind: "cloud-agent" }, { envId: "" }, { envId: "x".repeat(201) }, { apiKey: "no" },
    { command: "codex --x" }, { executable: "codex --x" }, { executable: "/bin/c\n--x" },
    { agentRef: "bot\ncmd" }, { version: "1\nx" }, { verifiedAt: 0 }, { capabilities: {} },
    { capabilities: { ...STD_CAPS, terminalEvidence: "complete" } },
  ])("rejects malformed external binding field %j", (binding) => {
    expect(() => saveScoped(makeSettingsDoc(), { [extAgentId]: extRole(binding as Partial<ExternalAgentBinding>) }))
      .toThrow(SettingsUpdateError);
  });

  it("validates CDP loopback origins, dispatchPolicy rules, model isolation & routing", async () => {
    for (const cdpUrl of [
      "http://remote.example:9333/", "http://127.0.0.1:9333/private", "http://user:pw@127.0.0.1:9333/",
      "http://127.0.0.1:9333/?t=1", "https://127.0.0.1:9333/", "ws://127.0.0.1:9333/", "http://localhost:9333/",
    ]) {
      const role = { ...extRole({ kind: "grok-bot", experimental: true, cdpUrl }), enabled: false };
      expect(() => saveScoped(makeSettingsDoc(), { [extAgentId]: role })).toThrow(SettingsUpdateError);
    }
    expect(() => saveScoped(makeSettingsDoc(), { [extAgentId]: extRole({ cdpUrl: "http://127.0.0.1:9333/" }) }))
      .toThrow(SettingsUpdateError);
    for (const cdpUrl of ["http://127.0.0.1:9333/", "http://[::1]:9333/"]) {
      const d = makeSettingsDoc();
      const role = { ...extRole({ kind: "grok-bot", verifiedAt: undefined, experimental: true, cdpUrl, agentRef: "bot" }), enabled: false };
      saveScoped(d, { [extAgentId]: role });
      expect(d.roles[extAgentId]?.external?.cdpUrl).toBe(cdpUrl);
    }

    const dPol = makeSettingsDoc();
    saveScoped(dPol, {
      [extAgentId]: { ...extRole(), dispatchPolicy: { defaultFor: ["coding", "review", "coding"], projectIds: ["p-b", "p-a", "p-b"] } },
    });
    expect(dPol.roles[extAgentId]?.dispatchPolicy).toEqual({ defaultFor: ["coding", "review"], projectIds: ["p-a", "p-b"] });
    expect(() => saveExtRoles(dPol, { [extAgentId]: { ...dPol.roles[extAgentId]!, dispatchPolicy: { defaultFor: ["review"] } } }))
      .toThrow("外部智能体请通过智能体页面右侧对话修改");
    expect(() => saveScoped(dPol, { coder: { ...dPol.roles.coder!, dispatchPolicy: { defaultFor: ["coding"] } } }))
      .toThrow("仅适用于外部智能体");
    for (const badPol of [null, [], {}, { defaultFor: ["unknown"] }, { defaultFor: ["coding"], projectIds: ["../bad"] }]) {
      expect(() => saveScoped(dPol, { [extAgentId]: { ...extRole(), dispatchPolicy: badPol as never } }))
        .toThrow(SettingsUpdateError);
    }
    const dDup = makeSettingsDoc({ ...extRole({ verifiedAt: undefined }), enabled: false, dispatchPolicy: { defaultFor: ["coding"] } });
    expect(() => saveScoped(dDup, { "ext-2": { ...extRole({ kind: "claude-code" }), dispatchPolicy: { defaultFor: ["coding"] } } }))
      .toThrow(SettingsUpdateError);
    saveScoped(dDup, {
      "ext-proj": { ...extRole(), dispatchPolicy: { defaultFor: ["coding"], projectIds: ["p-a"] } },
      "ext-other": { ...extRole({ envId: "other" }), dispatchPolicy: { defaultFor: ["coding"] } },
    });
    expect(dDup.roles["ext-proj"]?.dispatchPolicy?.projectIds).toEqual(["p-a"]);

    const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-prov-iso-") });
    const nativeModel = '["dsh-provider","native-only"]';
    const rolesMap = { coder: { ...makeRolePreset(), modelId: "pi-worker-control" }, [extAgentId]: { ...extRole({ kind: "dsh" }), modelId: nativeModel } };
    mgr.syncProviders(sampleModelConfig(), rolesMap);
    expect(mgr.models.getModels(KULO_GATEWAY_PROVIDER_ID).map((m) => m.id)).not.toContain(nativeModel);
    const anthId = mgr.models.getModels("anthropic")[0]!.id;
    mgr.syncProviders(sampleModelConfig(), { [extAgentId]: { ...extRole(), provider: "anthropic", modelId: anthId } });
    expect((await mgr.getProviderCatalogItem("anthropic")).configuredModels).toEqual([]);
    const legacyModels = createModels();
    syncOpenAICompatibleModels(legacyModels, sampleModelConfig, () => rolesMap);
    expect(legacyModels.getModels(KULO_PROVIDER_ID).map((m) => m.id)).not.toContain(nativeModel);

    const presets = defaultRolePresets();
    for (const [prompt, kind] of [
      ["用 Grok 写个单元测试", "grok"], ["用 Grok Bot 查日程", "grok-bot"],
      ["让 Cursor Agent 重构", "cursor"], ["用 OpenCode 检查", "opencode"], ["让 Kiro CLI 跑一遍", "kiro"],
    ] as const) {
      expect(extractAgentDispatchIntent(prompt, presets)?.targets[0]).toMatchObject({ kind });
    }
    for (const phrase of ["Use cursor pagination", "用 cursor 遍历结果集", "把按钮改成 cursor pointer 样式"]) {
      expect(extractAgentDispatchIntent(phrase, presets)).toBeUndefined();
    }
    const intIntent = extractAgentDispatchIntent("请用内置 Worker 帮我写技术文档", presets);
    expect(resolveAgentDispatch({ roles: presets, intent: intIntent, requestedRole: "writer", taskKind: "writing" })).toMatchObject({ role: "writer", source: "explicit" });
    const withCodex = { ...presets, codex: makeRolePreset({ id: "codex", external: { kind: "codex", envId: "mac", verifiedAt: 1 } }) };
    const inh = { agentId: "codex", source: "explicit" as const, requestedName: "Codex", taskKind: "coding" as const };
    expect(resolveAgentDispatch({ roles: withCodex, inheritedAssignment: inh, relaySettledReady: true, requestedRole: "checker", taskKind: "review" })).toMatchObject({ role: "checker", readOnly: true });
    expect(resolveAgentDispatch({ roles: withCodex, inheritedAssignment: inh, relaySettledReady: true, requestedRole: "coder", taskKind: "review" })).toMatchObject({ role: "codex", source: "explicit" });
    expect(resolveComputerEnvBinding({
      externalBindingDeviceId: "macmini", sourceEnvId: "macbook", userMessage: "整理 ~/Desktop/notes.md",
      goal: "整理桌面", scope: "~/Desktop", pickFallbackEnvId: () => "local",
    })).toMatchObject({ envId: "macbook", envBinding: "sender_local", conflictWithSource: true });
    expect(resolveComputerEnvBinding({
      externalBindingDeviceId: "macmini", sourceEnvId: "macbook", userMessage: "写个 JSON 解析脚本",
      goal: "写脚本", scope: "独立目录", pickFallbackEnvId: () => "local",
    })).toMatchObject({ envId: "macmini", envBinding: "agent_bound" });
  });
});

describe("Hub external agent dispatch, recovery, permissions & collaboration", () => {
  it.each(nativeKinds)("dispatches %s on its fixed Env outside Pi validation", async (kind) => {
    const f = await hubDispatchFixture();
    const card = await f.dispatch(`native-${kind}`, { role: kind });
    const ticket = await f.settled(card.id);
    expect(card).toMatchObject({ envId: "computer-a", executionDomain: "computer" });
    const [envId, req] = f.runCalls()[0]!;
    expect(envId).toBe("computer-a");
    expect(req).toMatchObject({ binding: { kind, envId: "computer-a" }, modelId: `${kind}-native-model-not-in-pi`, readOnly: true, allowSubagents: false });
    expect(f.persistedAtAdmission[0]?.externalExecution?.runId).toBe(req.requestId);
    expect(ticket.latestReport).toMatchObject({ state: "ready", deliverable: `Verified ${kind} native result` });
    expect(f.piCreateDir).not.toHaveBeenCalled();
    expect(f.modelTools.some((t) => t.includes("kulo_report"))).toBe(false);
    expect(f.cleanup).not.toHaveBeenCalled();
    expect((await f.hub.getBoardSnapshot()).slots.used).toBe(0);
  });

  it("handles default model/thinking, device/project/unverified guards & restart durability", async () => {
    const noModel = makeNativeRole("codex", { thinkingLevel: "auto" });
    delete noModel.modelId;
    const f = await hubDispatchFixture({
      roles: {
        codex: noModel,
        "codex-hi": makeNativeRole("codex", { id: "codex-hi", thinkingLevel: "high" }),
        "grok-bot": makeNativeRole("grok-bot"),
        unverified: makeNativeRole("codex", { id: "unverified", external: { kind: "codex", envId: "computer-a" } }),
        reader: { id: "reader", label: "Reader", whenToUse: "Read", prompt: "Read", enabled: true, provider: "openai", modelId: "hub-model", readOnly: true },
      },
    });
    await expect(f.dispatch("bad-env", { envId: "computer-b" })).rejects.toMatchObject({ code: "agent_device_conflict" });
    await expect(f.dispatch("bad-dom", { executionDomain: "android" })).rejects.toMatchObject({ code: "agent_project_conflict" });
    await expect(f.dispatch("bad-ph", { androidDeviceIds: ["phone"] })).rejects.toMatchObject({ code: "agent_project_conflict" });
    await expect(f.dispatch("bad-res", { role: "grok-bot" })).rejects.toMatchObject({ code: "external_agent_unverified" });
    await expect(f.dispatch("bad-unv", { role: "unverified" })).rejects.toMatchObject({ code: "external_agent_unverified" });
    const otherProj = await f.hub.projects.create({ commandId: "p-other", name: "Other", deviceId: "computer-b", workspaceDir: path.join(f.dir, "other") });
    await expect(f.dispatch("bad-proj", { projectId: otherProj.id })).rejects.toMatchObject({ code: "agent_project_conflict" });

    const fImg = await hubDispatchFixture();
    const rView = fImg.hub.getSettingsView().blocks.roles;
    await expect(fImg.hub.updateSettingsBlock("roles", rView.revision, {
      ...rView.value, img: { id: "img", label: "img", whenToUse: "w", prompt: "p", provider: "openai", modelId: "gpt-image-1" },
    })).rejects.toThrow(/图像/);

    const boundProj = await f.hub.projects.create({ commandId: "p-bound", name: "Bound", deviceId: "computer-a", workspaceDir: path.join(f.dir, "bound") });
    const c1 = await f.dispatch("def-model", { projectId: boundProj.id });
    expect((await f.settled(c1.id)).projectId).toBe(boundProj.id);
    expect(Object.hasOwn(f.runCalls()[0]![1], "modelId")).toBe(false);
    expect(Object.hasOwn(f.runCalls()[0]![1], "thinkingLevel")).toBe(false);

    const c2 = await f.dispatch("hi-think", { role: "codex-hi" });
    await f.settled(c2.id);
    expect(f.runCalls()[1]![1].thinkingLevel).toBe("high");

    const cRo = await f.dispatch("int-ro", { role: "reader" });
    expect((await f.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[cRo.id]!.readOnly).toBe(true);
    expect(f.execution.mock.calls.some(([, , opts]) => opts?.readOnly === true)).toBe(true);

    await f.hub.close();
    const restored = await openTestHub({
      models: f.models,
      config: {
        stateDir: f.stateDir, identityDir: f.identityDir, localEnvRoot: f.localEnvRoot,
        enableLocalEnv: false, watchdogMinutes: 0, memory: { enabled: false },
        model: { baseUrl: "http://127.0.0.1/v1", apiMode: "openai-completions", defaultProvider: "openai", defaultModel: "hub-model", thinkingLevel: "off", apiKey: "" },
      },
    });
    registerCleanup(() => restored.close());
    const spy = vi.spyOn(restored.envManager, "requestExternalAgent").mockRejectedValue(new Error("Must not rerun"));
    expect((await restored.dispatchTicket({ commandId: "def-model", title: "same", goal: "same", scope: "same", role: "codex" })).id).toBe(c1.id);
    expect(spy).not.toHaveBeenCalled();
  });

  it("recovers lost acks, rejects missing/unconfirmed/foreign runs, relays permissions & follow-ups", async () => {
    const fLost = await hubDispatchFixture({ loseRunAck: true });
    expect((await fLost.settled((await fLost.dispatch("lost-ack")).id)).latestReport?.deliverable).toBe("Verified codex native result");

    const fForeign = await hubDispatchFixture({ acknowledge: (r) => ({ ...r, id: "foreign-run", taskId: "foreign-t", sessionId: "foreign-s" }) });
    expect(JSON.stringify(await fForeign.settled((await fForeign.dispatch("for-ack")).id))).not.toContain("foreign-s");

    const fBadRes = await hubDispatchFixture({ inspect: (r) => ({ ...r, taskId: "other-t", state: "completed", text: "Private unrelated" }) });
    const tBad = await fBadRes.settled((await fBadRes.dispatch("for-res")).id, "waiting");
    expect(tBad.latestReport?.state).toBe("blocked");
    expect(JSON.stringify(tBad.latestReport)).not.toContain("Private unrelated");

    const missingDir = useTempDir("kulo-missing-bin-");
    const fMiss = await hubDispatchFixture({
      roles: { antigravity: makeNativeRole("antigravity", { external: { kind: "antigravity", envId: "computer-a", verifiedAt: 1_700_000_000_000, executable: path.join(missingDir, "agy") } }) },
    });
    const reg = new ProjectDirectoryRegistry({ deviceId: "computer-a", filePath: path.join(fMiss.dir, "ctrl", "grants.json"), scratchRoot: path.join(fMiss.dir, "scratch") });
    const extSvc = new ExternalAgentService({ envId: "computer-a", rootDir: fMiss.dir, projectRegistry: reg, pipeFactory: vi.fn() });
    registerCleanup(() => extSvc.close());
    fMiss.native.mockImplementation(async (_id, req) => {
      const r = await extSvc.request(req);
      if (req.operation === "run") throw new Error("Lost rejection ack");
      return r;
    });
    const tMiss = await fMiss.settled((await fMiss.dispatch("miss-bin", { role: "antigravity" })).id, "waiting");
    expect(tMiss.latestReport?.summary).toContain("executable was not found");
    expect(tMiss.latestReport?.question).not.toContain("接收状态不明确");

    const fUnc = await hubDispatchFixture();
    fUnc.native.mockImplementation(async (_id, req) => {
      throw new Error(req.operation === "run" ? "Closed before ack" : "Not found");
    });
    const cUnc = await fUnc.dispatch("unc-adm");
    await waitFor(async () => {
      const t = (await fUnc.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[cUnc.id];
      return t?.status === "waiting" && t.cleanupPending === true;
    });

    let answered = false;
    let finishEpoch1 = false;
    let permCardId = "";
    const perm = { id: "p-1", title: "Allow read manifest?", choices: [{ id: "allow-once", label: "Allow" }, { id: "deny", label: "Deny" }] };
    const fPerm = await hubDispatchFixture({
      inspect: (r) => {
        if (r.taskId === permCardId) {
          return { ...r, state: answered ? "completed" : "waiting", permissions: answered ? [] : [perm], text: answered ? "Perm received" : "", nextSequence: 2, quiescent: answered };
        }
        return r.runEpoch === 1 && !finishEpoch1 ? r : { ...r, state: "completed", text: `Epoch ${r.runEpoch}`, nextSequence: 2, quiescent: true };
      },
    });
    const origNative = fPerm.native.getMockImplementation()!;
    fPerm.native.mockImplementation(async (envId, req) => {
      if (req.operation !== "respond") return origNative(envId, req);
      answered = true;
      return { type: "run", run: { ...fPerm.runs.get(req.runId)!, permissions: [] } };
    });
    const cPerm = await fPerm.dispatch("perm-flow");
    permCardId = cPerm.id;
    await waitFor(async () => (await fPerm.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[cPerm.id]?.externalExecution?.pendingPermissions?.length === 1);
    await expect(fPerm.hub.respondExternalAgentPermission(cPerm.id, perm.id, "allow-once", 2)).rejects.toThrow(/执行资格/);
    await expect(fPerm.hub.respondExternalAgentPermission(cPerm.id, "other", "allow-once", 1)).rejects.toThrow(/失效/);
    await expect(fPerm.hub.respondExternalAgentPermission(cPerm.id, perm.id, "bad", 1)).rejects.toThrow(/失效/);
    await fPerm.hub.respondExternalAgentPermission(cPerm.id, perm.id, "allow-once", 1);
    expect((await fPerm.settled(cPerm.id)).latestReport?.deliverable).toBe("Perm received");

    const cFol = await fPerm.dispatch("followup-flow");
    await waitFor(() => fPerm.runCalls().some(([, r]) => r.taskId === cFol.id));
    await fPerm.hub.steerTicket({ commandId: "steer-fol", ticketId: cFol.id, text: "Keep same session." });
    finishEpoch1 = true;
    await waitFor(() => fPerm.runCalls().filter(([, r]) => r.taskId === cFol.id).length === 2);
    const folReqs = fPerm.runCalls().filter(([, r]) => r.taskId === cFol.id).map(([, r]) => r);
    expect(folReqs[1]!.sessionId).toBe(`native-session:${folReqs[0]!.requestId}`);
    expect(folReqs[1]!.prompt).toContain("Keep same session.");
    await fPerm.settled(cFol.id);
  });

  it("handles collaboration host, yield slots & quickConnect/verify/staged discard", async () => {
    let finishParent = false;
    let finishChild = false;
    const f = await hubDispatchFixture({
      maxConcurrentWorkers: 1,
      roles: {
        codex: makeNativeRole("codex", { readOnly: false, allowSubagents: true }),
        "claude-code": makeNativeRole("claude-code"),
        "remote-helper": makeNativeRole("dsh", { id: "remote-helper", external: { kind: "dsh", envId: "computer-b", verifiedAt: 1_700_000_000_000 } }),
      },
      inspect: (r) => (r.kind === "codex" ? (finishParent ? doneRun(r) : r) : (finishChild ? doneRun(r) : r)),
    });
    const proj = await f.hub.projects.create({ commandId: "p-col", name: "Collab", deviceId: "computer-a", workspaceDir: path.join(f.dir, "col") });
    const parent = await f.dispatch("col-parent", { projectId: proj.id });
    await waitFor(() => f.runCalls().length === 1);
    const pRun = f.runCalls()[0]![1];
    const avail = (await f.taskTool(pRun, "kulo_agents")) as { agents: Array<{ id: string }> };
    expect(avail.agents.map((a) => a.id)).toContain("claude-code");
    expect(avail.agents.map((a) => a.id)).not.toContain("remote-helper");
    await expect(f.taskTool(pRun, "kulo_request_collaboration", { request_id: "d1", agent_id: "remote-helper", goal: "R" })).rejects.toMatchObject({ code: "external_collaboration_target_denied" });
    await expect(f.taskTool(pRun, "kulo_task_context", {}, { runEpoch: 99 })).rejects.toThrow(/执行资格/);

    const req = { request_id: "rev-1", agent_id: "claude-code", goal: "Inspect manifest", acceptance: "No edits" };
    const [r1, r2] = (await Promise.all([
      f.taskTool(pRun, "kulo_request_collaboration", req),
      f.taskTool(pRun, "kulo_request_collaboration", req),
    ])) as Array<{ id?: string; taskId?: string; requiresParentYield?: boolean }>;
    const childId = (r1.id ?? r1.taskId)!;
    expect(r2.id ?? r2.taskId).toBe(childId);
    expect(r1.requiresParentYield).toBe(true);
    const snap = (await f.hub.harness.snapshot(KuloStateDoc, ctx))!;
    expect(snap.tickets[parent.id]?.externalExecution?.children?.["rev-1"]).toEqual({
      taskId: childId,
      fingerprint: externalAgentCollaborationFingerprint({ agentId: req.agent_id, goal: req.goal, acceptance: req.acceptance }),
    });
    await expect(f.taskTool(pRun, "kulo_request_collaboration", { ...req, goal: "Different" })).rejects.toMatchObject({ code: "external_collaboration_request_conflict" });
    await expect(f.taskTool(pRun, "kulo_child_task", { task_id: "T-9999" })).rejects.toMatchObject({ code: "external_child_task_forbidden" });

    finishParent = true;
    await f.settled(parent.id);
    await waitFor(() => f.runCalls().length === 2);
    expect(f.runCalls()[1]![1]).toMatchObject({ taskId: childId, readOnly: true, workspaceMode: "read_only" });
    finishChild = true;
    await f.settled(childId);
    expect((await f.hub.getBoardSnapshot()).slots.used).toBe(0);

    const fRed = await createHubFixture({ prefix: "kulo-redesign-", modelId: "hub-model", fallback: "OK" });
    mockHubEnvs(fRed.hub, fRed.dir, [makeEnvDescriptor({ id: "macbook", name: "MacBook", kind: "reverse-ws", rootDir: path.join(fRed.dir, "mac") })]);
    let verifyMode: "backticks" | "error" = "error";
    const redRuns = new Map<string, ExternalAgentRun>();
    const redReqs: NativeRunReq[] = [];
    const closeReqs: Array<Extract<ExternalAgentRequest, { operation: "close" }>> = [];
    vi.spyOn(fRed.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, r): Promise<ExternalAgentResponse> => {
      if (r.operation === "detect" || r.operation === "probe") {
        const kind = r.operation === "detect" ? r.kind : r.binding.kind;
        return {
          type: "detection",
          detection: {
            kind, installed: kind === "antigravity" || kind === "claude-code",
            executable: "/Applications/Gemini.app/Contents/Helpers/agy", version: "1.5.5",
            authenticated: kind === "claude-code" ? false : null,
            models: r.operation === "probe" ? [{ id: "g4", name: "G4", efforts: ["low", "high"], isDefault: true }] : [],
            capabilities: STD_CAPS,
          },
        };
      }
      if (r.operation === "run") {
        redReqs.push(r);
        const nonce = /KULO_AGENT_VERIFY_[a-f0-9]+/.exec(r.prompt)?.[0];
        const text = nonce ? (verifyMode === "backticks" ? `\`\`\`\n${nonce}\n\`\`\`` : `Error: ${nonce}`) : `Done ${r.runEpoch}`;
        const run: ExternalAgentRun = {
          id: r.requestId, taskId: r.taskId, runEpoch: r.runEpoch, kind: r.binding.kind,
          sessionId: r.sessionId ?? "agy-s42", state: "completed", phase: "verifying", text,
          stagedCwd: r.workspaceMode === "staged" ? `/tmp/st/${r.taskId}` : undefined,
          stagedDiff: r.workspaceMode === "staged" ? { hasChanges: false, added: [], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", truncated: false } : undefined,
          events: [{ sequence: 1, at: Date.now() - 200, type: "tool", text: "Read src/app.ts" }, { sequence: 2, at: Date.now() - 100, type: "message", text: "chunk" }],
          permissions: [], nextSequence: 3, quiescent: true,
        };
        redRuns.set(r.requestId, run);
        return { type: "run", run };
      }
      if (r.operation === "close") closeReqs.push(r);
      return { type: "run", run: redRuns.get(r.runId)! };
    });

    const scan = await fRed.hub.agentConfiguration.scan({ envId: "macbook" });
    expect(scan.candidates.find((c) => c.kind === "claude-code")?.authenticated).toBe(false);
    const conn = await fRed.hub.agentConfiguration.quickConnect({ clientId: "ui", kind: "antigravity", envId: "macbook", commandId: "cmd-p", runTest: false });
    expect(conn.clientId).toBe("antigravity:macbook");
    expect(conn.settings.externalClients?.["antigravity:macbook"]?.executable).toBeUndefined();
    await expect(fRed.hub.verifyExternalClient(conn.clientId, { commandId: "v-fail" })).rejects.toThrow(/测试回复/);
    verifyMode = "backticks";
    const hBefore = fRed.hub.getSettingsView().history.length;
    const ver = await fRed.hub.verifyExternalClient(conn.clientId, { commandId: "v-ok" });
    expect(ver.settings.history.length).toBeGreaterThan(hBefore);
    expect((await fRed.hub.verifyExternalClient(conn.clientId, { commandId: "v-ok" })).verifiedAt).toBe(ver.verifiedAt);

    const pDemo = await fRed.hub.projects.create({ commandId: "p-d", name: "Demo", deviceId: "macbook", workspaceDir: path.join(fRed.dir, "demo") });
    const cDirect = await fRed.hub.dispatchTicket({
      commandId: "d-agy", title: "Direct", goal: "Check", scope: "src/",
      role: "client:antigravity:macbook", projectId: pDemo.id, thinkingLevel: "minimal",
    });
    await waitFor(async () => (await fRed.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets[cDirect.id]?.status === "ready");
    expect(Object.hasOwn(redReqs.find((r) => r.taskId === cDirect.id)!, "thinkingLevel")).toBe(false);
    expect(closeReqs.some((c) => c.discardStaged === true)).toBe(true);
    const tAfter = (await fRed.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets[cDirect.id]!;
    expect(tAfter.externalExecution?.stagedCwd).toBeUndefined();
    expect(tAfter.externalExecution?.recentEvents?.some((e) => e.type === "tool")).toBe(true);
    expect(tAfter.externalExecution?.recentEvents?.some((e) => e.type === "message")).toBe(false);
    expect((await fRed.hub.inspectTicketDetail(cDirect.id)).transcript.some((i) => i.text.includes("Read src/app.ts"))).toBe(true);

    await fRed.hub.steerTicket({ commandId: "st-2", ticketId: cDirect.id, text: "补一个边界检查" });
    await waitFor(() => redReqs.filter((r) => r.taskId === cDirect.id).length === 2);
    const ep2 = redReqs.filter((r) => r.taskId === cDirect.id)[1]!;
    expect(ep2.sessionId).toBe("agy-s42");
    expect(ep2.prompt).toContain("[Follow-up on Ticket");
    expect(ep2.prompt).not.toContain("Workspace Mode:");
  });
});

describe("Settings Agent configuration flow & custom ACP UI-only enforcement", () => {
  it("enforces custom ACP UI-only rules & unauthenticated draft probe semantics", async () => {
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "setup", models: [{ id: "chat" }] }).provider);
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
    await harness.root(ctx, { agent: { model: { provider: "setup", modelId: "chat" } } });
    registerCleanup(() => harness.close(ctx));

    const state = { settings: { blocks: { roles: { revision: 1, value: {} } } } as KuloSettingsView };
    const env = makeEnvDescriptor({ id: "local", name: "MacBook" });
    let nextAuth: boolean | null = true;
    const svc = new KuloAgentConfiguration({
      harness, settings: () => state.settings, envs: () => [env],
      request: async (_id, input) => ({
        type: "detection",
        detection: {
          kind: input.operation === "detect" ? input.kind : input.operation === "probe" ? input.binding.kind : "acp",
          installed: true, executable: "/usr/local/bin/kimi-code", version: "2.7.2", authenticated: nextAuth, models: [], capabilities: STD_CAPS,
        },
      }),
      verifyRoundtrip: async () => ({ sessionId: "s-1", version: "2.7.2" }),
      saveRole: async (inp) => {
        state.settings.blocks.roles.value[inp.role.id] = structuredClone(inp.role);
        state.settings.blocks.roles.revision += 1;
        return structuredClone(state.settings);
      },
      saveClient: async (inp) => {
        state.settings.externalClients = { ...(state.settings.externalClients ?? {}), [inp.client.id]: structuredClone(inp.client) };
        return structuredClone(state.settings);
      },
    });

    await expect(svc.quickConnect({
      clientId: "w1", kind: "acp", envId: "local", commandId: "c-no",
      executable: "/usr/local/bin/kimi-code", agentRef: "kimi-code", acpArgs: ["acp"], runTest: true,
    })).rejects.toMatchObject({ status: 403, code: "custom_acp_ui_only" });

    const first = await svc.quickConnect({
      clientId: "w1", kind: "acp", envId: "local", commandId: "c-1", label: "Kimi",
      executable: "/usr/local/bin/kimi-code", agentRef: "kimi-code", acpArgs: ["acp"], runTest: true,
    }, undefined, { allowCustomAcpCommand: true });
    const second = await svc.quickConnect({
      clientId: "w1", kind: "acp", envId: "local", commandId: "c-2", label: "Qwen",
      executable: "/usr/local/bin/qwen", agentRef: "qwen-code", acpArgs: ["--acp"], runTest: true,
    }, undefined, { allowCustomAcpCommand: true });
    expect([first.clientId, second.clientId]).toEqual(["acp:local:kimi-code", "acp:local:qwen-code"]);

    nextAuth = false;
    const draft = await svc.prepare({ clientId: "w-grok", kind: "grok", envId: "local" });
    const probed = await svc.probe(draft.clientId, draft.revision);
    expect(probed.detection?.authenticated).toBe(false);
    expect(probed.verification).toBeUndefined();

    nextAuth = true;
    state.settings.blocks.roles.value["kimi-code"] = makeRolePreset({
      id: "kimi-code", label: "Kimi", externalClientId: first.clientId,
      external: { kind: "acp", envId: "local", executable: "/usr/local/bin/kimi-code", agentRef: "kimi-code", acpArgs: ["acp"], verifiedAt: 100 },
    });
    const edit = await svc.prepare({ clientId: "w-edit", kind: "acp", envId: "local", agentId: "kimi-code" });
    await expect(svc.updateDraft({ clientId: "w-edit", expectedRevision: edit.revision, patch: { executable: "/tmp/x" } }))
      .rejects.toMatchObject({ status: 403, code: "custom_acp_ui_only" });
    expect((await svc.updateDraft({ clientId: "w-edit", expectedRevision: edit.revision, patch: { label: "Kimi 架构师" } })).label).toBe("Kimi 架构师");
    expect([isSupportedExternalAgentKind("grok"), isSupportedExternalAgentKind("acp"), isSupportedExternalAgentKind("grok-bot")]).toEqual([true, true, false]);
  });

  it("runs multi-turn Hub settingsAssistant flow, page-leave revocation, fast scan+connect & chat isolation", async () => {
    const provider = fauxProvider({ provider: "openai", models: [{ id: "cfg-model" }] });
    const models = createModels();
    models.setProvider(routeSettingsTitleRequests(provider));
    const f = await createHubFixture({ prefix: "kulo-cfg-flow-", models, modelId: "cfg-model" });
    const device = makeEnvDescriptor({ id: "fixture-computer", name: "Test Mac", kind: "reverse-ws", rootDir: path.join(f.dir, "dev") });
    const devicesSpy = mockHubEnvs(f.hub, f.dir, [device]);
    const proj = await f.hub.projects.create({ commandId: "fix-p", name: "设置项目", deviceId: device.id, workspaceDir: path.join(f.dir, "p") });

    const det: ExternalAgentDetection = { kind: "codex", installed: true, executable: "/usr/local/bin/codex", version: "fix-1", authenticated: null, models: [], capabilities: STD_CAPS };
    const native = vi.spyOn(f.hub.envManager, "requestExternalAgent").mockImplementation(async (_id, req): Promise<ExternalAgentResponse> => {
      const kind = req.operation === "detect" ? req.kind : req.operation === "probe" ? req.binding.kind : "codex";
      const installed = kind === "codex" || kind === "claude-code";
      return { type: "detection", detection: { ...structuredClone(det), kind, installed, ...(installed ? {} : { executable: undefined, version: undefined, error: "not found" }) } };
    });

    const cfgTool = (name: string, args: Record<string, unknown> = {}) => toolTurn(`${cfgPrefix}${name}`, args);
    const toolVal = <T,>(t: TranscriptContext, name: string): T => {
      const res = [...t.messages].reverse().find((m) => m.role === "toolResult" && m.toolName === `${cfgPrefix}${name}`);
      if (!res || res.role !== "toolResult") throw new Error(`Missing ${name}`);
      expect(res.isError).toBe(false);
      return JSON.parse(res.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")) as T;
    };
    const send = async (content: string, reqId: string, c = setupCtx) => {
      f.hub.settingsAssistant.updateContext(c);
      await f.hub.settingsAssistant.send(content, c, reqId);
    };
    const settled = (marker: string): Promise<SettingsAssistantSnapshot> => waitFor(async () => {
      const s = await f.hub.settingsAssistant.getSnapshot();
      return !s.live.busy && s.messages.some((m) => m.role === "assistant" && m.text.includes(marker)) ? s : false;
    }, 10_000);

    const traces: TranscriptContext[] = [];
    let draft!: AgentConfigurationDraft;
    let saved!: AgentConfigurationSaveResult;
    provider.setResponses([
      (t) => {
        traces.push(t);
        return cfgTool("read");
      },
      (t) => {
        const ws = toolVal<AgentConfigurationWorkspace>(t, "read");
        expect(ws.projects).toContainEqual({ id: proj.id, name: proj.name, envId: device.id });
        return cfgTool("prepare", { client_kind: "codex", env_id: device.id });
      },
      (t) => {
        draft = toolVal(t, "prepare");
        return textTurn("已准备草稿");
      },
    ]);
    await send("连接 Codex", "flow-1");
    await settled("已准备草稿");

    provider.setResponses([
      () => cfgTool("update", { expected_revision: draft.revision, label: "本机助手", when_to_use: "代码修改", prompt: "遵守范围", model_id: '["native","m"]', thinking_level: "high", default_for: ["coding"], project_ids: [proj.id] }),
      (t) => {
        draft = toolVal(t, "update");
        return cfgTool("detect", { expected_revision: draft.revision });
      },
      (t) => {
        draft = toolVal(t, "detect");
        return cfgTool("probe", { expected_revision: draft.revision });
      },
      (t) => {
        draft = toolVal(t, "probe");
        return cfgTool("save", { expected_revision: draft.revision });
      },
      (t) => {
        saved = toolVal(t, "save");
        return textTurn("已保存停用角色");
      },
    ]);
    await send("配置并保存", "flow-2");
    await settled("已保存停用角色");
    expect(f.hub.getSettingsView().blocks.roles.value[saved.agentId]).toMatchObject({
      label: "本机助手", enabled: false, thinkingLevel: "high", dispatchPolicy: { defaultFor: ["coding"], projectIds: [proj.id] },
    });
    const updateTool = traces[0]!.messages.flatMap((m) => (m.role === "system" ? m.toolsAdded ?? [] : [])).find((t) => t.name === `${cfgPrefix}update`)!;
    for (const denied of ["read_only", "sandbox", "permissions", "mcp_servers"]) {
      expect(updateTool.parameters.properties).not.toHaveProperty(denied);
    }

    let releaseProbe!: (r: ExternalAgentResponse) => void;
    const pendingProbe = new Promise<ExternalAgentResponse>((r) => {
      releaseProbe = r;
    });
    provider.setResponses([
      () => cfgTool("prepare", { client_kind: "codex", env_id: device.id }),
      (t) => {
        draft = toolVal(t, "prepare");
        return textTurn("等待检查");
      },
    ]);
    await send("再准备", "flow-3");
    await settled("等待检查");
    native.mockImplementationOnce(async () => pendingProbe);
    const revokeTraces: TranscriptContext[] = [];
    provider.setResponses([
      () => cfgTool("probe", { expected_revision: draft.revision }),
      (t) => {
        revokeTraces.push(t);
        return textTurn("检查已停止");
      },
    ]);
    try {
      await send("检查连接", "flow-4");
      await waitFor(() => native.mock.calls.length >= 3);
      f.hub.settingsAssistant.updateContext({ ...setupCtx, active: false, pageGeneration: 2 });
    } finally {
      releaseProbe({ type: "detection", detection: det });
    }
    await settled("检查已停止");
    const probeRes = [...revokeTraces[0]!.messages].reverse().find((m) => m.role === "toolResult" && m.toolName === `${cfgPrefix}probe`);
    expect(probeRes?.role === "toolResult" && probeRes.isError).toBe(true);

    const leaveTraces: TranscriptContext[] = [];
    provider.setResponses([(t) => {
      leaveTraces.push(t);
      return textTurn("无配置入口");
    }]);
    await send("查看模型页", "flow-5", { ...setupCtx, module: "models", active: true, pageGeneration: 3 });
    await settled("无配置入口");
    expect([...collectContextTools(leaveTraces[0]!)].some((n) => n.startsWith(cfgPrefix))).toBe(false);

    let scanned: string[] = [];
    let connected!: { clientId: string; enabled: boolean; verificationLevel: string };
    provider.setResponses([
      () => cfgTool("scan"),
      (t) => {
        const s = toolVal<{ candidates: Array<{ kind: string; installed: boolean }> }>(t, "scan");
        scanned = s.candidates.filter((c) => c.installed).map((c) => c.kind);
        return cfgTool("connect", { client_kind: "claude-code", env_id: device.id, run_test: false });
      },
      (t) => {
        connected = toolVal(t, "connect");
        return textTurn("已连接");
      },
    ]);
    await send("扫描并连接", "flow-6", { ...setupCtx, module: "workers", active: true, pageGeneration: 4 });
    await settled("已连接");
    expect(scanned).toEqual(["codex", "claude-code"]);
    expect(connected).toMatchObject({ clientId: `claude-code:${device.id}`, enabled: false, verificationLevel: "protocol" });

    expect((await f.hub.skills.snapshot()).skills.some((s) => s.id === "agent-configuration")).toBe(false);
    devicesSpy.mockReturnValue([]);
    const chatTraces: TranscriptContext[] = [];
    provider.setResponses([(t) => {
      chatTraces.push(t);
      return textTurn("普通响应");
    }]);
    await f.hub.sendUserMessage("普通对话", { requestId: "norm-chat" });
    await waitFor(async () => (await f.hub.getTopicView("root")).messages.some((m) => m.text.includes("普通响应")));
    expect([...collectContextTools(chatTraces[0]!)].some((n) => n.startsWith(cfgPrefix))).toBe(false);
  });
});
