import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, createProvider, type TranscriptContext } from "@earendil-works/pi-ai";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import {
  AgentDoc, ROOT_CONVERSATION_ID, createRegistry, defineExtension, defineTool, Harness, MemoryStorage,
  type ConversationId, type ConversationView, type EntryRecord, type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createToolSearchTool } from "@earendil-works/pi-durable/tool-search";
import { compile, obj } from "@earendil-works/pi-schema";
import { EnvManager } from "@kulo/env";
import type { ExternalAgentToolHandler } from "../packages/env/src/external-agents.js";
import {
  ANDROID_ACTIONS, ANDROID_TOOL_CATALOG, inspectSensitiveText, redactSensitiveText,
  EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY, EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY,
  type AgentConfigurationDraft, type AgentTaskKind, type AndroidEnvStatus, type ExternalAgentDetection,
  type ExternalAgentKind, type ExternalAgentQuickConnectResult, type ExternalAgentRequest,
  type ExternalAgentResponse, type ExternalAgentRun, type ExternalAgentScanResult,
  type KuloSettingsView, type RolePreset, type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { AgentConfigurationDoc, KuloAgentConfiguration, type AgentConfigurationOptions } from "../packages/hub/src/agent-configuration.js";
import { ASSET_INSPECTION_MAX_SERIALIZED_BYTES as MAX_ASSET_BYTES, inspectAssetContent } from "../packages/hub/src/asset-publication.js";
import { resolveHubConfig, type KuloModelConfig } from "../packages/hub/src/config.js";
import { extractDisplayMessages, extractLiveState } from "../packages/hub/src/hub.js";
import { createOpenAIModelEntry } from "../packages/hub/src/models.js";
import { buildPhilosophyPrompt, buildSettingsPhilosophyPrompt, createOrchestratorSections } from "../packages/hub/src/prompts/orchestrator.js";
import { buildExternalAgentPrompt } from "../packages/hub/src/prompts/external-agent.js";
import { KuloProviderManager } from "../packages/hub/src/providers.js";
import { SettingsAssistant, SettingsAssistantDoc } from "../packages/hub/src/settings-assistant.js";
import { KuloSettingsDoc } from "../packages/hub/src/settings.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { buildRecentWorkSnapshot } from "../packages/hub/src/task-boards.js";
import {
  ANDROID_HIGH_RISK_PERMISSIONS, TOOL_SURFACE_BY_NAME, TOOL_SURFACE_ENTRIES,
  assertUniqueExtensionTools, buildLiveToolActionMeta as liveMeta, classifyToolAction,
  extractSafeHostname, finalizeToolActionMeta as finMeta, normalizeToolActionName,
  resolveSettingsPreloadedTools, resolveSurfaceTools, type ToolSurfaceRuntimeState,
} from "../packages/hub/src/tool-surface.js";
import { sha256Json } from "../packages/hub/src/provider-connections.js";
import { EXTERNAL_AGENT_MCP_TOOLS, MAIN_BRAIN_MCP_TOOLS, validateMainBrainToolArguments } from "../packages/env/src/loopback-mcp-server.js";
import { createContentToolsExtension } from "../packages/hub/src/tools-content.js";
import { createHistoryToolsExtension } from "../packages/hub/src/tools-history.js";
import { createOrchestratorToolsExtension, type OrchestratorController } from "../packages/hub/src/tools-router.js";
import { createWebFetchTool } from "../packages/hub/src/web-fetch-tool.js";
import { KuloUploadStore } from "../packages/hub/src/uploads.js";
import { makeEnvDescriptor, makeRolePreset, makeTopicSummary } from "./helpers/domain-fixtures.js";
import {
  allToolResults, allUserText, collectContextTools, createHubFixture, createProjectAndDispatch,
  createScriptedModels, reportTurn, sendAndWait, textTurn, toolResults, toolTurn,
  waitForTicketStatus, waitForTopicSettled,
} from "./helpers/hub-harness.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker, mockChatClient } from "./helpers/mock-external-worker.js";
import { createGate, registerCleanup, stubEnv, TINY_PNG, useTempDir, waitFor } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type NativeRun = Extract<ExternalAgentRequest, { operation: "run" }>;
interface Action { name: "kulo_dispatch" | "kulo_steer"; args: Rec }
interface Plan { needle: string; steps: Array<Action | (() => Action)>; used?: number }

const [SECRET, CX, CC, CA, CB, PL] = ["test-only-native-secret-42", "codex", "claude-code", "computer-a", "computer-b", "project-local"] as const;
const CAPS = { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" as const };
const [js, j, clone] = [JSON.stringify, path.join, structuredClone];
const [eq, is, mo] = [
  (a: unknown, b: unknown) => expect(a).toEqual(b),
  (a: unknown, b: unknown) => expect(a).toBe(b),
  (a: unknown, b: Rec, msg?: string) => (msg ? expect(a, msg).toMatchObject(b) : expect(a).toMatchObject(b)),
];
const hasAll = (a: unknown, xs: unknown[]) => eq(a, expect.arrayContaining(xs));
const hasNone = (a: unknown, xs: unknown[]) => eq(a, expect.not.arrayContaining(xs));
const has = (a: unknown, b: string) => expect(a).toContain(b);
const noJs = (a: unknown, b: string) => expect(js(a)).not.toContain(b);
const ok = (...xs: unknown[]) => xs.forEach((x) => is(x, true));
const no = (...xs: unknown[]) => xs.forEach((x) => is(x, false));
const thr = (fn: () => unknown, r: RegExp | string) => expect(fn).toThrow(r);
const rej = (p: Promise<unknown>, m: object | RegExp | string) =>
  typeof m === "string" || m instanceof RegExp ? expect(p).rejects.toThrow(m) : expect(p).rejects.toMatchObject(m);
const runSeq = async <T>(xs: readonly T[], fn: (x: T, i: number) => Promise<unknown>) => {
  for (let i = 0; i < xs.length; i++) {
    await fn(xs[i]!, i);
  }
};
const { models } = createScriptedModels({ provider: "setup", modelId: "chat" });
const detRes = (kind: ExternalAgentKind, x: Partial<ExternalAgentDetection> = {}): ExternalAgentResponse =>
  ({ type: "detection", detection: { kind, installed: true, authenticated: null, models: [], capabilities: CAPS, ...x } });
const runRes = (id: string, taskId: string, runEpoch: number, kind: ExternalAgentKind, x: Partial<ExternalAgentRun> = {}): ExternalAgentResponse =>
  ({ type: "run", run: { id, taskId, runEpoch, kind, state: "completed", text: "", events: [], permissions: [], nextSequence: 1, quiescent: true, ...x } });
const extRole = (id: string, kind: ExternalAgentKind, x: Partial<RolePreset> = {}): RolePreset => makeRolePreset({
  id, label: kind === CX ? "Codex" : kind === CC ? "Claude Code" : kind, whenToUse: "ext", prompt: "p",
  readOnly: true, provider: "native-only", modelId: `${kind}-m`, external: { kind, envId: CA, verifiedAt: 1_700_000_000_000 }, ...x,
});
const [cx, cc] = [(x?: Partial<RolePreset>) => extRole(CX, CX, x), (x?: Partial<RolePreset>) => extRole(CC, CC, x)];
const pol = (defaultFor: AgentTaskKind[], projectIds?: string[]) => ({ dispatchPolicy: { defaultFor, ...(projectIds ? { projectIds } : {}) } });
const act = (commandId: string, taskKind: AgentTaskKind = "coding", x: Rec = {}): Action =>
  ({ name: "kulo_dispatch", args: { command_id: commandId, title: "t", goal: "g", scope: "w", inline_wait_ms: 0, task_kind: taskKind, ...x } });
const toolRes = (ctxs: TranscriptContext[], name = "kulo_dispatch") => (ctxs.at(-1) ? allToolResults(ctxs.at(-1)!, name) : []);
const gates = () => [createGate(), createGate()] as const;

const REAL_EXISTS_SYNC = fs.existsSync;
const ORIG_SET_EXT_TOOL_HANDLER = EnvManager.prototype.setExternalAgentToolHandler;

beforeEach(() => {
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : REAL_EXISTS_SYNC(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_ENV_TOKENS: "",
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
  const listProjects = vi.fn<NonNullable<AgentConfigurationOptions["projects"]>>(async () => clone(projects));
  const request = vi.fn<AgentConfigurationOptions["request"]>(async (_e, i) =>
    detRes(i.operation === "detect" ? i.kind : i.operation === "probe" ? i.binding.kind : CX, { executable: "/usr/local/bin/codex", version: "1.0.0" }),
  );
  const verifyRoundtrip = vi.fn<NonNullable<AgentConfigurationOptions["verifyRoundtrip"]>>(async () => ({ sessionId: "s1", version: "1.0.0" }));
  const options: AgentConfigurationOptions = {
    harness, settings: () => st.settings, envs: () => [env], projects: listProjects, request, verifyRoundtrip,
    saveClient: async ({ operationKey, expectedRevision, commit, client }) => {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(AgentConfigurationDoc);
        doc.clientCommits ??= {};
        if (doc.clientCommits[operationKey]) return;
        if (st.settings.blocks.roles.revision !== expectedRevision) throw new Error("stale roles");
        st.settings.externalClients = { ...st.settings.externalClients, [client.id]: clone(client) };
        st.settings.blocks.roles.revision += 1;
        st.committed += 1;
        doc.clientCommits[operationKey] = clone(commit);
      }, BG);
      if (st.failAfter) { st.failAfter = false; throw new Error("apply failed"); }
      return clone(st.settings);
    },
    assertContext: async () => { if (!st.active) throw new Error("inactive page"); },
    redact: (v) => v.split(SECRET).join("[hidden]"),
  };
  const fresh = () => new KuloAgentConfiguration(options);
  const service = fresh();
  const base = { clientId: "win-a", kind: CX, envId: "local", commandId: "connect", runTest: true };
  return { harness, st, service, env, projects, listProjects, request, verifyRoundtrip, fresh, base };
}

async function hubFixture(opts: {
  roles?: Record<string, RolePreset>; plans: Plan[]; relayAction?: Action;
  maxConcurrentWorkers?: number; workerEnvIds?: string[]; holdNative?: Set<ExternalAgentKind>;
  beforeAction?: (action: Action) => Promise<void>;
}) {
  const routerContexts: TranscriptContext[] = [];
  const workerContexts: TranscriptContext[] = [];
  let assigned: ReturnType<typeof assignmentWorker> | undefined;
  let relayUsed = false;
  let taskHandler: ExternalAgentToolHandler | undefined;
  vi.spyOn(EnvManager.prototype, "setExternalAgentToolHandler").mockImplementation(function (this: EnvManager, h) {
    if (h) {
      taskHandler = h;
    }
    ORIG_SET_EXT_TOOL_HANDLER.call(this, h);
  });
  const base = await createHubFixture({
    prefix: "kulo-assign-", modelId: "assign-m", enableLocalEnv: false,
    orchestrator: async (c) => {
      routerContexts.push({ ...c, messages: [...c.messages] });
      const last = js(c.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");
      let a: Action | undefined;
      if (last.includes("[KULO_WORKER_RELAY]") || last.includes("[KULO_WORKER_RECOVERY]")) {
        if (!relayUsed && opts.relayAction) {
          relayUsed = true;
          a = opts.relayAction;
        }
      } else {
        const text = allUserText(c);
        const plan = [...opts.plans].reverse().find((p) => text.includes(`[${p.needle}]`));
        const step = plan?.steps[plan.used ?? 0];
        if (plan && step) {
          plan.used = (plan.used ?? 0) + 1;
          a = typeof step === "function" ? step() : step;
        }
      }
      if (a) {
        await opts.beforeAction?.(a);
      }
      return a ? toolTurn(a.name, a.args) : "ok";
    },
    worker: (c, meta) => {
      workerContexts.push({ ...c, messages: [...c.messages] });
      if (assigned) return assigned(c, meta);
      return allToolResults(c, "kulo_report").length ? "done" : reportTurn("Builtin", { deliverable: "ok" });
    },
    config: {
      workerEnvIds: opts.workerEnvIds ?? [CA], maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 3,
      roles: {
        coder: makeRolePreset({ id: "coder", label: "内置", readOnly: true, provider: "openai", modelId: "assign-m" }),
        ...(opts.roles ?? { [CX]: cx(), [CC]: cc() }),
      },
    },
  });
  const devices = [CA, CB].map((id) =>
    makeEnvDescriptor({ id, name: id, kind: "reverse-ws", platform: "linux", arch: "x64", rootDir: j(base.dir, id),
      capabilities: ["worker-isolation", "external-agents", EXTERNAL_AGENT_CODEX_CHAT_CAPABILITY, EXTERNAL_AGENT_EXACT_MODEL_CAPABILITY] }),
  );
  const em = base.hub.envManager;
  const execution = vi.spyOn(em, "createWorkerExecutionEnv").mockImplementation((_i, cwd) => new NodeExecutionEnv({ cwd }));
  const stubs: Rec = {
    getEnvDescriptor: (id: string) => devices.find((d) => d.id === id),
    listEnvs: () => clone(devices),
    pickDefaultWorkerEnvId: () => CA,
    pickDefaultEnvId: () => CA,
    createExecutionEnv: (_i: string, cwd: string) => new NodeExecutionEnv({ cwd }),
    releaseWorkerExecutionEnv: async () => ({ cleanupPending: false }),
    authorizeProjectDirectory: async (_i: string, inp: any) => ({
      projectId: inp.projectId, workspaceDir: inp.path, directoryId: `dir:${inp.path}`,
      revision: inp.revision ?? 1, scratchRoot: j(base.dir, "scratch"), platform: "linux",
    }),
  };
  Object.entries(stubs).forEach(([m, fn]) => vi.spyOn(em, m as any).mockImplementation(fn as any));
  const runs = new Map<string, ExternalAgentRun>();
  const native = vi.spyOn(em, "requestExternalAgent").mockImplementation(async (_i, req): Promise<ExternalAgentResponse> => {
    if (req.operation === "probe") {
      const mId = `${req.binding.kind}-m`;
      return detRes(req.binding.kind, { models: [{ id: mId, name: mId }] });
    }
    if (req.operation === "detect") {
      throw new Error("unexpected");
    }
    if (req.operation === "run") {
      const r = runRes(req.requestId, req.taskId, req.runEpoch, req.binding.kind, {
        sessionId: req.sessionId ?? `session:${req.taskId}`, state: "running", quiescent: false, confirmedModelId: req.modelId,
      });
      runs.set(req.requestId, (r as Extract<ExternalAgentResponse, { type: "run" }>).run);
      return r;
    }
    const run = runs.get(req.runId)!;
    const held = req.operation === "inspect" && Boolean(opts.holdNative?.has(run.kind));
    return { type: "run", run: { ...run, state: req.operation === "inspect" ? (held ? "running" : "completed") : "cancelled", text: "Native", quiescent: !held } };
  });
  const tickets = async () => Object.values((await base.hub.harness.snapshot(KuloStateDoc, BG))?.tickets ?? {})
    .sort((a, b) => a.id.localeCompare(b.id));
  const ready = (n: number) => waitFor(async () => {
    const all = await tickets();
    return all.length === n && all.every((t) => t.status === "ready" && !t.cleanupPending) ? all : false;
  }, { timeoutMs: 6_000, diagnose: async () => ({
    work: (await tickets()).map(t => [t.status, t.latestReport?.summary, t.waiting?.reason]),
    errors: [...toolRes(routerContexts), ...toolRes(workerContexts, "kulo_work")].filter(r => "isError" in r && r.isError),
  }) });
  const idle = (topicId = "root") => waitForTopicSettled(base.hub, topicId, () => true, 8_000);
  const runCalls = () => native.mock.calls.filter((c): c is [string, NativeRun] => c[1].operation === "run");
  const send = base.hub.sendUserMessage.bind(base.hub);
  return {
    ...base, devices, native, execution, routerContexts, tickets, ready, idle, runCalls, send,
    assign: (id?: string) => { assigned = id ? assignmentWorker(() => id, "按指定分工完成修改", "完成") : undefined; },
    reviewAfterConflict: (id: string) => {
      const review = assignmentWorker(() => id, "只读审查", "已审查");
      assigned = async (c, meta) => {
        const results = allToolResults(c, "kulo_work");
        if (!results.length) return toolTurn("kulo_work", { action: "delegate", member_id: id, goal: "协助修改" });
        const step = await review(c, meta);
        if (results.length === 1) {
          expect(js(results[0])).toContain("只读检查");
          return toolTurn("kulo_work", { action: "delegate", member_id: id, goal: "只读审查", read_only: true });
        }
        return step;
      };
    },
    attempt: (id: string) => {
      assigned = c => allToolResults(c, "kulo_work").length
        ? toolTurn("kulo_report", { state: "blocked", summary: "指定成员暂不可用", question: "请恢复原授权。" })
        : toolTurn("kulo_work", { action: "delegate", member_id: id, goal: "按指定分工完成修改" });
    },
    expectAssignmentRejected: async (reason: RegExp) => {
      const result = await waitFor(() => workerContexts.flatMap(c => allToolResults(c, "kulo_work")).at(-1), 4000);
      mo(result, { isError: true });
      expect(js(result)).toMatch(reason);
      const jobs = await tickets();
      expect(jobs).toMatchObject([{ memberExecution: { mode: "self", memberId: "kulo" } }]);
      expect(runCalls()).toHaveLength(0);
    },
    manual: (commandId: string, memberId: string, extra: Rec = {}) => base.hub.dispatchTicket({
      commandId, memberId, title: "Member check", goal: "Review files", scope: "read", workspaceMode: "read_only", ...extra,
    }, BG),
    saveMember: (kind: typeof CX | typeof CC, envId: string = CA) =>
      saveFixtureMember(base.hub, kind === CX ? "Codex" : "Claude Code", kind, envId),
    revokeClient: async (kind: typeof CX | typeof CC, clearVerification = false) => {
      const id = mockChatClient(kind, CA).id;
      await base.hub.harness.commit(async tx => {
        const clients = (await tx.doc(KuloSettingsDoc)).externalClients!;
        if (clearVerification) delete clients[id]!.verifiedAt;
        else delete clients[id];
      }, BG);
      await base.hub.refreshLiveSettings(BG);
    },
    taskTool: (run: NativeRun, name: string, args: Rec) => taskHandler!({
      envId: run.binding.envId, runId: run.requestId, taskId: run.taskId,
      runEpoch: run.runEpoch, cwd: run.cwd, allowSubagents: run.allowSubagents, name, args,
    }),
    expectRejected: async (attempts: number, reason: RegExp) => {
      await waitFor(() => {
        const res = toolRes(routerContexts);
        return res.length === attempts && res.every((r) => "isError" in r && r.isError) ? res : false;
      });
      expect(js(toolRes(routerContexts))).toMatch(reason);
      eq([await tickets(), native.mock.calls.length, execution.mock.calls.length], [[], 0, 0]);
    },
    sendReady: async (text: string, reqId: string, n: number, topicId?: string) => {
      await send(text, { requestId: reqId, ...(topicId ? { topicId } : {}) });
      const list = await ready(n);
      await idle(topicId);
      return list;
    },
  };
}

describe("agent configuration & direct HTTP", () => {
  it("keeps legacy presets and drafts read-only and replays matching v1 receipts without another write or probe", async () => {
    const { service: s, st, base, harness, projects, request, verifyRoundtrip, fresh } = await cfgFixture();
    const { clientId, envId, kind } = base;
    const role = cx({ external: { kind, envId }, ...pol(["coding"], [PL]) });
    st.settings.blocks.roles.value[role.id] = role;
    const draft: AgentConfigurationDraft = {
      id: "archived", revision: 2, clientId, settingsRevision: 1, binding: { kind, envId }, label: "Codex",
      prompt: "existing", whenToUse: "old", readOnly: true, allowSubagents: false, updatedAt: 42,
      detection: { kind, installed: true, authenticated: true, version: "1", models: [], capabilities: CAPS, accountRef: "a".repeat(64) },
    };
    const save = { clientId, expectedRevision: draft.revision, commandId: "saved" };
    const remove = { ...save, agentId: role.id, commandId: "removed" };
    const verify = { ...save, runTest: true as const, commandId: "verified" };
    const key = (op: string, cmd: string) => op + ":" + sha256Json([clientId, cmd]);
    const saved = { agentId: role.id, enabled: true, settings: clone(st.settings) };
    const removed = { agentId: role.id, removed: true as const, settings: clone(st.settings) };
    const priorClient = { id: "codex:local", kind, envId, models: [], updatedAt: 1 };
    saved.settings.externalClients = { [priorClient.id]: priorClient };
    const historicalSave = clone(saved);
    historicalSave.settings.externalClients![priorClient.id]!.accountRef = draft.detection!.accountRef;
    await harness.commit(async tx => {
      const doc = await tx.doc(AgentConfigurationDoc);
      doc.drafts[clientId] = draft;
      doc.receipts[key("save", save.commandId)] = { fingerprint: sha256Json(save), state: "complete", result: historicalSave };
      doc.receipts[key("remove", remove.commandId)] = { fingerprint: sha256Json(remove), state: "complete", result: removed };
      doc.receipts[key("verify", verify.commandId)] = { fingerprint: sha256Json(verify), state: "complete", result: draft };
      doc.commits.legacy = { fingerprint: "save", clientId, expectedRevision: 1, draftId: draft.id, draftRevision: 2, role };
      doc.removals.legacy = { fingerprint: "remove", clientId, agentId: role.id, expectedRevision: 1 };
    }, BG);
    const snapshot = async () => clone(await harness.snapshot(AgentConfigurationDoc, BG));
    const before = await snapshot();
    const workspace = await fresh().workspace(clientId);
    mo(workspace, { draft: { id: draft.id, prompt: draft.prompt }, projects, agents: [{ id: role.id, dispatchPolicy: role.dispatchPolicy }] });
    noJs(workspace, "accountRef");
    is((await s.workspace("win-b")).draft, undefined);
    eq(await s.save(save), saved);
    eq(await s.remove(remove), removed);
    const replay = await s.verify(verify);
    is(replay.id, draft.id);
    noJs(replay, "accountRef");
    await rej(s.save({ ...save, expectedRevision: 3 }), { code: "agent_configuration_command_conflict" });
    await rej(s.verify({ ...verify, runTest: false as never }), { code: "agent_test_consent_required" });
    const retired = { status: 409, code: "agent_preset_retired" };
    await rej(s.prepare({ clientId, envId, kind }), retired);
    await rej(s.updateDraft({ clientId, expectedRevision: 2, patch: { label: "changed" } }), retired);
    await rej(s.detect(clientId, 2), retired);
    await rej(s.probe(clientId, 2), retired);
    await rej(s.authenticate(clientId), retired);
    await rej(s.verify({ ...verify, commandId: "new" }), retired);
    await rej(s.save({ ...save, commandId: "new" }), retired);
    await rej(s.remove({ ...remove, commandId: "new" }), retired);
    await rej(s.discard(clientId, 2), retired);
    eq(await snapshot(), before);
    st.active = false;
    await rej(s.save(save), "inactive page");
    st.active = true;
    st.settings.blocks.roles.revision += 1;
    await rej(s.save(save), { code: "agent_settings_changed" });
    eq([request.mock.calls.length, verifyRoundtrip.mock.calls.length, st.committed], [0, 0, 0]);
    await s.quickConnect(base);
    const after = await snapshot();
    mo(after, { drafts: before!.drafts, commits: before!.commits, removals: before!.removals, receipts: before!.receipts });
    eq(st.settings.blocks.roles.value, { [role.id]: role });
  });

  it("validates client connection inputs and uses a transient verification draft without activating an old preset", async () => {
    const { service: s, base, request, verifyRoundtrip, st, harness, fresh } = await cfgFixture();
    await runSeq([
      ...[null, false, "high --unsafe", "../high", "high\nother", "a".repeat(65)].map((thinkingLevel): [unknown, object] => [{ thinkingLevel }, { status: 400 }]),
      ...[null, []].map((dispatchPolicy): [unknown, object] => [{ dispatchPolicy }, { status: 400 }]),
      [{ apiKey: SECRET }, { code: "invalid_agent_configuration_field" }],
      [{ prompt: 'cred ' + SECRET }, { code: "agent_configuration_contains_secret" }],
      [{ executable: "codex --bad" }, { code: "invalid_agent_executable" }],
      [{ allowSubagents: "yes" }, { code: "invalid_agent_configuration" }],
      [{ runTest: "yes" }, { code: "invalid_agent_configuration" }],
    ], ([patch, m]) => rej(s.quickConnect({ ...base, ...patch as Rec }), m));
    expect(request).not.toHaveBeenCalled();
    const disabled = await s.quickConnect({ ...base, commandId: "no-test", runTest: false });
    mo(disabled, { enabled: false, verificationLevel: "protocol" });
    expect(verifyRoundtrip).not.toHaveBeenCalled();
    const req = { ...base, thinkingLevel: "native.high:2", modelId: '["deepseek","native"]', prompt: "inspect", allowSubagents: true };
    const active = await s.quickConnect(req);
    mo(active, { enabled: true, verificationLevel: "roundtrip" });
    eq(await fresh().quickConnect(req), active);
    mo(verifyRoundtrip.mock.calls[0]?.[0], { label: "Codex", prompt: "inspect", thinkingLevel: req.thinkingLevel, modelId: req.modelId, allowSubagents: true });
    expect(verifyRoundtrip.mock.calls[0]?.[1]).toMatch(/^KULO_AGENT_VERIFY_[a-f0-9]{24}$/);
    await rej(s.quickConnect({ ...req, modelId: "changed" }), { code: "agent_configuration_command_conflict" });
    eq([verifyRoundtrip.mock.calls.length, st.committed, st.settings.blocks.roles.value], [1, 2, {}]);
    const doc = await harness.snapshot(AgentConfigurationDoc, BG);
    eq(doc?.drafts, {});
    noJs(doc, SECRET);
    await s.quickConnect({ ...base, commandId: "default", thinkingLevel: " auto " });
    const defaults = verifyRoundtrip.mock.calls.at(-1)![0];
    eq([defaults.modelId, defaults.thinkingLevel, defaults.allowSubagents], [undefined, undefined, false]);
  });

  it("recovers committed client connections after a lost response, never resends an uncertain test", async () => {
    const { service: s, base, request, verifyRoundtrip, st, fresh, harness } = await cfgFixture();
    const pending = { ...base, commandId: "pending" };
    await harness.commit(async tx => {
      const key = "quickConnect:" + sha256Json([pending.clientId, pending.commandId]);
      (await tx.doc(AgentConfigurationDoc)).receipts[key] = { fingerprint: sha256Json(pending), state: "pending" };
    }, BG);
    await rej(s.quickConnect(pending), { code: "agent_test_unconfirmed" });
    verifyRoundtrip.mockRejectedValueOnce(new Error("conn lost"));
    const unknown = { ...base, commandId: "ambig" };
    await rej(s.quickConnect(unknown), "conn lost");
    await rej(fresh().quickConnect(unknown), { code: "agent_test_unconfirmed" });
    st.failAfter = true;
    await rej(s.quickConnect(base), "apply failed");
    await rej(fresh().quickConnect({ ...base, label: "changed" }), { code: "agent_configuration_command_conflict" });
    const restored = await fresh().quickConnect(base);
    mo(restored, { enabled: true, verificationLevel: "roundtrip" });
    eq(await fresh().quickConnect(base), restored);
    eq([st.committed, request.mock.calls.length, verifyRoundtrip.mock.calls.length], [1, 2, 2]);
    st.settings.blocks.roles.revision += 1;
    await rej(s.quickConnect(base), { code: "agent_settings_changed" });
  });

  it("enforces connection conflicts, adapters, manuals, page authority & HTTP", async () => {
    const f = await cfgFixture();
    const { service: s, base } = f;
    const waitP = Promise.withResolvers<typeof f.projects>();
    f.listProjects.mockImplementationOnce(() => waitP.promise);
    const pending = s.workspace(base.clientId);
    await waitFor(() => f.listProjects.mock.calls.length === 1);
    f.st.active = false;
    waitP.resolve(f.projects);
    await rej(pending, "inactive page");
    f.st.active = true;
    await runSeq(["dots", "muse", "grok-bot"] as const, kind =>
      rej(s.quickConnect({ ...base, kind }), { code: kind === "grok-bot" ? "agent_experimental_opt_in" : "agent_adapter_reserved" }),
    );
    const grok = { ...base, commandId: "grok", kind: "grok-bot" as const, experimental: true, cdpUrl: "http://127.0.0.1:9333", agentRef: "kulo-bot" };
    await runSeq([
      "http://remote.example:9333", "http://127.0.0.1:9333?m=1", "http://localhost:9333",
      "ws://127.0.0.1:9333", "https://127.0.0.1:9333", "http://127.0.0.1:9333/p",
    ], (cdpUrl) => rej(s.quickConnect({ ...grok, cdpUrl }), { code: "invalid_agent_debug_endpoint" }));
    await rej(s.quickConnect(grok), { code: "agent_roundtrip_unsupported" });
    const sg = await s.quickConnect({ ...grok, runTest: false });
    no(sg.enabled);
    const gClient = sg.settings.externalClients?.[sg.clientId];
    eq([gClient?.experimental, gClient?.verifiedAt], [true, undefined]);
    f.request.mockImplementationOnce(async () => ((f.st.active = false), detRes(CX)));
    await rej(s.quickConnect(base), "inactive page");
    f.st.active = true;
    f.env.online = false;
    await rej(s.quickConnect(base), { code: "agent_device_offline" });

    await runSeq([
      [undefined, "Connect a model source on an authorized computer"],
      ["dsh", "returning success does not prove"], ["grok-bot", "without sending"], ["muse", "distinct from Muse Code"],
    ] as Array<[ExternalAgentKind | undefined, string]>, async ([k, sub]) => has(await f.service.readGuide(k), sub));
    await rej(f.service.readGuide("../../secrets" as never), { code: "unknown_external_agent" });

    const sCtx = { module: "workers" as const, active: true, pageGeneration: 1, clientId: "pc", appearance: "light" as const, hasUnsavedChanges: false };
    const asst = new SettingsAssistant({ harness: f.harness } as ConstructorParameters<typeof SettingsAssistant>[0]);
    await f.harness.commit(async (tx) => Object.assign(await tx.doc(SettingsAssistantDoc), { conversationId: 7, turnContext: sCtx }), BG);
    asst.updateContext(sCtx);
    is((await asst.configurationContext("workers", 7)).clientId, "pc");
    await runSeq([{ ...sCtx, active: false }, { ...sCtx, pageGeneration: 2 }, { ...sCtx, target: { kind: "external-agent" as const, id: "x" } }], async (bad) => {
      asst.updateContext(bad);
      await rej(asst.configurationContext("workers", 7), "已切换");
    });
    asst.updateContext(sCtx);
    await rej(asst.configurationContext("workers", 8), "已切换");
    await asst.close();

    const hf = await createHubFixture({ prefix: "kulo-dir-http-", http: true, enableLocalEnv: false, config: { model: { defaultModel: "", apiKey: "" } } });
    const mac = makeEnvDescriptor({ id: "mac-local", name: "Mac", capabilities: ["external-agents", "worker-isolation"] });
    vi.spyOn(hf.hub.envManager, "listEnvs").mockImplementation(() => [clone(mac)]);
    vi.spyOn(hf.hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === mac.id ? clone(mac) : undefined));
    eq([(await hf.api!.post("/api/external-clients/scan", {}, { token: null })).status, (await hf.api!.post("/api/external-clients/scan", { bad: true })).status], [401, 400]);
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
      return req.operation === "run"
        ? runRes(req.requestId, req.taskId, req.runEpoch, req.binding.kind, { sessionId: "v1", text: req.prompt.match(/KULO_AGENT_VERIFY_[a-f0-9]+/)?.[0] ?? "" })
        : runRes(req.runId, "v", 1, CX);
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
  it("binds explicit members and leaves autonomous choices independent of legacy defaults", async () => {
    const f = await hubFixture({
      roles: { [CX]: cx(), [CC]: cc(pol(["coding"])) },
      plans: [{ needle: "named", steps: [act("named-codex", "coding", { goal: "Use builtin coder." })] }],
    });
    const codex = await f.saveMember(CX);
    f.assign(codex.id);
    const [parent, t] = await f.sendReady("[named] 让 Codex 改。", "named", 2);
    mo(parent, { commandId: "named-codex", memberExecution: { mode: "self" }, executionRoute: { kind: "own", requiredMemberIds: [codex.id] } });
    mo(t, {
      role: codex.id, agentAssignment: { agentId: codex.id, source: "explicit" },
      executionRoute: { kind: "assignment", parentId: parent!.id, accepted: { runEpoch: 1 } },
      memberExecution: { memberId: codex.id, authorId: "kulo", mode: "delegated" }, externalExecution: { binding: { kind: CX } },
    });
    const src = await f.hub.harness.commit((tx) => tx.entry(t!.agentAssignment!.sourceEntryId as never), BG);
    eq(src?.data.agentDispatchIntent?.targets, [{ agentId: codex.id, name: codex.name }]);

    const self = act("pol-code");
    delete self.args.task_kind;
    const fd = await hubFixture({
      roles: { [CX]: cx(pol(["coding"])), [CC]: cc(pol(["review"])) },
      plans: [{ needle: "def-c", steps: [self] }, { needle: "def-r", steps: [act("pol-rev", "review")] }],
    });
    await fd.saveMember(CX);
    await fd.saveMember(CC);
    await fd.sendReady("[def-c] 实现功能。", "def-c", 1);
    const own = await fd.sendReady("[def-r] 审查修改。", "def-r", 2);
    eq(own.map(t => t.memberExecution?.memberId), ["kulo", "kulo"]);
    eq(fd.runCalls().length, 0);

    const scoped = act("p-scoped");
    const fp = await hubFixture({ plans: [{ needle: "sc1", steps: [scoped] }, { needle: "sc2", steps: [act("p-global", "review", { workspace_mode: "read_only" })] }] });
    vi.spyOn(fp.hub.envManager, "prepareStagedWorkspace").mockImplementation(async (_id, { taskId }) => {
      const stagedCwd = j(fp.dir, "scratch", "staged", taskId);
      fs.mkdirSync(stagedCwd, { recursive: true });
      return { stagedCwd, reused: false };
    });
    vi.spyOn(fp.hub.envManager, "inspectStagedWorkspaceDiff").mockResolvedValue({
      hasChanges: false, added: [], modified: [], deleted: [], conflictFiles: [], unifiedPreview: "", truncated: false, diff: "",
    });
    vi.spyOn(fp.hub.envManager, "discardStagedWorkspace").mockResolvedValue({ discarded: true });
    const mkProj = (id: string, name: string) => fp.hub.projects.create({ commandId: id, name, deviceId: CA, workspaceDir: j(fp.dir, id) });
    const [p1, p2] = [await mkProj("p1", "S"), await mkProj("p2", "G")];
    const selected = await fp.saveMember(CC);
    fp.reviewAfterConflict(selected.id);
    const [top1, top2] = [await fp.hub.createTopic("S", BG, p1.id), await fp.hub.createTopic("G", BG, p2.id)];
    const [projectParent] = await fp.sendReady("[sc1] 改项目。", "sc1", 2, top1.id);
    fp.assign();
    const ts = await fp.sendReady("[sc2] 审查另一项目。", "sc2", 3, top2.id);
    hasAll(ts, [
      expect.objectContaining({ commandId: "p-scoped", projectId: p1.id, role: "kulo" }),
      expect.objectContaining({ projectId: p1.id, role: selected.id, readOnly: true, executionRoute: expect.objectContaining({ parentId: projectParent!.id }) }),
      expect.objectContaining({ commandId: "p-global", projectId: p2.id, role: "kulo" }),
    ]);

    const ordPrompts = ["普通任务：整理说明。", "介绍：\n> 让 Codex 修复\n\n```text\n让 Codex 修改\n```", "请解释 `codex app-server` 命令。"];
    const fo = await hubFixture({ plans: ordPrompts.map((_, i) => ({ needle: `ord${i}`, steps: [act(`ord-${i}`, "writing")] })) });
    await fo.saveMember(CX);
    await runSeq(ordPrompts, async (content, i) => {
      const work = await fo.sendReady(`[ord${i}] ${content}`, `ord-${i}`, i + 1);
      expect(work.every(t => t.memberExecution?.memberId === "kulo")).toBe(true);
    });
    eq(fo.runCalls().length, 0);
  });

  it.each([
    ["offline", /离线/], ["revoked", /连接不可用/],
    ["unverified", /验证|连接不可用/], ["missing", /未找到指定的成员/],
  ] as const)("refuses unavailable Codex (%s) without using a same-name legacy role", async (avail, reasonRx) => {
    const revoked = avail === "revoked" || avail === "unverified";
    const f = await hubFixture({
      roles: { [CX]: cx(pol(["coding"])), [CC]: cc() },
      plans: [{ needle: "unav", steps: revoked ? [act("u1")] : [act("u1"), act("u2", "coding", { goal: "use builtin coder" })] }],
    });
    const member = avail === "missing" ? undefined : await f.saveMember(CX);
    if (avail === "offline") f.devices[0]!.online = false;
    if (revoked) {
      f.attempt(member!.id);
      await f.revokeClient(CX, avail === "unverified");
    }
    await f.send("[unav] 让 Codex 改。", { requestId: `u-${avail}` });
    if (revoked) await f.expectAssignmentRejected(reasonRx);
    else await f.expectRejected(2, reasonRx);
  });

  it("prevents duplicate member names and ignores ambiguity among old role defaults", async () => {
    const policy = pol(["coding"]);
    const fa = await hubFixture({
      roles: { c1: extRole("c1", CX, policy), c2: extRole("c2", CX, { ...policy, external: { kind: CX, envId: CB, verifiedAt: 1_700_000_000_000 } }) },
      plans: [{ needle: "amb", steps: [act("amb")] }],
    });
    await fa.saveMember(CX);
    await rej(fa.saveMember(CX, CB), { code: "agent_name_in_use" });
    const [t] = await fa.sendReady("[amb] 帮我改。", "amb", 1);
    mo(t, { memberExecution: { memberId: "kulo", mode: "self" } });
    eq(fa.runCalls().length, 0);
  });

  it("resumes bound members, rejects relay duplicates and blocks revoked queued work", async () => {
    const fr = await hubFixture({ plans: [{ needle: "rel", steps: [act("r1")] }], relayAction: act("r2", "review") });
    const bound = await fr.saveMember(CX);
    fr.assign(bound.id);
    await fr.send("[rel] 让 Codex 改并核实。", { requestId: "rel" });
    // A relay can steer the original delegation, but cannot create a second task for rework.
    const reviews = await waitFor(() => toolRes(fr.routerContexts).length === 2 && toolRes(fr.routerContexts));
    expect(reviews[1]).toMatchObject({ isError: true });
    expect(js(reviews[1])).toMatch(/rework_same_ticket|原委托内追加要求/);
    expect(await fr.ready(2)).toMatchObject([{ role: "kulo", commandId: "r1" }, { role: bound.id, executionRoute: { kind: "assignment" } }]);
    expect(fr.runCalls()).toHaveLength(1);

    let tid = "";
    const steer = (command_id: string): Action => ({ name: "kulo_steer", args: { command_id, ticket_id: tid, text: "继续" } });
    const fb = await hubFixture({
      plans: [{ needle: "b2", steps: [() => steer("s1")] }, { needle: "b3", steps: [() => steer("s2")] }],
    });
    const original = await fb.saveMember(CX);
    await fb.saveMember(CC);
    tid = (await fb.manual("b1", original.id)).id;
    await fb.ready(1);
    await fb.idle();
    await fb.send("[b2] 继续原任务。", { requestId: "b2" });
    await waitFor(() => fb.runCalls().length === 2, 10_000);
    await fb.ready(1);
    await fb.idle();
    eq(fb.runCalls()[1]?.[1].sessionId, fb.runCalls()[0]?.[1].sessionId ?? `session:${tid}`);
    await fb.send("[b3] 让 Claude Code 接着处理。", { requestId: "b3" });
    await waitFor(() => toolRes(fb.routerContexts, "kulo_steer").length === 2);
    const conflict = toolRes(fb.routerContexts, "kulo_steer")[1];
    mo(conflict, { isError: true });
    expect(js(conflict)).toMatch(/原任务不同|更换执行者/);
    eq(fb.runCalls().length, 2);

    const held = new Set<ExternalAgentKind>([CX]);
    const fq = await hubFixture({
      maxConcurrentWorkers: 1, holdNative: held,
      plans: [],
    });
    const busy = await fq.saveMember(CX);
    const queued = await fq.saveMember(CC);
    await fq.manual("slot-1", busy.id);
    await waitFor(() => fq.runCalls().length === 1);
    await fq.idle();
    await fq.manual("slot-2", queued.id);
    await waitFor(async () => (await fq.tickets()).find((t) => t.commandId === "slot-2")?.status === "queued");
    await fq.idle();
    await fq.revokeClient(CC);
    held.clear();
    await waitFor(async () => {
      const ts = await fq.tickets();
      return ts.find((t) => t.commandId === "slot-1")?.status === "ready" && ts.find((t) => t.commandId === "slot-2")?.status === "waiting";
    }, 10_000);
    expect(js((await fq.tickets()).find((t) => t.commandId === "slot-2")!.latestReport)).toMatch(/连接|授权|验证|配置.*改变/);
  });

  it("handles followUp binding, policy race, collab & device scope", async () => {
    const [ent1, rel1] = gates();
    const fi = await hubFixture({
      plans: [{ needle: "inf1", steps: [act("inf1")] }, { needle: "inf2", steps: [] }],
      beforeAction: async (a) => {
        if (a.args.command_id !== "inf1") {
          return;
        }
        ent1.resolve();
        await rel1.promise;
      },
    });
    const first = await fi.saveMember(CX);
    fi.assign(first.id);
    await fi.saveMember(CC);
    await fi.send("[inf1] 让 Codex 改。", { requestId: "inf1" });
    await ent1.promise;
    await fi.send("[inf2] 让 Claude Code 改。", { requestId: "inf2", whenBusy: "followUp" });
    mo((await fi.hub.getTopicView("root")).messages.find((m) => m.requestId === "inf2"), { delivery: "queued" });
    rel1.resolve();
    const [owner, ft] = await fi.ready(2);
    mo(owner, { executionRoute: { kind: "own", requiredMemberIds: [first.id] } });
    const src = await fi.hub.harness.commit((tx) => tx.entry(ft!.agentAssignment!.sourceEntryId as never), BG);
    is(ft?.memberExecution?.memberId, first.id);
    ok(src?.data.text.includes("inf1"));
    no(src?.data.text.includes("inf2"));

    const [ent2, rel2] = gates();
    const fr = await hubFixture({ roles: { [CX]: cx(pol(["coding"])), [CC]: cc() }, plans: [] });
    const race = await fr.saveMember(CX);
    const proj = await fr.hub.projects.create({ commandId: "pr", name: "Race", deviceId: CA, workspaceDir: j(fr.dir, "pr") });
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
    const pending = fr.manual("race", race.id, { projectId: proj.id, originConversationId: top.conversationId });
    const rejected = expect(pending).rejects.toThrow(/派单期间|连接不可用|配置.*改变|重新指派|授权已变化/);
    await ent2.promise;
    await fr.revokeClient(CX);
    rel2.resolve();
    await rejected;
    eq(await fr.tickets(), []);

    const held = new Set<ExternalAgentKind>([CX]);
    const fc = await hubFixture({
      maxConcurrentWorkers: 1, holdNative: held, roles: { [CX]: cx({ allowSubagents: true }), [CC]: cc() },
      plans: [{ needle: "collab", steps: [act("cp")] }],
    });
    fc.assign((await fc.saveMember(CX)).id);
    const claude = await fc.saveMember(CC);
    await fc.send("[collab] 让 Codex 改。", { requestId: "collab" });
    await waitFor(() => fc.runCalls().length === 1);
    const pRun = fc.runCalls()[0]![1];
    await rej(fc.taskTool(pRun, "kulo_request_collaboration", { request_id: "ch1", agent_id: claude.id, goal: "Review" }),
      { code: "external_collaboration_disabled" });
    held.clear();
    const ct = await fc.ready(2);
    eq(ct[1]!.id, pRun.taskId);
    eq(fc.runCalls().map(([, r]) => r.binding.kind), [CX]);

    const fdev = await hubFixture({
      workerEnvIds: [CA, CB], roles: { [CX]: cx(pol(["coding"])) },
      plans: [{ needle: "udev", steps: [act("d-ok", "coding", { env_id: CB })] }],
    });
    const pinned = await fdev.saveMember(CX);
    await expect(fdev.manual("d-bad", pinned.id, { envId: CB })).rejects.toThrow(/codex|computer-a|绑定.*设备|agent.*device/i);
    fdev.attempt(pinned.id);
    await fdev.send("[udev] 让 Codex 在选定设备改代码。", { requestId: "udev", targetDeviceId: CB });
    await fdev.expectAssignmentRejected(/绑定.*设备|目标设备/);
    eq(fdev.runCalls().length, 0);

    const cbExtRole = extRole("c2", CX, { external: { kind: CX, envId: CB, verifiedAt: 1_700_000_000_000 }, ...pol(["coding"]) });
    const fdevCb = await hubFixture({
      workerEnvIds: [CA, CB], roles: { c2: cbExtRole },
      plans: [{ needle: "udev-cb", steps: [act("d-cb", "coding", { env_id: CB })] }],
    });
    const second = await fdevCb.saveMember(CX, CB);
    fdevCb.assign(second.id);
    await fdevCb.send("[udev-cb] 让 Codex 在选定设备改代码。", { requestId: "udev-cb", targetDeviceId: CB });
    const [,dt] = await fdevCb.ready(2);
    eq([dt?.memberExecution?.memberId, dt?.envId], [second.id, CB]);
  });
});

const cls = (name: string, args: Rec, extra: Rec = {}) =>
  classifyToolAction({ name, args, ...extra } as Parameters<typeof classifyToolAction>[0]);
const surf = (audience: ToolSurfaceRuntimeState["audience"], extra: Partial<ToolSurfaceRuntimeState> = {}): ToolSurfaceRuntimeState => ({
  audience, memoryEnabled: false, sharedMemoryEnabled: false, ttsEnabled: false,
  webSearchAvailable: true, customizationEnabled: false, deviceInviteAvailable: false, ...extra,
});
const makeAndroid = (id: string, grants: string[], paused = false, name = "Phone") => makeEnvDescriptor({
  id, name, kind: "reverse-ws", platform: "android", rootDir: "", executionKind: "native-device",
  capabilities: ["android-device", "android-native-v1"],
  android: {
    version: 1, catalogVersion: 3, enabled: true, paused, revision: 1, grants,
    capabilities: ANDROID_TOOL_CATALOG.map((i) => ({ action: i.action, available: true })),
  } as AndroidEnvStatus,
});
const parseBench = (pfx: string, raw: string) => raw.trim().split("\n").map((l) => {
  const [q, v] = l.split("=");
  return [q!, v!.split("|").map((n) => pfx + n)] as const;
});

const ORCH_BENCH = parseBench("kulo_", `
把深色模式打开，切换夜间主题=settings_appearance
切换成浅色模式外观=settings_appearance
查看当前的并发和角色设置配置=settings_read
读取一下现在的模型和设备设置=settings_read
修改并发上限和子智能体数量设置=settings_update
把自动归档天数改一下=settings_update
帮我打开设置页面去添加 API 密钥=settings_navigate
跳转到长期记忆设置页配置=settings_navigate
查看后台处理模型和本机小模型硬件建议=assistant_read
切换后台处理模型到已接入的 kulo-provider 或部署本机小模型=assistant_configure
注册局域网自建推理服务的免密 OpenAI 兼容模型（Ollama / vLLM）=local_model_register
搜索以前聊过的历史聊天记录=history_search
查找之前对话里提到过的原文=history_search
读取历史消息 entry_id 的完整原文=history_read
查看所有项目列表和绑定的工作目录=projects
列出这个项目下面的所有对话话题=project_conversations
新建一个项目并绑定本地工程目录=project_create
修改项目名称和项目备注=project_update
删除归档这个旧项目=project_delete
恢复刚才误删的项目=project_restore
给当前对话改个名字，修改话题标题=conversation_rename
把这个对话话题移入指定项目=conversation_move
找回还原已删除的历史对话话题=conversation_restore
搜索同一个项目里其他话题的聊天历史=project_history
看看当前有哪些可用的生图和视频生成模型能力=media_capabilities
帮我画一张赛博朋克猫咪插画图片=generate_image
生成一张产品海报生图=generate_image
生成一段五秒钟的海浪动画视频=generate_video
查询刚才提交的生图视频媒体任务进度=media_job
把这段文字转成语音朗读配音发给我=synthesize_speech
查看已保存的 SSH 服务器和应用连接列表=connections
使用已保存的 SSH 连接执行远程命令=connection_use
给运行中的工单分配授权连接权限=connection_grant
读取身份协议和协作关系身份文档=soul_read
提交一份新的人设身份协议修改提案=soul_propose
读取当前的工作协作关系文档=soul_read
把侧边栏猫咪头像表情切成开心状态=expression
生成设备配对码邀请另一台电脑接入互联=device_invite
查看后台工单的实时运行进度和子任务详情=inspect
关闭清理已经废弃的旧工单=close
刷新更新刚才那张交互卡片的内容=ui_update
画一个系统架构流程图或者柱状图 SVG 图表=ui_diagram
把工作区里的报告文件作为附件发送发布到聊天=publish_asset
打开浏览器访问动态渲染网页获取快照=browser
忘掉之前保存过的旧个人记忆=memory_forget
`);

describe("Declarative Tool Surface, WebFetch SSRF Guard & Live Sync", () => {
  it("enforces surface entries, audience/Android gates, and web_fetch SSRF guard", async () => {
    const names = TOOL_SURFACE_ENTRIES.map((e) => e.name);
    is(new Set(names).size, names.length);
    ANDROID_TOOL_CATALOG.forEach((a) => is(TOOL_SURFACE_BY_NAME.has(a.name), true));
    const mkTool = (name: string, desc = name) =>
      defineTool({ name, description: desc, parameters: obj({}), execute: async () => ({ output: [] }) });
    thr(() => assertUniqueExtensionTools([
      defineExtension({ name: "a", tools: [mkTool("dup", "a")] }),
      defineExtension({ name: "b", tools: [mkTool("dup", "b")] }),
    ]), /Duplicate tool registration 'dup'/);

    const mockTools = TOOL_SURFACE_ENTRIES.map((e) => mkTool(e.name));
    const sNames = (aud: ToolSurfaceRuntimeState["audience"], extra?: Partial<ToolSurfaceRuntimeState>) =>
      resolveSurfaceTools(mockTools, surf(aud, extra)).map((t) => t.name);
    const winTools = TOOL_SURFACE_ENTRIES.filter((e) => e.scope === "window").map((e) => e.name);
    ok(winTools.length > 15);
    const allOn = { memoryEnabled: true, sharedMemoryEnabled: true, ttsEnabled: true, customizationEnabled: true, deviceInviteAvailable: true, allowSubagents: true };
    (["chat", "computer-worker", "computer-subagent", "android-worker", "android-subagent"] as const).forEach((aud) => hasNone(sNames(aud, allOn), winTools));
    const setTools = sNames("settings", { deviceInviteAvailable: true, settingsModule: "machines" });
    eq([setTools.includes("kulo_device_invite"), setTools.includes("kulo_devices_manage")], [false, true]);
    (["models", "connections"] as const).forEach((mod) =>
      hasAll(resolveSettingsPreloadedTools(surf("settings", { settingsModule: mod })), ["kulo_assistant_read", "kulo_assistant_configure"]),
    );
    no(resolveSettingsPreloadedTools(surf("settings", { settingsModule: "workers" })).includes("kulo_assistant_read"));

    hasNone(sNames("computer-worker", { readOnly: true, ttsEnabled: true }), ["kulo_media_export", "kulo_synthesize_speech", "kulo_ui_show", "kulo_inspect_asset"]);
    const subT = sNames("computer-subagent", { readOnly: false, allowSubagents: true });
    hasNone(subT, ["kulo_report", "kulo_wait", "kulo_subagent"]);
    for (const audience of ["computer-worker", "computer-subagent"] as const) {
      for (const readOnly of [false, true]) {
        const names = sNames(audience, { ...allOn, readOnly });
        no(names.includes("kulo_media_export"), names.includes("kulo_wait"));
      }
    }

    const baseGrants = ["observe", "control", "apps"];
    const hr = Object.keys(ANDROID_HIGH_RISK_PERMISSIONS);
    hasNone(sNames("android-worker", { androidTargets: [makeAndroid("phone-1", baseGrants)] }), hr);
    hasAll(sNames("android-worker", { androidTargets: [makeAndroid("phone-1", [...baseGrants, "shell"])] }), hr);
    const tier = (n: string, ro: boolean) => TOOL_SURFACE_BY_NAME.get(n)!.tierFor(surf("android-worker", { readOnly: ro }));
    eq([tier("android_open", false), tier("android_open", true), tier("android_screen", true)], ["resident", "deferred", "resident"]);

    const fetchPage = vi.fn(async (url: string) => ({ url, title: "Spec", content: "Public spec body", truncated: false, sources: [{ id: "s1", title: "Spec", url }] }));
    const wf = createWebFetchTool(() => ({ fetch: fetchPage }) as never);
    const mkApi = (status: string) => ({
      conversationId: 42,
      snapshot: async (doc: { kind: string }) => doc.kind === KuloStateDoc.kind
        ? { tickets: { "T-1": { id: "T-1", status, workerConversationId: 42, runEpoch: 1 } }, conversationToTicket: { "42": "T-1" }, conversationToTopic: {}, topics: {} }
        : doc.kind === SettingsAssistantDoc.kind ? { conversationId: null } : undefined,
    }) as unknown as ToolExecutionApi;
    eq([(await wf.execute({ url: "https://93.184.216.34/spec" }, mkApi("stopped"), BG)).isError, fetchPage.mock.calls.length], [true, 0]);
    const okFetch = await wf.execute({ url: "https://93.184.216.34/spec" }, mkApi("running"), BG);
    eq([okFetch.isError, js(okFetch.output).includes("Public spec body"), (await wf.execute({ url: "http://127.0.0.1:8080/internal" }, mkApi("running"), BG)).isError, fetchPage.mock.calls.length], [undefined, true, true, 1]);
  });

  it("synchronizes live settings across Chat, Settings Assistant, Workers, and Lark/notif guard", async () => {
    const [seenMain, seenSet]: string[][][] = [[], []];
    const extReqs: Array<{ taskId: string; enabledMcpTools?: string[]; developerInstructions?: string }> = [];
    let [phase, dispPaused] = [0, false];
    const fx = await createHubFixture({
      provider: "surf-t", modelId: "m1", withTitleRouter: true, enableLocalEnv: true,
      config: {
        roles: {}, externalClients: {},
      },
      respond: (req) => {
        const offered = [...collectContextTools(req)];
        if (offered.includes("kulo_connection_prepare")) {
          seenSet.push(offered);
          return toolResults(req, "kulo_skill_read").length ? textTurn("read-genui") : toolTurn("kulo_skill_read", { id: "genui-cards" });
        }
        seenMain.push(offered);
        return [
          toolTurn("tool_search", { query: "读取设置 修改设置", limit: 3 }),
          toolTurn("kulo_settings_read", { section: "workers" }),
          toolTurn("kulo_settings_update", { block: "executor", changes: '{"maxConcurrentWorkers":5}', title: "cap" }),
          textTurn("updated"),
          toolTurn("kulo_skill_read", { id: "diagram-design" }),
        ][phase++] ?? textTurn("mounted");
      },
    });
    const { hub } = fx;
    const member = await saveFixtureMember(hub);
    installMockExternalWorker(hub, {
      onRun: async (run) => {
        extReqs.push({
          taskId: run.run.taskId,
          enabledMcpTools: run.req.enabledMcpTools,
          developerInstructions: run.req.developerInstructions,
        });
        if (!dispPaused && run.req.projectId) {
          dispPaused = true;
          await run.callHubTool(hub, "kulo_task_report", { state: "blocked", summary: "wait", question: "go?" });
          run.finish("completed");
          return;
        }
        run.emitText("Done.");
        await run.callHubTool(hub, "kulo_task_report", { state: "ready", summary: "ok" });
        run.finish("completed");
      },
    });
    await sendAndWait(hub, "cap 5");
    const [card] = await hub.uiCards.snapshot(Number(hub.rootConversation.id));
    await hub.submitUiAction({ cardId: card!.cardId, revision: card!.revision, actionId: card!.actions[0]!.id, values: {}, commandId: "approve-cap" });
    await hub.memoryRuntime.builtinMemory.setEnabled(false, 1, BG);
    is(hub.getSettingsView().blocks.executor.value.maxConcurrentWorkers, 5);
    hasNone(seenMain[0], ["kulo_settings_read"]);

    await sendAndWait(hub, "diagram");
    eq([seenMain[4].includes("kulo_ui_diagram"), seenMain[5].includes("kulo_ui_diagram")], [false, true]);
    const rDoc = await hub.harness.snapshot(AgentDoc, hub.rootConversation.id, BG);
    ok((rDoc?.modelTools && !Array.isArray(rDoc.modelTools) ? rDoc.modelTools.add : []).includes("kulo_ui_diagram"));

    const sCtx: SettingsAssistantContext = { module: "connections", active: true, hasUnsavedChanges: false, appearance: "light", clientId: "win-1" };
    hub.settingsAssistant.updateContext(sCtx);
    await hub.settingsAssistant.send("genui", sCtx, "s-skill");
    await waitFor(async () => {
      const s = await hub.settingsAssistant.getSnapshot();
      return !s.live.busy && s.messages.some((m) => m.role === "assistant" && m.text.includes("read-genui"));
    });
    no(seenSet[0].includes("kulo_device_invite"));

    const { card: disp } = await createProjectAndDispatch(hub, j(fx.dir, "proj"), { tag: "sync", memberId: member.id });
    const ug = await hub.dispatchTicket({ commandId: "w-ug", title: "U", goal: "w", scope: "r", memberId: member.id, executeAt: "2099-01-01T00:00:00Z" });
    await Promise.all([waitForTicketStatus(hub, disp.id, "waiting"), waitForTicketStatus(hub, ug.id, "waiting")]);
    no((extReqs[0]?.enabledMcpTools ?? []).includes("kulo_memory_recall"));

    const bmState = await hub.memoryRuntime.builtinMemory.getStateView(BG);
    await hub.memoryRuntime.builtinMemory.setEnabled(true, bmState.revision, BG);
    const allNames = async (cid: ConversationId) => {
      const a = await (await hub.harness.conversation(cid, BG))!.agent(BG);
      return [...a.tools, ...a.deferred].map((t) => t.name);
    };
    const sDoc = await hub.harness.snapshot(SettingsAssistantDoc, BG);
    ok((await allNames(sDoc!.conversationId as ConversationId)).includes("kulo_memory_recall"));

    const projDir2 = j(fx.dir, "proj2");
    fs.mkdirSync(projDir2, { recursive: true });
    const proj = await hub.projects.create({ commandId: "p-mem2", name: "Proj-mem2", deviceId: "local", workspaceDir: projDir2 });
    const disp2 = await hub.dispatchTicket({ commandId: "w-p2", title: "P2", goal: "g", scope: "s", memberId: member.id, projectId: proj.id });
    const stand2 = await hub.dispatchTicket({ commandId: "w-s2", title: "S2", goal: "g", scope: "s", memberId: member.id });
    await Promise.all([waitForTicketStatus(hub, disp2.id, "ready"), waitForTicketStatus(hub, stand2.id, "ready")]);
    const p2Req = extReqs.find((r) => r.taskId === disp2.id)!;
    const s2Req = extReqs.find((r) => r.taskId === stand2.id)!;
    eq([(p2Req.enabledMcpTools ?? []).includes("kulo_memory_recall"), (s2Req.enabledMcpTools ?? []).includes("kulo_memory_recall")], [false, false]);

    await hub.steerTicket({ commandId: "w-res", ticketId: disp.id, text: "go" });
    await waitForTicketStatus(hub, disp.id, "ready");
    await hub.configureAssistantLark({ enabled: true }, BG);
    await hub.configureAssistantNotifications({ enabled: true }, BG);
    await hub.configureAssistantNotifications({ enabled: false }, BG);
    const ra = await hub.rootConversation.agent(BG);
    ok([...ra.callable, ...ra.deferred].map((t) => t.name).includes("kulo_assistant_watch"));
  });
});

describe("Tool Search Bilingual Recall, Event Injection & Compaction Pruning", () => {
  it("advertises every Android action on the main and delegated MCP tools", () => {
    const actions = ANDROID_TOOL_CATALOG.map(({ action }) => action);
    eq([...actions].sort(), [...ANDROID_ACTIONS].sort());
    for (const pool of [EXTERNAL_AGENT_MCP_TOOLS, MAIN_BRAIN_MCP_TOOLS]) {
      const tools = pool.filter(t => t.name === "kulo_android");
      is(tools.length, 1);
      const schema = tools[0]!.inputSchema;
      has(schema.required, "action");
      eq([...(schema.properties?.action?.enum ?? [])].sort(), ["list_devices", ...actions].sort());
      eq(schema.properties?.args_json?.type, "string");
    }
    ok(validateMainBrainToolArguments("kulo_android", { action: "list_devices" }));
    ok(validateMainBrainToolArguments("kulo_android", { action: "screen", args_json: "{}" }));
    ok(validateMainBrainToolArguments("kulo_android", { action: "tap", ref: "screen1:2" }));
    no(validateMainBrainToolArguments("kulo_android", { action: "tap", args_json: "{}" }));
    no(validateMainBrainToolArguments("kulo_android", { action: "android_screen" }),
      validateMainBrainToolArguments("kulo_android", { action: "screen", args_json: "[]" }));
  });

  it("achieves >=90% Top-3 bilingual recall in the Orchestrator and dispatches Android to a member", async () => {
    const disc = buildPhilosophyPrompt("Kulo").split("\n").find((l) => l.includes("Tool Discovery"));
    ok(Boolean(disc) && disc!.length <= 400 && /tool_search[\s\S]*<= 3|<= 3[\s\S]*tool_search/.test(disc!));

    let phase = 0;
    const seen: string[][] = [];
    const { hub } = await createHubFixture({
      provider: "rec-t", modelId: "m1", withTitleRouter: true, enableLocalEnv: true,
      config: {
        roles: {}, externalClients: {},
        customization: { repoRoot: useTempDir("kulo-rc-") } as never,
        model: { compaction: { enabled: true, reserveTokens: 256, keepRecentTokens: 120, backgroundTokens: 50_000 } },
      },
      respond: (req: TranscriptContext) => {
        seen.push([...collectContextTools(req)]);
        return ++phase === 1 ? toolTurn("tool_search", { query: "深色模式 外观", limit: 2 }) : textTurn(`P${phase} ${"padding content. ".repeat(80)}`);
      },
    });
    const member = await saveFixtureMember(hub);
    installMockExternalWorker(hub);
    vi.spyOn(hub.voice, "snapshot").mockResolvedValue({
      asr: { enabled: false, status: "not_installed" },
      tts: { enabled: true, provider: "openai", model: "tts-1", voice: "alloy", hasCredential: true },
    } as never);
    hub.bindDeviceController({
      view: () => ({ role: "hub", enabled: true, canSwitchRole: false, devices: [], sshScans: [] }) as never,
      canSwitchRole: () => false, setEnabled: async () => ({}) as never, removeDevice: async () => {},
      inspectSshCredential: () => ({ eligible: false, reason: "u" }), addSsh: async () => ({}) as never,
    });
    const pv = hub.getSettingsView().blocks.presentation;
    await hub.updateSettingsBlock("presentation", pv.revision, pv.value);
    const rootA = await hub.rootConversation.agent(BG);
    const synthT = rootA.extensions.flatMap((e) => e.tools ?? []).find((t) => t.name === "kulo_synthesize_speech")!;
    const orchPool = [...rootA.deferred, ...(rootA.deferred.some((t) => t.name === "kulo_synthesize_speech") ? [] : [synthT])];

    const searchTool = createToolSearchTool();
    const score = async (label: string, pool: typeof orchPool, bench: ReadonlyArray<readonly [string, readonly string[]]>) => {
      let hits = 0;
      const misses: string[] = [];
      const api = { agent: async () => ({ deferred: pool }) as never } as unknown as ToolExecutionApi;
      for (const [query, exp] of bench) {
        const top3 = ((await searchTool.execute({ query, limit: 3 }, api, BG)).details as { loaded: string[] }).loaded;
        if (exp.some((n) => top3.includes(n))) {
          hits += 1;
        } else {
          misses.push(`[${label}] "${query}" -> [${top3.join(",")}] vs [${exp.join("|")}]`);
        }
      }
      expect(hits / bench.length, misses.join("\n")).toBeGreaterThanOrEqual(0.9);
    };
    await score("orch", orchPool, ORCH_BENCH);

    hub.setAndroidHubIdentity("recall-and");
    const grants = ("device observe control apps screenshot notifications calendar contacts usage files fileExport "
      + "browser browserControl compute audioMicrophone audioTranscription sensors location infrared "
      + "bluetoothRead bluetoothControl wifiRead wifiWrite cellularRead networkProbe deviceDataRead").split(" ");
    const phone = makeAndroid("phone-recall", grants, false, "Pixel");
    const [oList, oGet] = [hub.envManager.listEnvs.bind(hub.envManager), hub.envManager.getEnvDescriptor.bind(hub.envManager)];
    vi.spyOn(hub.envManager, "listEnvs").mockImplementation(() => [...oList(), phone]);
    vi.spyOn(hub.envManager, "getEnvDescriptor").mockImplementation((id) => (id === "phone-recall" ? phone : oGet(id)));

    const tk = await hub.dispatchTicket({
      commandId: "and-pool", title: "A", goal: "g", scope: "s", memberId: member.id, envId: "phone-recall", executionDomain: "android",
    });
    mo(await waitForTicketStatus(hub, tk.id, "ready"), { executionDomain: "android", androidDeviceIds: ["phone-recall"] });

    await sendAndWait(hub, "dark mode");
    hasAll(seen[0], ["tool_search", "kulo_inspect_asset"]);
    no(seen[0].includes("kulo_settings_appearance"));

    const up = hub.uploads.saveUpload({ name: "s.png", bytes: TINY_PNG, ownerId: "local" });
    await sendAndWait(hub, "img", { attachments: [up] });
    const addedOf = async () => {
      const d = await hub.harness.snapshot(AgentDoc, hub.rootConversation.id, BG);
      return d?.modelTools && !Array.isArray(d.modelTools) ? (d.modelTools.add ?? []) : [];
    };
    const adds = await addedOf();
    eq([adds.indexOf("kulo_inspect_asset") > adds.indexOf("kulo_settings_appearance"), adds.includes("kulo_publish_asset"), new Set(adds).size], [true, true, adds.length]);

    await runSeq([0, 1, 2, 3], (i) => sendAndWait(hub, `msg ${i}: ${"compaction filler text. ".repeat(60)}`));
    const done = await hub.harness.waitForTask(await hub.rootConversation.compact(undefined, BG), BG);
    const out = done.state.outcome;
    if (out.status === "completed" && "submissionId" in out.result && out.result.submissionId !== undefined) {
      await (await hub.harness.submission(out.result.submissionId, BG))?.wait(BG);
    }
    await waitFor(async () => !(await addedOf()).includes("kulo_settings_appearance"));
  });
});

describe("Tool Step Summary, Prompt Budgets, Prefix Stability & OpenAI Responses Schema", () => {
  it("classifies tool actions, normalizes ACP titles, redacts errors, and projects 1:1 items", () => {
    const clsCases: Array<[string, Rec, Rec]> = [
      ...["list_chats", "read_chat", "search_messages"].map((a): [string, Rec, Rec] => ["kulo_lark_bridge", { action: a, profile: "ent" }, { category: "read", labelKey: `lark_${a}`, targetLabel: "ent", status: "running" }]),
      ["kulo_lark_bridge", { action: "propose_reply", chat_id: "oc_1", text: "sec" }, { category: "confirm", labelKey: "lark_propose_reply", status: "running" }],
      ...["configure", "sync_now", "status", "send_message", "unknown_op"].map((action): [string, Rec, Rec] => ["kulo_lark_bridge", { action }, { category: "write" }]),
      ...["snapshot", "screenshot", "get-url", "get_text", "read", "status"].map((action): [string, Rec, Rec] => ["kulo_browser", { action }, { category: "read", labelKey: "browser_observe" }]),
      ...["click", "fill", "type", "navigate", "open", "close"].map((action): [string, Rec, Rec] => ["kulo_browser", { action, url: "https://docs.example.com/login?token=s" }, { category: "write", labelKey: "browser_interact", targetLabel: "docs.example.com" }]),
      ["kulo_browser", { action: "batch", steps: [{ action: "get-url" }, { action: "snapshot" }] }, { category: "read" }],
      ["kulo_browser", { action: "batch", steps: [{ action: "fill" }, { action: "click" }] }, { category: "write" }],
      ["bash", { command: "ls" }, { category: "write" }],
      ["write", { path: "/r/a.ts" }, { category: "write", targetLabel: "a.ts" }],
      ["edit", { file_path: "/r/b.ts" }, { category: "write", targetLabel: "b.ts" }],
      ["kulo_host_action", { action: "inspect" }, { category: "other" }],
      ["mcp_custom_unknown", {}, { category: "other" }],
      ["read", { path: "/a/README.md" }, { category: "read" }],
      ["web_search", { query: "q" }, { category: "read" }],
      ["web_fetch", { url: "https://u:p@docs.github.com/a?k=1" }, { category: "read" }],
      ["kulo_history_search", { query: "d" }, { category: "read" }],
      ["kulo_history_read", { entry_id: 1 }, { category: "read" }],
      ["kulo_memory_recall", { query: "priv" }, { category: "read" }],
      ["mcp_kulo-brain_kulo_memory", { action: "recall" }, { labelKey: "memory_recall" }],
      ["mcp_kulo-brain_kulo_memory", { action: "retain" }, { labelKey: "memory_retain" }],
      ["mcp_kulo-brain_kulo_tasks", { action: "status" }, { labelKey: "kulo_status" }],
      ["mcp_kulo-brain_kulo_tasks", { action: "stop" }, { labelKey: "kulo_stop" }],
    ];
    clsCases.forEach(([n, a, exp]) => mo(cls(n, a), exp, n));
    eq([
      cls("kulo_memory_recall", { query: "sec" }).targetLabel,
      extractSafeHostname("javascript:alert(1)"),
      extractSafeHostname("https://alice:hunter2@api.example.org:8443/v1?token=sk-123"),
    ], [undefined, undefined, "api.example.org"]);

    ([
      ["kulo_lark_bridge", { category: "other", labelKey: "kulo_lark_bridge", status: "running" }],
      ["Run mcp_kulo-brain_kulo_memory", { category: "other", labelKey: "memory_access", status: "running" }],
      ["bash", { category: "write" }], ["web_fetch", { category: "read" }],
      ["mcp_kulo-brain_kulo_memory_extra", { labelKey: "generic_action" }], ["search_web_extra", { labelKey: "generic_action" }],
    ] as const).forEach(([n, exp]) => mo(liveMeta(n), exp));

    const live = extractLiveState({
      conversation: { id: 1 }, entries: [],
      docs: {
        "pi.live": { run: { id: 1 }, tools: [{ callId: "l1", name: "kulo_lark_bridge", status: "running" }, { callId: "l2", name: "kulo_browser", status: "pending" }] },
        "pi.inbox": { items: [] },
      },
    } as unknown as ConversationView);
    eq(live.activeTools?.map((t) => t.actionMeta.category), ["other", "other"]);

    const sen = "synthetic-p23-vault-secret-9876543210";
    const redact = (t: string) => redactSensitiveText(t, [sen]);
    const sm = cls("web_search", { query: `${"q".repeat(50)} ${sen} tail` }, { redactText: redact });
    eq([sm.targetLabel!.length <= 60, sm.targetLabel!.includes("synthetic-p23")], [true, false]);
    const connEx = { redactText: redact, resolveConnectionLabel: () => "GitHub" };
    mo(cls("kulo_connection_use", { connection_id: "gh", operation: "http", method: "GET", path: "/r" }, connEx), { category: "read", targetLabel: "GitHub" });
    is(cls("kulo_connection_use", { connection_id: "gh", operation: "http", method: "POST", path: "/i", body: sen }, connEx).category, "write");
    const failed = finMeta(cls("bash", { command: "deploy" }, { redactText: redact }), {
      name: "bash", isError: true, content: [{ type: "text", text: `Error: ${"a".repeat(80)}${sen}\nline2` }], redactText: redact,
    });
    eq([failed.status, failed.errorBrief!.length <= 96, /synthetic-p23|line2/.test(failed.errorBrief!)], ["error", true, false]);
    ([
      [cls("kulo_memory_recall", { query: "s" }), "kulo_memory_recall", "SECRET"],
      [liveMeta("Run mcp_kulo-brain_kulo_memory"), "Run mcp_kulo-brain_kulo_memory", "PRIV"],
    ] as const).forEach(([meta, name, text]) => is(finMeta(meta, { name, isError: true, content: [{ type: "text", text }] }).errorBrief, undefined));

    const mkE = (id: number, kind: string, model: unknown) => ({ id, kind, conversationId: 1, model: [model] }) as unknown as EntryRecord;
    const mkAsst = (id: number, content: unknown[]) => mkE(id, "pi.assistant", { role: "assistant", timestamp: id, content });
    const mkTr = (id: number, toolCallId: string, toolName: string, text: string) =>
      mkE(id, "pi.tool-result", { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: id });
    const ord = extractDisplayMessages([
      mkAsst(10, [{ type: "toolCall", id: "c1", name: "web_search", arguments: { query: "Kulo" } }, { type: "toolCall", id: "c2", name: "kulo_lark_bridge", arguments: { action: "read_chat", profile: "work" } }]),
      mkAsst(11, [{ type: "toolCall", id: "c3", name: "kulo_lark_bridge", arguments: { action: "propose_reply" } }]),
      mkAsst(12, [{ type: "toolCall", id: "c4", name: "bash", arguments: { command: "pnpm test" } }]),
      mkTr(13, "c2", "kulo_lark_bridge", "RAW LARK"), mkTr(14, "c3", "kulo_lark_bridge", '{"proposed":true}'), mkTr(15, "c1", "web_search", "RAW SEARCH"),
    ]);
    eq([ord.map((i) => i.id), ord.map((i) => i.toolCalls?.map((t) => t.actionMeta?.status))], [[10, 11, 12], [["ok", "ok"], ["awaiting_confirm"], ["running"]]]);
    no(/RAW LARK|RAW SEARCH/.test(js(ord)));

    ([["Run mcp_kulo-brain_kulo_memory", "kulo_memory"], ["run mcp_kulo-brain_kulo_dispatch", "kulo_dispatch"], ["search_web: Tokyo", "web_search"]] as const)
      .forEach(([raw, exp]) => is(normalizeToolActionName(raw), exp));
  });

  it("enforces prompt budgets, prefix stability and asset pagination <=44 KiB", async () => {
    const baseTk: TicketRecord = {
      id: "T-C", commandId: "cmd-c", title: "Craft", goal: "g", scope: "s", role: "coder", status: "running",
      readOnly: false, envId: "local", workspaceDir: "/tmp/ws", scratchDir: "/tmp/sc", projectId: "p1",
      workerConversationId: 1, runEpoch: 1, createdAt: 1, updatedAt: 1, originTopicId: "root", originConversationId: 1,
    };
    const [trusted, sandboxed, settingsP, craftRo, craftRw] = [
      buildPhilosophyPrompt("Kulo", "zh-CN", "trusted"), buildPhilosophyPrompt("Kulo", "zh-CN", "sandboxed"),
      buildSettingsPhilosophyPrompt("Kulo", "zh-CN"),
      buildExternalAgentPrompt({ ticket: { ...baseTk, readOnly: true, scratchDir: undefined }, bindingKind: "codex", workspaceMode: "read_only", materialized: [] }).developerInstructions,
      buildExternalAgentPrompt({ ticket: baseTk, bindingKind: "codex", workspaceMode: "staged", materialized: [] }).developerInstructions,
    ];
    eq([
      trusted.length < 2_400, sandboxed.length < 2_400, settingsP.length < 1_800,
      trusted.includes("[KULO_MESSAGE_SOURCE]"), /kulo_ui_diagram|kulo_dispatch|`bash`/.test(settingsP),
      craftRo.includes("scratch/notes"), craftRw.includes("staged clone"),
    ], [true, true, true, true, false, true, true]);
    [trusted, sandboxed, settingsP, craftRo, craftRw].forEach((t) => is(inspectSensitiveText(t).secrets.length, 0));

    let [online, paused] = [true, false];
    const sections = createOrchestratorSections({
      getIdentityDir: () => "/nonexistent",
      getRoles: () => ({ codex_peer: makeRolePreset({ id: "codex_peer", label: "Codex", whenToUse: "Code", prompt: "Code", external: { kind: "codex", envId: "local" } }) }),
      getExternalClients: () => ({ "codex:local": { id: "codex:local", kind: "codex", envId: "local", verifiedAt: 1, models: [], updatedAt: 1 } }),
      getEnvs: () => [makeEnvDescriptor({ id: "local", name: "MacBook", online, capabilities: ["worker-isolation"] }), { ...makeAndroid("android-1", [], paused, "Pixel"), online, capabilities: [] }],
      getMemoryConfig: () => resolveHubConfig({}).memory,
    });
    const envS = sections.find((s) => s.key === "kulo_envs")!;
    expect(sections.some(s => s.key === "kulo_roles")).toBe(false);
    const rIn = { conversationId: ROOT_CONVERSATION_ID, read: { snapshot: async () => undefined } } as any;
    const e1 = await envS.render(rIn, BG);
    expect(String(e1)).not.toContain("codex_peer");
    online = false;
    paused = true;
    eq([await envS.render(rIn, BG), /\| Status \||android \(paused\)/.test(e1)], [e1, false]);

    const rwSt = {
      tickets: { t1: { id: "t1", commandId: "c1", title: "R", goal: "R", scope: "p", status: "queued", role: "coder", envId: "local", workspaceDir: "/r", workerConversationId: 100, runEpoch: 1, createdAt: 10, updatedAt: 10 } as TicketRecord },
      topics: { root: makeTopicSummary("root", { conversationId: 1, title: "Kulo", master: true, createdAt: 1, updatedAt: 1 }) },
      conversationToTopic: { "1": "root" }, conversationToTicket: { "100": "t1" }, conversationToSubagent: {}, slots: { max: 2, holders: [] }, processedCommands: {},
    };
    const rw = () => buildRecentWorkSnapshot({ state: rwSt, projects: undefined, conversationId: 1, enabled: true });
    const qS = rw();
    rwSt.tickets.t1.status = "running";
    const rS = rw();
    is(rS.revision, qS.revision);
    rwSt.tickets.t1.status = "waiting";
    rwSt.tickets.t1.waiting = { reason: "user", since: 20, detail: "w" };
    const wS = rw();
    eq([wS.revision !== rS.revision, wS.content.includes("waiting")], [true, true]);

    const uploads = new KuloUploadStore(j(useTempDir("kulo-v6-"), "uploads"));
    const emoji = '测试"换行\n\x1b[31m🚀'.repeat(2_200);
    const saved = uploads.saveUpload({ name: "cjk.txt", mimeType: "text/plain", bytes: Buffer.from(emoji, "utf8"), ownerId: "agent:1" });
    let [off, recon, pages]: [number | null, string, number] = [0, "", 0];
    while (off !== null && pages < 30) {
      const raw = (inspectAssetContent({ assetId: saved.id, offset: off, limit: 24_000 }, uploads).output![0] as any).text as string;
      ok(Buffer.byteLength(raw, "utf8") <= MAX_ASSET_BYTES && raw.indexOf('"nextOffset":') < raw.indexOf('"text":'));
      const p = JSON.parse(raw) as { nextOffset: number | null; text: string };
      is(Buffer.from(p.text, "utf8").toString("utf8"), p.text);
      recon += p.text;
      pages += 1;
      off = p.nextOffset;
    }
    eq([pages > 1, recon], [true, emoji]);
  });

  it("preserves optional tool arguments on standalone and configured Responses connections", async () => {
    const dispatchTicket = vi.fn(async () => ({ id: "T-0001" }));
    const dTool = createOrchestratorToolsExtension({ dispatchTicket } as unknown as OrchestratorController, [], () => ({ enabled: false }) as never).tools!.find((t) => t.name === "kulo_dispatch")!;
    const unused = () => { throw new Error("unexpected tool execution"); };
    const samples = {
      kulo_dispatch: { command_id: "once", title: "t", goal: "g", scope: "s" },
      kulo_history_search: { query: "meeting" }, kulo_history_read: { recent: 3 }, kulo_publish_asset: { asset_id: "sample" },
    };
    const tools = [dTool, ...createHistoryToolsExtension(unused).tools!,
      ...createContentToolsExtension({ get: unused, scope: unused, publishAsset: unused }).tools!].filter(t => Object.hasOwn(samples, t.name));
    const sse = [
      { type: "response.created", response: { id: "r1" } },
      { type: "response.completed", response: { id: "r1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } },
    ].map((e) => `event: ${e.type}\ndata: ${js(e)}\n\n`).join("");
    const checkSchema = async (baseUrl: string, regMode: "standalone" | "configured-provider") => {
      let model = createOpenAIModelEntry("gpt-6.1-sol", baseUrl, "openai-responses", "api-openai");
      let ms = createModels();
      if (regMode === "configured-provider") {
        const mgr = new KuloProviderManager({ stateDir: useTempDir("kulo-oai-") });
        const cfg: KuloModelConfig = {
          ...resolveHubConfig({}).model, baseUrl, apiMode: "openai-responses", defaultProvider: "api-openai", defaultModel: "gpt-6.1-sol", thinkingLevel: "off", gatewayDisabled: true,
          customProviders: [{ id: "api-openai", name: "OAI", api: "openai-responses", baseUrl, models: [{ id: "gpt-6.1-sol", contextWindow: 64_000, maxTokens: 2048, reasoning: false, vision: false }] }],
        };
        mgr.syncProviders(cfg, {});
        await mgr.setApiKey("api-openai", "syn-key");
        ms = mgr.models;
        model = ms.getModel("api-openai", "gpt-6.1-sol")! as typeof model;
      } else {
        ms.setProvider(createProvider({ id: model.provider, models: [model], api: openAIResponsesApi(), auth: { apiKey: { resolve: async () => ({ auth: { apiKey: "syn-key" } }) } } }));
      }
      const reqs: any[] = [];
      const mockFetch = vi.fn<typeof globalThis.fetch>(async (_u, init) => (reqs.push(JSON.parse(String(init?.body))), new Response(sse, { headers: { "Content-Type": "text/event-stream" } })));
      await ms.completeSimple(model, { tools, messages: [{ role: "user", content: "go", timestamp: 1 }] }, { fetch: mockFetch });
      expect(reqs).toHaveLength(1);
      for (const [name, args] of Object.entries(samples)) {
        const tool = reqs[0].tools.find((t: any) => t.name === name);
        expect(tool, baseUrl).toMatchObject({ type: "function", strict: false });
        eq(tool.parameters.required ?? [], name === "kulo_history_search" ? Object.keys(args) : []);
        if (name === "kulo_dispatch") {
          expect(compile(tool.parameters).check({})).toBe(true);
          expect(tool.parameters.properties).not.toHaveProperty("member_id");
          expect(tool.parameters.properties).not.toHaveProperty("assignment_versions");
        }
        expect(compile(tool.parameters).check(args), name).toBe(true);
      }
    };
    await runSeq(["standalone", "configured-provider"] as const, async (mode) => {
      await runSeq(["https://api.openai.com/v1", "https://gateway.example/v1"], u => checkSchema(u, mode));
    });
    const callArgs = { command_id: "once", title: "t", goal: "g", scope: "s", task_kind: "coding", env_id: "local" };
    const api = { callId: "c1", conversationId: 1, taskId: 1 } as unknown as ToolExecutionApi;
    await dTool.execute({ ...callArgs, member_id: "member-1" } as never, api, BG);
    expect(dispatchTicket).not.toHaveBeenCalled();
    await dTool.execute(callArgs as never, api, BG);
    eq([dispatchTicket.mock.calls.length, dispatchTicket.mock.calls[0]![0]], [1, expect.objectContaining({ executeAt: undefined, repeatEverySeconds: undefined })]);
    expect(dispatchTicket.mock.calls[0]![0]).not.toHaveProperty("memberId");
  });
});
