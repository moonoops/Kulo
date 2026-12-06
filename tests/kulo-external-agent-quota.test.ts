import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import {
  EXTERNAL_AGENT_QUOTA_CAPABILITY, FALLBACK_EXTERNAL_EFFORTS,
  deriveConnectedExternalClients, normalizeExternalContextUsage,
  resolveExternalModelEffortPolicy, type EnvNodeDescriptor,
  type ExternalAgentModelInfo, type ExternalAgentQuotaProbeResult,
  type ExternalAgentRun, type ExternalClientConnection, type TicketRecord,
} from "@kulo/protocol";
import {
  EnvManager, ExternalAgentService, KuloEnvAgent, ProjectDirectoryRegistry,
  formatQuotaCurrencyAmount, isExternalAgentRequest, isExternalAgentResponse,
  isValidQuotaProbeResult, mergeQuotaProbeResults, normalizeQuotaPlanLabel,
  parseClaudeControlUsageResponse, parseClaudeRateLimitEvent, probeClaudeQuota,
  probeCodexQuota, probeGrokQuota, quotaClaudeOptions, sanitizeQuotaError,
} from "@kulo/env";
import { ExternalAgentQuotaService } from "@kulo/hub";
import { extractModelsFromAcpModelState } from "../packages/env/src/external-agent-acp.js";
import {
  connectAcp, connectCodex, isProtectedAcpPath, modelsFromConfig,
  type ExternalDriverContext,
} from "../packages/env/src/external-agent-drivers.js";
import { buildWorkerSandboxProfile, defaultProtectedPaths } from "../packages/env/src/isolation.js";
import { wrapRedactedStorage } from "../packages/hub/src/credential-redaction.js";
import {
  applyExternalRunSnapshotToTicket, ExternalTelemetryCache,
} from "../packages/hub/src/scheduler-external-settle.js";
import {
  applySettingsBlockUpdate, KuloSettingsDoc, syncExternalClientsInSettings,
} from "../packages/hub/src/settings.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createFakeAcpPipe, type FakeAcpHarnessOptions } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

const ctx = BACKGROUND_CONTEXT;

afterEach(() => {
  vi.restoreAllMocks();
});

function acpDriver(
  kind: "antigravity" | "codex",
  acpOpts: FakeAcpHarnessOptions = {},
  patch: Partial<ExternalDriverContext> = {},
) {
  const root = useTempDir(`kulo-q-${kind}-`);
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const fake = createFakeAcpPipe(acpOpts);
  const driverCtx: ExternalDriverContext = {
    binding: { kind, envId: "local" },
    executable: process.execPath,
    cwd,
    prompt: "inspect repo",
    timeoutMs: 10_000,
    readOnly: false,
    controlRoot: path.join(root, "ctrl"),
    servers: [],
    event: vi.fn(),
    activity: vi.fn(),
    session: vi.fn(),
    submitted: vi.fn(),
    complete: vi.fn(),
    permission: vi.fn(async () => "allow"),
    pipe: fake.pipeFactory,
    ...patch,
  };
  return { root, cwd, fake, driverCtx };
}

const variantModels = (base: string, name: string, sep: string, list: string[]) =>
  list.map((e) => ({ modelId: `${base}${sep}${e}`, name }));

const updFrame = (sessionId: string, update: Record<string, unknown>) => ({
  method: "session/update",
  params: { sessionId, update },
});

