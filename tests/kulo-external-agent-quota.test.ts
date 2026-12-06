import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import {
  EXTERNAL_AGENT_QUOTA_CAPABILITY as Q_CAP, FALLBACK_EXTERNAL_EFFORTS,
  deriveConnectedExternalClients, normalizeExternalContextUsage,
  resolveExternalModelEffortPolicy, type EnvNodeDescriptor,
  type ExternalAgentModelInfo, type ExternalAgentQuotaProbeResult,
  type ExternalAgentRun, type ExternalClientConnection, type TicketRecord,
} from "@kulo/protocol";
import { EnvManager, isValidQuotaProbeResult, mergeQuotaProbeResults, sanitizeQuotaError } from "@kulo/env";
import { probeGrokQuota } from "../packages/env/src/external-agent-acp.js";
import { probeClaudeQuota, quotaClaudeOptions } from "../packages/env/src/external-agent-claude.js";
import { probeCodexQuota } from "../packages/env/src/external-agent-drivers.js";
import { formatQuotaCurrencyAmount, normalizeQuotaPlanLabel, parseClaudeControlUsageResponse, parseClaudeRateLimitEvent } from "../packages/env/src/external-agent-quota.js";
import { ExternalAgentService, isExternalAgentRequest, isExternalAgentResponse } from "../packages/env/src/external-agents.js";
import { ProjectDirectoryRegistry } from "../packages/env/src/project-directories.js";
import { ExternalAgentQuotaService } from "../packages/hub/src/external-agent-quotas.js";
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
  applySettingsBlockUpdate, KuloSettingsDoc,
  syncExternalClientsInSettings,
} from "../packages/hub/src/settings.js";
import { KuloSkills } from "../packages/hub/src/skills.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createFakeAcpPipe, type FakeAcpHarnessOptions } from "./helpers/acp-harness.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { createHubFixture, createScriptedModels } from "./helpers/hub-harness.js";
import { connectWsClient, listenServer, startEnvAgent } from "./helpers/net-ws-harness.js";
import {
  createDeferred, registerCleanup,
  stubEnv, useTempDir,
  waitFor, writeFile,
  writeJson,
} from "./helpers/temp-env.js";

const j = path.join;
const [AGY, CC, TS] = ["antigravity", "claude-code", 1_700_000_000_000] as const;
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const mo = (a: unknown, b: Record<string, unknown>) => expect(a).toMatchObject(b);

afterEach(() => vi.restoreAllMocks());

function acpDriver(
  kind: "antigravity" | "codex",
  acpOpts: FakeAcpHarnessOptions = {},
  patch: Partial<ExternalDriverContext> = {},
) {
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
}

const variantModels = (base: string, name: string, sep: string, list: string[]) =>
  list.map((e) => ({ modelId: `${base}${sep}${e}`, name }));
const updFrame = (sessionId: string, update: Record<string, unknown>) =>
  ({ method: "session/update", params: { sessionId, update } });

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
    ] as const) {
      eq(resolveExternalModelEffortPolicy(m, AGY, sibs), exp);
    }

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
    eq(cfg.currentModeId, "plan");
    eq(byId("gemini-4-neon")?.efforts, allEff);
    eq(byId("gemini-4-hydrogen")?.efforts, ["high", "xhigh"]);
    eq(byId("gemini-4-carbon")?.isDefault, true);
    eq(byId("gemini-pro-orchestrator-neon")?.effortCapability, "unsupported");

    const doc = KuloSettingsDoc.definition.initial();
    const baseRole = makeRolePreset({ thinkingLevel: "auto" });
    doc.roles = { coder: baseRole };
    syncExternalClientsInSettings(doc, undefined, undefined, undefined, {
      "antigravity:local": {
        id: "antigravity:local", kind: AGY, envId: "local", verifiedAt: 100, updatedAt: 100,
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
    const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: j(root, "private", "grants.json"), scratchRoot: j(root, "scratch") });
    const fake = createFakeAcpPipe({
      autoFinish: false,
      handlers: { "session/new": () => ({ sessionId: "agy-live-1", modes: { currentModeId: "default" } }) },
    });
    const svc = new ExternalAgentService({ envId: "local", rootDir: root, projectRegistry: registry, pipeFactory: fake.pipeFactory });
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
      (await tx.doc(KuloStateDoc)).tickets[ticket.id] = structuredClone(ticket);
    }, ctx);
    const saved = (await harness.snapshot(KuloStateDoc, ctx))?.tickets[ticket.id];
    eq(saved?.externalExecution?.contextUsage, { usedTokens: 0, updatedAt: 400 });
    expect(saved?.externalExecution?.activeSessionMode).not.toContain(sentinel);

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
    expect(buildWorkerSandboxProfile({ writablePaths: [cwd], executable: process.execPath, protectedPaths: [sbState] }))
      .toContain(j(home, ".agents").replace(/\\/g, "/"));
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
    for (const tok of ["[email]", "[path]", "[id]"]) expect(clean).toContain(tok);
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
    mo(active.credits, { hasCredits: true, isExtraUsage: true, balanceText: "$3.60 / $20.00" });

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
    eq([merged.windows.find((w) => w.id === "five_hour")?.usedPercent, merged.windows.find((w) => w.id === "seven_day")?.usedPercent],
      [100, 61]);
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
    expect(JSON.stringify(cRes)).not.toContain("hidden@example.com");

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
    eq([observed[0]?.windows[0]?.usedPercent, passive.fake.sent.some((m) => m.method === "account/rateLimits/read")],
      [55, false]);
    pDrv.driver.close();

    const noPipe = async () => {
      throw new Error("no spawn");
    };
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

    const registry = new ProjectDirectoryRegistry({ deviceId: "local", filePath: j(root, "grants.json"), scratchRoot: j(root, "scratch") });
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
    eq([full.type === "run" && full.run.latestQuota?.windows[0]?.usedPercent, compact.type === "run" && compact.run.latestQuota],
      [30, undefined]);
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
    eq(ingest({ kind: "codex", envId: "local" }, -10_000), false);
    eq(ingest({ kind: "codex", envId: "local", executable: "/x" }, 1000), false);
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