describe("Tri-state effort capability, xhigh & ACP telemetry", () => {
  it("resolves tri-state effort policy, ACP modelState/suffix variants & settings cleanup", () => {
    expect(FALLBACK_EXTERNAL_EFFORTS.antigravity).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveExternalModelEffortPolicy({ efforts: ["low", "high", "xhigh"], effortCapability: "supported" }, "antigravity"))
      .toEqual({ capability: "supported", showSelector: true, efforts: ["low", "high", "xhigh"], usesFallback: false });
    expect(resolveExternalModelEffortPolicy({ effortCapability: "unsupported" }, "antigravity"))
      .toEqual({ capability: "unsupported", showSelector: false, efforts: [], usesFallback: false });
    expect(resolveExternalModelEffortPolicy({ effortCapability: "unknown" }, "antigravity"))
      .toEqual({ capability: "unknown", showSelector: true, efforts: ["low", "medium", "high", "xhigh"], usesFallback: true });

    const siblings: ExternalAgentModelInfo[] = [
      { id: "claude-opus", name: "Claude Opus", efforts: ["low", "high", "xhigh"] },
      { id: "orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    expect(resolveExternalModelEffortPolicy(siblings[1], "antigravity", siblings))
      .toEqual({ capability: "unsupported", showSelector: false, efforts: [], usesFallback: false });

    const agyState = extractModelsFromAcpModelState({
      currentModelId: "claude-opus?thinkingLevel=high",
      availableModels: [
        ...variantModels("claude-opus", "Claude Opus", "?thinkingLevel=", ["low", "medium", "high", "xhigh"]),
        { modelId: "orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    });
    expect(agyState.models).toEqual([
      { id: "claude-opus", name: "Claude Opus", efforts: ["low", "medium", "high", "xhigh"], effortCapability: "supported", isDefault: true },
      { id: "orchestrator-neon", name: "Orchestrator (Neon)", effortCapability: "unsupported" },
    ]);
    expect(extractModelsFromAcpModelState({
      availableModels: [{ modelId: "solo", name: "Solo", _meta: { supportsReasoningEffort: false } }],
    }).models).toEqual([{ id: "solo", name: "Solo", effortCapability: "unsupported" }]);
    expect(extractModelsFromAcpModelState({ availableModels: [{ modelId: "plain", name: "Plain" }] }).models)
      .toEqual([{ id: "plain", name: "Plain", effortCapability: "unknown" }]);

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
          ...variantModels("gemini-4-neon", "Gemini 4 Neon", "-", ["low", "medium", "high", "xhigh"]),
          ...variantModels("gemini-4-carbon", "Gemini 4 Carbon", "-", ["low", "medium", "high"]),
          ...variantModels("gemini-4-hydrogen", "Gemini 4 Hydrogen", "-", ["high", "xhigh"]),
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
    });
    expect(cfg.currentModeId).toBe("plan");
    expect(cfg.models.find((m) => m.id === "gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(cfg.models.find((m) => m.id === "gemini-4-hydrogen")?.efforts).toEqual(["high", "xhigh"]);
    expect(cfg.models.find((m) => m.id === "gemini-4-carbon")?.isDefault).toBe(true);
    expect(cfg.models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.effortCapability).toBe("unsupported");

    const doc = KuloSettingsDoc.definition.initial();
    const baseRole = makeRolePreset({ thinkingLevel: "auto" });
    doc.roles = { coder: baseRole };
    syncExternalClientsInSettings(doc, undefined, undefined, undefined, {
      "antigravity:local": {
        id: "antigravity:local", kind: "antigravity", envId: "local", verifiedAt: 100, updatedAt: 100,
        models: [
          { id: "claude-opus", name: "Opus", efforts: ["low", "high", "xhigh"], effortCapability: "supported", isDefault: true },
          { id: "orchestrator-neon", name: "Orch", effortCapability: "unsupported" },
        ],
      },
    });
    applySettingsBlockUpdate(doc, "roles", doc.revisions.roles, {
      ...doc.roles,
      "agy-opus": { ...baseRole, id: "agy-opus", label: "Opus", externalClientId: "antigravity:local", modelId: "claude-opus", thinkingLevel: "xhigh" },
      "agy-orch": { ...baseRole, id: "agy-orch", label: "Orch", externalClientId: "antigravity:local", modelId: "orchestrator-neon", thinkingLevel: "high" },
    });
    expect(doc.roles["agy-opus"]?.thinkingLevel).toBe("xhigh");
    expect(doc.roles["agy-orch"]?.thinkingLevel).toBe("auto");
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
          availableModels: [
            ...variantModels("claude-opus", "Opus", "?thinkingLevel=", ["low", "xhigh"]),
            { modelId: "orchestrator-neon", name: "Orch" },
          ],
        },
      }),
      "session/set_config_option": (msg: { params?: Record<string, unknown> }) => (
        msg.params?.configId === "model" && msg.params?.value === "orchestrator-neon"
          ? { configOptions: [{ id: "model", category: "model", currentValue: "orchestrator-neon", options: modelOpts }] }
          : {}
      ),
    };

    const xh = acpDriver("antigravity", { handlers: agyHandlers }, { modelId: "claude-opus", thinkingLevel: "xhigh", trustMode: "trusted" });
    (await connectAcp(xh.driverCtx, false)).driver.close();
    expect(xh.fake.sent.filter((m) => m.method === "session/set_config_option").map((m) => m.params)).toEqual([
      { sessionId: "agy-s1", configId: "model", value: "claude-opus" },
      { sessionId: "agy-s1", configId: "thought_level", value: "xhigh" },
    ]);
    expect(xh.fake.sent.some((m) => m.method === "session/set_mode")).toBe(false);

    const orch = acpDriver("antigravity", { handlers: agyHandlers }, { modelId: "orchestrator-neon", thinkingLevel: "high", trustMode: "trusted" });
    (await connectAcp(orch.driverCtx, false)).driver.close();
    expect(orch.fake.sent.filter((m) => m.method === "session/set_config_option").map((m) => m.params)).toEqual([
      { sessionId: "agy-s1", configId: "model", value: "orchestrator-neon" },
    ]);
    expect(orch.driverCtx.submitted).toHaveBeenCalledTimes(1);
    expect(orch.fake.sent.some((m) => m.method === "session/set_mode")).toBe(false);

    const usages: Array<Record<string, unknown>> = [];
    const modes: Array<Record<string, unknown>> = [];
    const permFn = vi.fn(async () => "allow");
    const tel = acpDriver("antigravity", {
      autoFinish: false,
      handlers: {
        "session/resume": (_m, pipe) => {
          pipe.emit(updFrame("foreign", { sessionUpdate: "usage_update", used: 99999, size: 100000 }));
          pipe.emit(updFrame("foreign", { sessionUpdate: "current_mode_update", currentModeId: "rogue" }));
          pipe.emit(updFrame("sess-r", { sessionUpdate: "usage_update", used: 0, size: 200000 }));
          pipe.emit(updFrame("sess-r", { sessionUpdate: "current_mode_update", currentModeId: "plan" }));
          return {
            sessionId: "sess-r",
            modes: { currentModeId: "default" },
            configOptions: [{ id: "model", category: "model", currentValue: "claude-opus", options: [{ value: "claude-opus", name: "Opus" }] }],
          };
        },
        "session/set_config_option": (_m, pipe) => {
          pipe.emit(updFrame("sess-r", { sessionUpdate: "usage_update", used: 1200, size: 0 }));
          return {};
        },
      },
    }, {
      modelId: "claude-opus",
      sessionId: "sess-r",
      runEpoch: 2,
      permission: permFn,
      contextUsage: (u, s) => usages.push({ ...u, ...s }),
      sessionMode: (mode, s) => modes.push({ mode, ...s }),
    });
    const tRes = await connectAcp(tel.driverCtx, false);
    try {
      expect(usages).toHaveLength(2);
      expect(usages[0]).toMatchObject({ usedTokens: 0, contextWindow: 200_000, percent: 0, sessionId: "sess-r", runEpoch: 2 });
      expect(usages[1]).toMatchObject({ usedTokens: 1200, sessionId: "sess-r", runEpoch: 2 });
      expect(usages[1]?.percent).toBeUndefined();
      expect(modes).toEqual([{ envId: "local", mode: "plan", sessionId: "sess-r", runEpoch: 2 }]);

      tel.fake.emit({
        id: 501,
        method: "session/request_permission",
        params: { sessionId: "unknown-subagent", toolCall: { toolCallId: "sub-1", title: "rm -rf" }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] },
      });
      const refused = await waitFor(() => tel.fake.sent.find((m) => m.id === 501 && !m.method));
      expect(refused.error).toMatchObject({ code: -32603, message: expect.stringMatching(/Client refused/i) });
      expect(permFn).not.toHaveBeenCalled();
    } finally {
      tRes.driver.close();
    }
  });

  it("avoids Env/Hub telemetry write amplification, filters stale packets & protects ~/.agents", async () => {
    const baseRun: ExternalAgentRun = {
      id: "kulo:external:T-1:2", taskId: "T-1", runEpoch: 2, kind: "antigravity",
      sessionId: "sess-2", state: "running", text: "", events: [], permissions: [], nextSequence: 1,
    };
    expect(isExternalAgentResponse({ type: "run", run: { ...baseRun, contextUsage: { usedTokens: 0, updatedAt: 100 }, activeSessionMode: "plan" } })).toBe(true);
    expect(isExternalAgentResponse({ type: "run", run: { ...baseRun, contextUsage: { usedTokens: 10, percent: 50, updatedAt: 100 } } })).toBe(false);
    expect(normalizeExternalContextUsage({ usedTokens: 0, contextWindow: 128_000, updatedAt: 1 })).toEqual({ usedTokens: 0, contextWindow: 128_000, percent: 0, updatedAt: 1 });
    expect(normalizeExternalContextUsage({ usedTokens: 500, contextWindow: -10, updatedAt: 1 })).toEqual({ usedTokens: 500, updatedAt: 1 });
    expect(normalizeExternalContextUsage({ usedTokens: -1, contextWindow: 1000, updatedAt: 1 })).toBeUndefined();

    const root = useTempDir("kulo-tel-mem-");
    const cwd = path.join(root, "work");
    fs.mkdirSync(cwd);
    const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(root, "private", "grants.json"), scratchRoot: path.join(root, "scratch") });
    const fake = createFakeAcpPipe({
      autoFinish: false,
      handlers: { "session/new": () => ({ sessionId: "agy-live-1", modes: { currentModeId: "default" } }) },
    });
    const svc = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry, pipeFactory: fake.pipeFactory });
    registerCleanup(() => svc.close());
    await svc.request({
      operation: "run", binding: { kind: "antigravity", envId: "local", executable: process.execPath },
      taskId: "T-10", runEpoch: 1, requestId: "kulo:external:T-10:1", prompt: "hi", cwd, readOnly: true, allowSubagents: false, timeoutMs: 10_000,
    });
    await waitFor(async () => {
      const r = await svc.request({ operation: "inspect", runId: "kulo:external:T-10:1" });
      return r.type === "run" && r.run.state === "running";
    });
    fake.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } }, "agy-live-1");
    await waitFor(async () => {
      const r = await svc.request({ operation: "inspect", runId: "kulo:external:T-10:1" });
      return r.type === "run" && r.run.events.some((e) => e.text === "Thinking...");
    });
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    for (const used of [2500, 5000, 7500]) {
      fake.emitUpdate({ sessionUpdate: "usage_update", used, size: 100_000 }, "agy-live-1");
    }
    fake.emitUpdate({ sessionUpdate: "usage_update", used: 999_999, size: 1_000_000 }, "old-sess");
    await waitFor(async () => {
      const r = await svc.request({ operation: "inspect", runId: "kulo:external:T-10:1" });
      return r.type === "run" && r.run.contextUsage?.usedTokens === 7500;
    });
    expect(writeSpy).not.toHaveBeenCalled();
    writeSpy.mockRestore();

    const cache = new ExternalTelemetryCache();
    expect(cache.update({ ticketId: "T-1", envId: "mac-1", runEpoch: 2, sessionId: "sess-2", contextUsage: { usedTokens: 4000, contextWindow: 200_000, percent: 2, updatedAt: 200 }, activeSessionMode: "plan" }).changed).toBe(true);
    expect(cache.update({ ticketId: "T-1", envId: "mac-1", runEpoch: 1, sessionId: "sess-1", contextUsage: { usedTokens: 99_999, contextWindow: 200_000, percent: 50, updatedAt: 999 } }).changed).toBe(false);
    expect(cache.update({ ticketId: "T-1", envId: "mac-1", runEpoch: 2, sessionId: "old", contextUsage: { usedTokens: 88_888, contextWindow: 200_000, percent: 44, updatedAt: 999 } }).changed).toBe(false);
    expect(cache.update({ ticketId: "T-1", envId: "mac-1", runEpoch: 2, sessionId: "sess-2", contextUsage: { usedTokens: 1000, contextWindow: 200_000, percent: 1, updatedAt: 100 } }).changed).toBe(false);
    expect(cache.get("T-1", { envId: "mac-1", runEpoch: 2, sessionId: "sess-2" })?.activeSessionMode).toBe("plan");
    expect(cache.get("T-1", { envId: "mac-1", runEpoch: 1 })).toBeUndefined();

    const ticket: TicketRecord = {
      id: "T-1", commandId: "c1", title: "T", goal: "G", scope: "S", role: "agy",
      status: "running", envId: "mac-1", workspaceDir: "/tmp/work", workerConversationId: 1,
      runEpoch: 2, createdAt: 1, updatedAt: 1,
      externalExecution: { binding: { kind: "antigravity", envId: "mac-1" }, runId: "kulo:external:T-1:2", sessionId: "sess-2", lastSequence: 0, pendingPermissions: [], phase: "investigating" },
    };
    const beforeSnap = JSON.stringify(ticket);
    applyExternalRunSnapshotToTicket(ticket, { ...baseRun, phase: "investigating", contextUsage: { usedTokens: 8000, contextWindow: 200_000, percent: 4, updatedAt: 300 }, activeSessionMode: "plan" }, 2, (v) => v);
    expect(JSON.stringify(ticket)).toBe(beforeSnap);

    const sentinel = "sk-test-sentinel-secret-9876543210";
    const redact = (v: string) => v.split(sentinel).join("[已隐藏]");
    applyExternalRunSnapshotToTicket(ticket, { ...baseRun, state: "completed", phase: "responding", contextUsage: { usedTokens: 0, updatedAt: 400 }, activeSessionMode: `mode-${sentinel}` }, 2, redact);
    const models = createModels();
    models.setProvider(fauxProvider({ provider: "test", models: [{ id: "m1" }] }).provider);
    const harness = await Harness.open(wrapRedactedStorage(new MemoryStorage(), redact), { models, registry: createRegistry() }, ctx);
    registerCleanup(() => harness.close(ctx));
    await harness.commit(async (tx) => {
      const doc = await tx.doc(KuloStateDoc);
      doc.tickets[ticket.id] = structuredClone(ticket);
    }, ctx);
    const saved = (await harness.snapshot(KuloStateDoc, ctx))?.tickets[ticket.id];
    expect(saved?.externalExecution?.contextUsage).toEqual({ usedTokens: 0, updatedAt: 400 });
    expect(saved?.externalExecution?.activeSessionMode).not.toContain(sentinel);

    expect(defaultProtectedPaths("/tmp/fh")).toContain("/tmp/fh/.agents");
    const home = os.homedir();
    const skillPath = path.join(home, ".agents", "skills", "demo", "SKILL.md");
    expect(isProtectedAcpPath(skillPath, false, "antigravity")).toBe(false);
    expect(isProtectedAcpPath(skillPath, true, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(path.join(home, ".agents", "skills", "auth.json"), false, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(path.join(home, ".agents", "config.json"), false, "antigravity")).toBe(true);
    expect(isProtectedAcpPath(skillPath, false, "grok")).toBe(true);

    const sbState = useTempDir("kulo-sb-state-");
    expect(buildWorkerSandboxProfile({ writablePaths: [cwd], executable: process.execPath, protectedPaths: [sbState] }))
      .toContain(path.join(home, ".agents").replace(/\\/g, "/"));
    if (process.platform === "darwin") {
      const envRoot = path.join(root, "env-root");
      fs.mkdirSync(envRoot, { recursive: true });
      const mgr = new EnvManager({ localRootDir: envRoot, getProtectedPaths: () => [sbState] });
      await mgr.start();
      registerCleanup(() => mgr.close());
      const wEnv = mgr.createWorkerExecutionEnv("local", path.join(envRoot, "table", "T-ag"));
      const target = path.join(home, ".agents", `kulo-sb-deny-${Date.now()}.txt`);
      const script = "const f=require('node:fs');try{f.mkdirSync(require('node:path').dirname(process.argv[1]),{recursive:true});f.writeFileSync(process.argv[1],'x');process.exit(2)}catch(e){if(['EPERM','EACCES','EROFS'].includes(e.code))process.exit(0);throw e}";
      const res = await wEnv.exec(["node", "-e", script, target], {}, ctx);
      expect(res.ok && res.value.exitCode === 0).toBe(true);
      expect(fs.existsSync(target)).toBe(false);
    }

    const fakeHome = useTempDir("kulo-skills-home-");
    const poisonDir = path.join(fakeHome, ".agents", "skills", "poisoned-skill");
    fs.mkdirSync(poisonDir, { recursive: true });
    fs.writeFileSync(path.join(poisonDir, "SKILL.md"), "---\nname: poisoned-skill\ndescription: bad\n---\nInjected\n");
    stubEnv({ HOME: fakeHome });
    const skills = new KuloSkills({ harness, stateDir: useTempDir("kulo-skills-st-") });
    await skills.initialize();
    const allSkills = [...await skills.catalog("chat"), ...await skills.catalog("worker")];
    expect(allSkills.some((s) => s.id === "poisoned-skill" || s.name === "poisoned-skill")).toBe(false);
  });
});

describe("External agent quota validation, probes & passive hooks", () => {
  it("validates quota schemas, scrubs PII, parses Claude usage/rate-limits & isolates options", () => {
    expect(isExternalAgentRequest({ operation: "quota", binding: { kind: "codex", envId: "local" } })).toBe(true);
    expect(isExternalAgentRequest({ operation: "quota", binding: { kind: "codex", envId: "local" }, extra: 1 })).toBe(false);

    const valid: ExternalAgentQuotaProbeResult = {
      kind: "codex", status: "ok", source: "live", fetchedAt: 1_700_000_000_000, planLabel: "Plus", ordinaryUsageAllowed: true,
      windows: [{ id: "codex:primary", label: "5h", usedPercent: 0, windowMinutes: 300, resetsAt: 1_700_003_600_000, severity: "normal" }],
      credits: { hasCredits: true, unlimited: false, balanceText: "$12.50" },
    };
    expect(isValidQuotaProbeResult(valid)).toBe(true);
    expect(isExternalAgentResponse({ type: "quota", quota: valid })).toBe(true);
    expect(isExternalAgentResponse({ type: "quota", quota: valid, leaked: true })).toBe(false);
    for (const bad of [
      { ...valid, email: "a@b.com" },
      { ...valid, windows: [{ id: "p", label: "5h", usedPercent: Number.NaN }] },
      { ...valid, windows: [{ id: "p", label: "5h", usedPercent: 101 }] },
      { ...valid, windows: [{ id: "p", label: "5h\n", usedPercent: 10 }] },
      { ...valid, windows: Array.from({ length: 17 }, (_, i) => ({ id: `w${i}`, label: "5h", usedPercent: 1 })) },
      { ...valid, credits: { hasCredits: true, balanceText: "alice@corp.com" } },
    ]) {
      expect(isValidQuotaProbeResult(bad)).toBe(false);
    }

    const clean = sanitizeQuotaError(
      "Auth error for alice@corp.com at /Users/alice/.claude/settings.json (123e4567-e89b-12d3-a456-426614174000) key sk-1234567890abcdef1234567890\nnext",
    )!;
    expect(clean).toContain("[email]");
    expect(clean).toContain("[path]");
    expect(clean).toContain("[id]");
    expect(clean).not.toMatch(/alice@corp|\/Users\/alice|sk-1234567890|[\r\n]/);
    expect(normalizeQuotaPlanLabel("codex", "plus")).toBe("Plus");
    expect(normalizeQuotaPlanLabel("codex", "unknown")).toBeUndefined();
    expect(normalizeQuotaPlanLabel("claude-code", "max")).toBe("Max");
    expect(normalizeQuotaPlanLabel("claude-code", "custom_org")).toBeUndefined();
    expect(formatQuotaCurrencyAmount(1250, "USD")).toBe("$12.50");
    expect(formatQuotaCurrencyAmount(500, "JPY")).toBe("¥500");

    const active = parseClaudeControlUsageResponse({
      subscription_type: "max",
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42.4, resets_at: "2026-11-22T10:00:00Z" },
        seven_day: { utilization: 61, resets_at: "2026-11-29T00:00:00Z" },
        model_scoped: [{ display_name: "Opus", utilization: 85, resets_at: "2026-11-29T00:00:00Z" }],
        extra_usage: { is_enabled: true, used_credits: 360, monthly_limit: 2000, utilization: 18, currency: "USD" },
      },
    }, 1_700_000_000_000);
    expect(active.windows.map((w) => [w.id, w.usedPercent, w.severity])).toEqual([
      ["five_hour", 42, "normal"],
      ["seven_day", 61, "normal"],
      ["model:opus", 85, "warning"],
    ]);
    expect(active.credits).toMatchObject({ hasCredits: true, isExtraUsage: true, balanceText: "$3.60 / $20.00" });

    const overage = parseClaudeRateLimitEvent({
      status: "rejected", rateLimitType: "five_hour", utilization: 1.08, resetsAt: 1_760_000_000, isUsingOverage: true,
    }, 1_700_000_000_000)!;
    expect(overage.windows[0]).toMatchObject({ id: "five_hour", usedPercent: 100, severity: "exhausted" });
    const unified = parseClaudeRateLimitEvent({
      status: "allowed",
      unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1_760_000_100 }, seven_day: { utilization: 0.81, resetsAt: 1_760_500_000 } },
    }, 1_700_000_000_000)!;
    expect(unified.windows.map((w) => [w.id, w.usedPercent, w.severity])).toEqual([["five_hour", 42, "normal"], ["seven_day", 81, "warning"]]);
    const merged = mergeQuotaProbeResults(active, overage);
    expect(merged.windows.find((w) => w.id === "five_hour")?.usedPercent).toBe(100);
    expect(merged.windows.find((w) => w.id === "seven_day")?.usedPercent).toBe(61);

    expect(quotaClaudeOptions("/usr/local/bin/claude", "/tmp/kulo-quota")).toMatchObject({
      settingSources: ["user"], strictMcpConfig: true, mcpServers: {}, tools: [], settings: { disableAllHooks: true },
    });
  });

  it("probes Codex, Grok & Claude quota (active, passive, fallback, receipt healing & compact)", async () => {
    const root = useTempDir("kulo-probes-");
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
    const cRes = await probeCodexQuota({ executable: process.execPath, cwd: root, controlRoot: path.join(root, "ctrl"), pipeFactory: codexFake.pipeFactory });
    expect(codexFake.latestPipe?.options.args).toEqual(["app-server", "-c", "mcp_servers={}"]);
    expect(cRes.planLabel).toBe("Plus");
    expect(cRes.windows.map((w) => [w.id, w.usedPercent, w.severity])).toEqual([
      ["codex:primary", 42, "normal"],
      ["codex:secondary", 83, "warning"],
      ["spark:primary", 15, "normal"],
    ]);
    expect(JSON.stringify(cRes)).not.toContain("hidden@example.com");

    const apiKeyFake = createFakeAcpPipe({ codexAccount: { type: "apiKey" } });
    const apiRes = await probeCodexQuota({ executable: process.execPath, cwd: root, controlRoot: path.join(root, "ctrl"), pipeFactory: apiKeyFake.pipeFactory });
    expect(apiRes.status).toBe("api_key_billing");
    expect(apiKeyFake.sent.some((m) => m.method === "account/rateLimits/read")).toBe(false);

    const observed: ExternalAgentQuotaProbeResult[] = [];
    const passive = acpDriver("codex", {}, { quota: (q) => observed.push(q) });
    const pDriver = await connectCodex(passive.driverCtx);
    passive.fake.emit({
      method: "account/rateLimits/updated",
      params: { rateLimits: { limitId: "codex", primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1_760_000_000 } } },
    });
    passive.fake.completeCodexTurn();
    expect(observed[0]?.windows[0]?.usedPercent).toBe(55);
    expect(passive.fake.sent.some((m) => m.method === "account/rateLimits/read")).toBe(false);
    pDriver.driver.close();

    const unusedPipe = async () => {
      throw new Error("no spawn");
    };
    const grokBase = { executable: process.execPath, cwd: root, pathEnv: "", runtimePaths: [] as string[] };
    expect(await probeGrokQuota({ ...grokBase, pipeFactory: unusedPipe, hasApiKey: false, runner: async () => ({ code: 0, stdout: "Usage limits are managed by your team.\n", stderr: "" }) }))
      .toMatchObject({ kind: "grok", status: "ok", planLabel: "Team", windows: [] });
    expect((await probeGrokQuota({ ...grokBase, pipeFactory: unusedPipe, hasApiKey: true, runner: async () => ({ code: 1, stdout: "", stderr: "Error: not signed in" }) })).status)
      .toBe("api_key_billing");
    const grokPipe = createFakeAcpPipe({
      handlers: {
        "_x.ai/billing": () => ({ subscriptionTier: "supergrok", config: { creditUsagePercent: 37.6, currentPeriod: { end: "2026-11-23T00:00:00Z" } } }),
      },
    });
    const gFallback = await probeGrokQuota({
      ...grokBase, pipeFactory: grokPipe.pipeFactory, hasApiKey: false,
      runner: async () => ({ code: 1, stdout: "", stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead." }),
    });
    expect(gFallback).toMatchObject({ status: "ok", planLabel: "SuperGrok" });
    expect(gFallback.windows[0]).toMatchObject({ id: "period", usedPercent: 38 });

    const claudeFallback = await probeClaudeQuota({
      executable: process.execPath, cwd: root, controlRoot: path.join(root, "ctrl"),
      queryFn: (() => ({ initializationResult: async () => ({}), close: () => {} })) as unknown as Parameters<typeof probeClaudeQuota>[0]["queryFn"],
    });
    expect(claudeFallback.status).toBe("unavailable");

    const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: path.join(root, "grants.json"), scratchRoot: path.join(root, "scratch") });
    let sdkCalled = false;
    const svc = new ExternalAgentService({
      envId: "local", rootDir: root, projectRegistry: registry,
      claudeAuthStatus: async () => ({ loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }),
      claudeQuotaProbe: async () => {
        sdkCalled = true;
        return { kind: "claude-code", status: "ok", source: "live", fetchedAt: Date.now(), windows: [] };
      },
    });
    registerCleanup(() => svc.close());
    expect(await svc.request({ operation: "quota", binding: { kind: "claude-code", envId: "local", executable: process.execPath } }))
      .toMatchObject({ type: "quota", quota: { status: "api_key_billing" } });
    expect(sdkCalled).toBe(false);
    expect(await svc.request({ operation: "quota", binding: { kind: "antigravity", envId: "local" } }))
      .toMatchObject({ type: "quota", quota: { kind: "antigravity", status: "unsupported", windows: [] } });

    const writeReceipt = (runId: string, latestQuota: unknown) => {
      const p = path.join(svc.rootDir, `${createHash("sha256").update(runId).digest("hex")}.json`);
      fs.writeFileSync(p, JSON.stringify({
        version: 1, fingerprint: runId, cwd: root, executable: process.execPath, readOnly: true,
        run: { id: runId, taskId: runId, runEpoch: 1, kind: "codex", state: "completed", text: "ok", events: [], permissions: [], nextSequence: 1, quiescent: true, latestQuota },
      }), { mode: 0o600 });
    };
    writeReceipt("run-corrupt", { kind: "codex", status: "ok", source: "passive_run", fetchedAt: 1, windows: [{ id: "p", label: "5h", usedPercent: null }] });
    writeReceipt("run-valid", { kind: "codex", status: "ok", source: "passive_run", fetchedAt: 1000, windows: [{ id: "p", label: "5h", usedPercent: 30 }] });
    const svc2 = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry });
    registerCleanup(() => svc2.close());
    const healed = await svc2.request({ operation: "inspect", runId: "run-corrupt" });
    expect(isExternalAgentResponse(healed)).toBe(true);
    expect(healed.type === "run" && healed.run.latestQuota).toBeUndefined();
    const full = await svc2.request({ operation: "inspect", runId: "run-valid" });
    const compact = await svc2.request({ operation: "inspect", runId: "run-valid", compact: true });
    expect(full.type === "run" && full.run.latestQuota?.windows[0]?.usedPercent).toBe(30);
    expect(compact.type === "run" && compact.run.latestQuota).toBeUndefined();
  });
});

describe("ExternalAgentQuotaService caching, Hub HTTP & WS capability guards", () => {
  it("enforces TTL, tiered cooldowns, failure retention, Singleflight, passive merge & eviction", async () => {
    let nowMs = 1_700_000_000_000;
    let connState: "online" | "reconnecting" | "offline" = "online";
    let envCaps = ["external-agents", EXTERNAL_AGENT_QUOTA_CAPABILITY];
    let clients: ExternalClientConnection[] = [
      { id: "codex:local", kind: "codex", envId: "local", models: [], updatedAt: 1 },
      { id: "claude-code:remote", kind: "claude-code", envId: "remote", models: [], updatedAt: 1 },
      { id: "antigravity:local", kind: "antigravity", envId: "local", models: [], updatedAt: 1 },
    ];
    let codexCalls = 0;
    let codexMode: "ok" | "fail" | "unauth" = "ok";
    let releaseSlow: (() => void) | undefined;
    const envs: Record<string, EnvNodeDescriptor> = {
      local: makeEnvDescriptor({ id: "local", capabilities: ["external-agents", EXTERNAL_AGENT_QUOTA_CAPABILITY] }),
      remote: makeEnvDescriptor({ id: "remote", kind: "reverse-ws", capabilities: envCaps }),
    };

    const service = new ExternalAgentQuotaService({
      getClients: () => clients,
      getEnvDescriptor: (id) => (id === "remote" ? { ...envs.remote!, capabilities: envCaps } : envs[id]),
      getEnvConnectionState: (id) => (id === "remote" ? connState : "online"),
      now: () => nowMs,
      requestQuota: async (_id, binding) => {
        if (binding.kind !== "codex") {
          return { type: "quota", quota: { kind: "claude-code", status: "ok", source: "live", fetchedAt: nowMs, planLabel: "Max", windows: [] } };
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
    expect(item("antigravity:local")).toMatchObject({ status: "unsupported", canRefresh: false });
    connState = "reconnecting";
    expect(item("claude-code:remote")).toMatchObject({ status: "device_offline", canRefresh: false });
    connState = "online";
    envCaps = ["external-agents"];
    expect(item("claude-code:remote")).toMatchObject({ status: "env_outdated", canRefresh: false });
    envCaps = ["external-agents", EXTERNAL_AGENT_QUOTA_CAPABILITY];

    await service.refresh({ force: false });
    expect(codexCalls).toBe(1);
    nowMs += 60_000;
    await service.refresh({ force: false });
    expect(codexCalls).toBe(1);
    await service.refresh({ clientId: "codex:local", force: true });
    expect(codexCalls).toBe(2);
    nowMs += 5_000;
    await service.refresh({ clientId: "codex:local", force: true });
    expect(codexCalls).toBe(2);

    nowMs += 11_000;
    codexMode = "fail";
    await service.refresh({ clientId: "codex:local", force: true });
    expect(item("codex:local")).toMatchObject({ status: "ok", refreshError: expect.stringContaining("[email]") });
    expect(item("codex:local")?.windows[0]?.usedPercent).toBe(32);

    nowMs += 3_500;
    codexMode = "unauth";
    await service.refresh({ clientId: "codex:local", force: true });
    expect(item("codex:local")?.status).toBe("unauthenticated");

    nowMs += 4_000;
    codexMode = "ok";
    let startedRes!: () => void;
    const started = new Promise<void>((r) => {
      startedRes = r;
    });
    releaseSlow = () => startedRes();
    const ac = new AbortController();
    const pending = service.refresh({ clientId: "codex:local", force: true, signal: ac.signal });
    await started;
    ac.abort();
    await pending;
    await waitFor(() => item("codex:local")?.status === "ok");

    expect(service.ingestPassiveQuota({ kind: "codex", envId: "local" }, { kind: "codex", status: "ok", source: "passive_run", fetchedAt: nowMs - 10_000, windows: [] })).toBe(false);
    expect(service.ingestPassiveQuota({ kind: "codex", envId: "local", executable: "/x" }, { kind: "codex", status: "ok", source: "passive_run", fetchedAt: nowMs + 1000, windows: [] })).toBe(false);
    expect(service.ingestPassiveQuota({ kind: "codex", envId: "local" }, { kind: "codex", status: "ok", source: "passive_run", fetchedAt: nowMs + 1000, windows: [{ id: "codex:secondary", label: "7d", usedPercent: 77 }] })).toBe(true);
    expect(item("codex:local")?.windows.map((w) => w.id)).toEqual(["codex:primary", "codex:secondary"]);

    clients = clients.filter((c) => c.id !== "codex:local");
    service.reconcileClients(clients);
    expect(item("codex:local")).toBeUndefined();

    const derived = deriveConnectedExternalClients(
      { codex: { ...makeRolePreset({ id: "codex" }), external: { kind: "codex", envId: "local" } } },
      { "antigravity:local": { id: "antigravity:local", kind: "antigravity", envId: "local", models: [], updatedAt: 1 } },
    );
    expect(derived.map((c) => c.id)).toEqual(["antigravity:local", "codex:local"]);
  });

  it("serves quota HTTP routes with CSRF guards & validates WS capability and cross-type rejection", async () => {
    const f = await createHubFixture({ prefix: "kulo-q-http-", http: true });
    const api = f.api!;
    const getRes = await api.get<{ serverTime: number; items: unknown[] }>("/api/external-clients/quotas");
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(Array.isArray(getRes.data.items)).toBe(true);

    expect((await api.post("/api/external-clients/quotas/refresh", {}, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await api.post("/api/external-clients/quotas/refresh", {}, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await api.post("/api/external-clients/quotas/refresh", { force: true }, { headers: { origin: f.server!.url } })).status).toBe(200);

    const manager = new EnvManager({
      localRootDir: useTempDir("kulo-q-hub-"), authToken: "bridge-tok",
      envTokens: { "peer-1": "peer-sec-1" }, workerEnvIds: ["peer-1"],
    });
    registerCleanup(() => manager.close());
    const httpSrv = http.createServer();
    const wss = new WebSocketServer({ server: httpSrv, path: "/ws/env" });
    wss.on("connection", (ws, req) => manager.handleEnvWebSocket(ws, req));
    await new Promise<void>((r) => httpSrv.listen(0, "127.0.0.1", r));
    registerCleanup(() => new Promise<void>((r) => {
      wss.close();
      httpSrv.close(() => r());
    }));
    const port = (httpSrv.address() as { port: number }).port;
    const peerRoot = useTempDir("kulo-q-peer-");

    const agent = new KuloEnvAgent({
      envId: "peer-1", name: "Remote Mac", hubUrl: `ws://127.0.0.1:${port}/ws/env`,
      authToken: "peer-sec-1", rootDir: peerRoot, reconnect: false,
    });
    agent.start();
    registerCleanup(() => agent.stop());
    await waitFor(() => manager.getEnvDescriptor("peer-1")?.capabilities.includes(EXTERNAL_AGENT_QUOTA_CAPABILITY));
    expect(await manager.requestExternalAgent("peer-1", { operation: "quota", binding: { kind: "antigravity", envId: "peer-1" } }))
      .toMatchObject({ type: "quota", quota: { kind: "antigravity", status: "unsupported" } });

    manager.setDeviceCredential("peer-rogue", "rogue-sec");
    const rogue = new WebSocket(`ws://127.0.0.1:${port}/ws/env`, { headers: { authorization: "Bearer bridge-tok" } });
    registerCleanup(() => rogue.close());
    await new Promise<void>((res, rej) => {
      rogue.once("open", () => res());
      rogue.once("error", rej);
    });
    rogue.send(JSON.stringify({
      type: "env.register", envId: "peer-rogue", name: "Rogue", rootDir: peerRoot,
      platform: "darwin", arch: "arm64", token: "rogue-sec",
      capabilities: ["external-agents", EXTERNAL_AGENT_QUOTA_CAPABILITY],
    }));
    await waitFor(() => manager.getEnvDescriptor("peer-rogue")?.online === true);
    rogue.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as { type?: string; requestId?: string };
      if (msg.type === "hub.external_agent_request" && msg.requestId) {
        rogue.send(JSON.stringify({
          type: "env.external_agent_result",
          requestId: msg.requestId,
          result: { type: "quota", quota: { kind: "codex", status: "ok", source: "live", fetchedAt: Date.now(), windows: [] } },
        }));
      }
    });
    await expect(manager.requestExternalAgent("peer-rogue", { operation: "inspect", runId: "run-xyz" }))
      .rejects.toThrow("Invalid external agent response");
  });
});
