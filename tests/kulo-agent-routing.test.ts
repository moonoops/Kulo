import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { Harness, MemoryStorage, UserEntry, createRegistry, type ConversationId, type EntryRecord, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  computerUseRpcTimeoutMs, defaultRolePresets, isComputerPreviewInputEvent, isComputerPreviewUpdate,
  isDeviceSystemInfo, type AgentDispatchIntent, type AgentTaskKind, type ComputerPreviewUpdate,
  type ComputerUseRequest, type ComputerUseResult, type DeviceInvitation, type DevicePeerConfig,
  type EnvNodeDescriptor, type ExternalAgentKind, type ExternalAgentResponse, type ExternalClientConnection,
  type HubToClientMessage, type HubToEnvControlMessage, type KuloSettingsView, type RolePreset,
  type SettingsAssistantContext, type TicketRecord,
} from "@kulo/protocol";
import { namedDispatchDevices as namedDevs } from "../packages/hub/src/agent-routing.js";
import { canSwitchEnvDuringRecovery as canSw, detectSenderLocalSignals as hasLocalSig, hasExplicitSenderReference as hasSenderRef, hasWorkerIsolation, resolveComputerEnvBinding, resolveNamedOrContextualEnv as resolveNamed } from "../packages/hub/src/env-routing-policy.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { KuloUserEntry } from "../packages/hub/src/chat-submissions.js";
import { EnvManager } from "../packages/env/src/bridge.js";
import { ComputerPreviewService } from "../packages/env/src/computer-preview.js";
import type { ComputerUseService } from "../packages/env/src/computer-use.js";
import { parseMacHardwareModelOutput as parseMac } from "../packages/env/src/device-info.js";
import { managedNativeProcess } from "../packages/env/src/external-agent-drivers.js";
import type { ExternalAgentService } from "../packages/env/src/external-agents.js";
import { AgentConfigurationDoc, KuloAgentConfiguration, type AgentConfigurationOptions } from "../packages/hub/src/agent-configuration.js";
import {
  AgentRoutingError, assertAgentDefaultScopes as assertScopes, assertAgentDispatchAvailable as avail,
  extractAgentDispatchIntent as ext, inferAgentTaskKind, normalizeAgentDispatchPolicy as normPol,
  resolveAgentDispatch as res, resolveRequestedAgentId, resolveRoleOrDirectClient,
} from "../packages/hub/src/agent-routing.js";
import { matchComputerDevice, resolveComputerTarget } from "../packages/hub/src/computer/computer-target.js";
import {
  planChatDevice, reconcileTopicRoutingTarget as recTarget,
  resolvePriorContextualComputerId as priorComp, verifyChatReadTargetEnv as verifyRead,
} from "../packages/hub/src/env-routing-policy.js";
import { userDisplayEntry } from "../packages/hub/src/hub-chat-pipeline.js";
import { extractDisplayMessages } from "../packages/hub/src/hub-display-projection.js";
import { formatWorkerRecoveryMessage as fmtRec } from "../packages/hub/src/prompts/events-and-jobs.js";
import { formatCrossDeviceGuard } from "../packages/hub/src/prompts/external-agent.js";
import { checkDispatchAdmission } from "../packages/hub/src/ticket-dispatch.js";
import { createAgentConfigurationToolsExtension, type AgentConfigurationToolsOptions } from "../packages/hub/src/tools-agent-configuration.js";
import { createComputerUseTools } from "../packages/hub/src/tools-computer-use.js";
import { ComputerPreviewClient, type PreviewSocket } from "../packages/web/src/features/computer-preview/preview-client.js";
import { makeEnvDescriptor, makeRolePreset } from "./helpers/domain-fixtures.js";
import { allToolResults, createHubFixture, createScriptedModels, lastUserText, reportTurn, toolTurn, waitForTopicSettled } from "./helpers/hub-harness.js";
import { assignmentWorker } from "./helpers/assignment-worker.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { connectWsClient, listenServer, startEnvAgent, type WsTestClient } from "./helpers/net-ws-harness.js";
import { createGate, registerCleanup, stubEnv, useTempDir, waitFor, writeFile } from "./helpers/temp-env.js";

const j = path.join;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eq = (a: unknown, b: unknown, msg?: string) => expect(a, msg).toEqual(b);
const mo = (a: unknown, b: object) => expect(a).toMatchObject(b);
const oc = (o: object) => expect.objectContaining(o);
const sc = (s: string) => expect.stringContaining(s);
const ac = (a: unknown[]) => expect.arrayContaining(a);
const strOf = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const has = (v: unknown, s: string) => expect(strOf(v)).toContain(s);
const noHas = (v: unknown, s: string) => expect(strOf(v)).not.toContain(s);
const ok = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(true);
};
const no = (...xs: unknown[]) => {
  for (const x of xs) expect(x).toBe(false);
};
const thr = (fn: () => unknown, rx?: RegExp | (new (...a: any[]) => Error)) => (rx ? expect(fn).toThrow(rx) : expect(fn).toThrow());
const rej = (p: Promise<unknown>, m: object | RegExp | string) =>
  (typeof m === "string" || m instanceof RegExp ? expect(p).rejects.toThrow(m) : expect(p).rejects.toMatchObject(m));
const catchErr = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const CAPS_ALL = { resume: true, cancel: true, models: true, permissions: true, collaboration: true, terminalEvidence: "native" as const };
const BASE_INFO = { hostname: "a", platform: "darwin", arch: "arm64", release: "24", cpu: "Apple", memoryBytes: 1, ips: [] as string[] };
const pol = (defaultFor: AgentTaskKind[], projectIds?: string[]) =>
  ({ dispatchPolicy: { defaultFor, ...(projectIds ? { projectIds } : {}) } });
const extRole = (id = "codex-main", kind: ExternalAgentKind = "codex", x: Partial<RolePreset> = {}): RolePreset =>
  makeRolePreset({ id, label: id, whenToUse: "Ext", external: { kind, envId: "mac", verifiedAt: 100 }, ...x });
const mkEnv = (id = "mac", x: Partial<EnvNodeDescriptor> = {}): EnvNodeDescriptor =>
  makeEnvDescriptor({ id, name: id === "mac" ? "Mac mini" : id, kind: "reverse-ws", rootDir: "/ws", ...x });
const mkMob = (id: string, platform: "android" | "ios", x: Partial<EnvNodeDescriptor> = {}) =>
  mkEnv(id, { platform, rootDir: "", executionKind: "native-device", capabilities: [], ...x });
const mkAnd = (id: string, name = "Phone") => mkMob(id, "android", {
  name, capabilities: ["android-native-v1"],
  android: { version: 1, catalogVersion: 3, enabled: true, paused: false, revision: 1, grants: ["device"], capabilities: [] },
});
const roles = {
  ...defaultRolePresets(),
  "codex-main": extRole("codex-main", "codex", { label: "代码搭子" }),
  "claude-main": extRole("claude-main", "claude-code", { label: "Claude 主力" }),
  "dsh-main": extRole("dsh-main", "dsh"),
};
const mkIntent = (name: string, agentId?: string, kind?: ExternalAgentKind): AgentDispatchIntent => ({
  version: 1, targets: [{ name, ...(agentId ? { agentId } : {}), ...(kind ? { kind } : {}) }],
});

type ToolAct = { name: string; args: Record<string, unknown> };
const dCall = (command_id: string, x: Record<string, unknown> = {}): ToolAct => ({
  name: "kulo_dispatch", args: { command_id, title: "t", goal: "g", scope: "s", task_kind: "coding", ...x },
});

async function createPairedHub(opts: {
  enableLocalEnv?: boolean; localEnvName?: string; maxConcurrentWorkers?: number; worker?: ReturnType<typeof assignmentWorker>;
} = {}) {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => (path.basename(String(f)) === ".env" ? false : exists(f)));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "",
  });
  const actions = new Map<string, ToolAct | ToolAct[] | (() => Promise<ToolAct[]>)>();
  const inputs = new Map<string, string>();
  const errs: string[] = [];
  const fx = await createHubFixture({
    http: true, enableLocalEnv: opts.enableLocalEnv ?? false,
    config: {
      ...(opts.localEnvName ? { localEnvName: opts.localEnvName } : {}),
      maxConcurrentWorkers: opts.maxConcurrentWorkers ?? 3,
      roles: {}, externalClients: {},
    },
    worker: opts.worker && ((req, meta) => {
      const last = req.messages.at(-1);
      if (last?.role === "toolResult" && last.toolName === "kulo_work" && last.isError) errs.push(JSON.stringify(last.content));
      return opts.worker!(req, meta);
    }),
    orchestrator: async (req: TranscriptContext) => {
      const last = req.messages.at(-1);
      if (last?.role === "toolResult" && last.toolName === "kulo_dispatch" && last.isError) {
        errs.push(JSON.stringify(last.content));
        return "err";
      }
      const input = lastUserText(req);
      for (const [m, act] of actions) {
        if (!input.includes(m) || inputs.has(m)) continue;
        inputs.set(m, input);
        const calls = typeof act === "function" ? await act() : Array.isArray(act) ? act : [act];
        if (calls.length) return fauxAssistantMessage(calls.map((c) => fauxToolCall(c.name, c.args)), { stopReason: "toolUse" });
        break;
      }
      return "ok";
    },
  });
  installMockExternalWorker(fx.hub, {
    onRun: async (run) => {
      if (run.req.mainBrain) run.emitText("已完成检查");
      else await run.callHubTool(fx.hub, "kulo_task_report", { state: "ready", summary: "ok" });
      run.finish("completed");
    },
  });
  const em = fx.hub.envManager;
  vi.spyOn(em, "createWorkerExecutionEnv").mockImplementation((_i, cwd) => new NodeExecutionEnv({ cwd }));
  vi.spyOn(em, "releaseWorkerExecutionEnv").mockResolvedValue({ cleanupPending: false });
  eq((await fx.api!.patch("/api/devices", { enabled: true })).status, 200);

  const pair = async (name: string): Promise<DevicePeerConfig> => {
    const inv = (await fx.api!.post<DeviceInvitation>("/api/devices/invitations", { name, hubUrl: "https://h.test" })).data;
    const rootDir = j(fx.dir, inv.deviceId);
    fs.mkdirSync(rootDir, { recursive: true });
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(inv.command)![1]!;
    const info = { ...BASE_INFO, hostname: name, platform: process.platform, arch: process.arch, memoryBytes: 0 };
    const out = await fx.api!.post<DevicePeerConfig>("/api/devices/pair", { inviteToken, rootDir, info }, { token: null });
    eq(out.status, 200);
    return out.data;
  };
  const connectEnv = async (dev: DevicePeerConfig, capabilities = ["fs", "worker-isolation"]) => {
    const c = await connectWsClient(fx.server!.envWsUrl);
    c.send({
      type: "env.register", envId: dev.deviceId, token: dev.envToken, name: dev.name,
      platform: process.platform, arch: process.arch, rootDir: dev.rootDir, capabilities,
    });
    mo(await c.nextJson(), { type: "hub.registered", envId: dev.deviceId });
    return c;
  };
  const connectChat = async (dev: DevicePeerConfig) => {
    const c = await connectWsClient<HubToClientMessage>(fx.server!.clientWsUrl, { token: dev.clientToken });
    await c.waitForJson((m) => m.type === "hub.snapshot" && m.activeTopicId === "root");
    return {
      close: c.close,
      async send(requestId: string, content: string, extra: Record<string, unknown> = {}) {
        const after = c.mark();
        c.send({ ...extra, type: "chat.send", topicId: "root", requestId, content });
        const ack = await c.waitForJson((m) => (m.type === "hub.ack" || m.type === "hub.error") && m.requestId === requestId, { after });
        mo(ack, { type: "hub.ack", topicId: "root" });
        return ack;
      },
    };
  };
  const byCmd = async (cmd: string) =>
    Object.values((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets ?? {}).find((t) => t.commandId === cmd);
  const idle = () => waitForTopicSettled(fx.hub, "root", () => true, 6_000);
  const waitReady = async (cmd: string, envId?: string) => {
    const t = await waitFor(async () => {
      const cur = await byCmd(cmd);
      return cur?.status === "ready" ? cur : undefined;
    }, { timeoutMs: 6_000, diagnose: async () => ({
      cmd, errs: errs.slice(-3),
      work: Object.values((await fx.hub.harness.snapshot(KuloStateDoc, ctx))?.tickets ?? {}).map(t => ({
        id: t.id, status: t.status, cmd: t.commandId, summary: t.latestReport?.summary,
        receipt: t.executionRoute?.kind === "assignment" && t.executionRoute.receipt, verdict: t.verification?.verdict,
      })),
    }) });
    if (envId) eq(t.envId, envId);
    return t;
  };
  const readyIdle = async (cmd: string, envId?: string) => {
    const t = await waitReady(cmd, envId);
    await idle();
    return t;
  };
  const mockEnvs = (...extra: EnvNodeDescriptor[]) => {
    const [oGet, oList] = [em.getEnvDescriptor.bind(em), em.listEnvs.bind(em)];
    vi.spyOn(em, "getEnvDescriptor").mockImplementation((id) => extra.find((e) => e.id === id) ?? oGet(id));
    vi.spyOn(em, "listEnvs").mockImplementation(() => [...oList(), ...extra]);
  };
  const patchRoot = (body: Record<string, unknown>) => fx.api!.patch<any>("/api/topics/root", body);
  return { ...fx, actions, inputs, errs, pair, connectEnv, connectChat, byCmd, waitReady, readyIdle, idle, mockEnvs, patchRoot };
}

const br = (action: string, x: Record<string, unknown> = {}): ComputerUseRequest => ({ tool: "browser", action, ...x }) as ComputerUseRequest;
const openReq = br("open", { sessionId: "kulo-t1", url: "https://e.test" });
const okRes = (req: ComputerUseRequest, platform = process.platform, data: unknown = { source: "target" }): ComputerUseResult => ({
  tool: req.tool, action: req.action, ...("sessionId" in req ? { sessionId: req.sessionId } : {}), platform, ok: true, data,
});
const mockDet: ExternalAgentResponse = {
  type: "detection",
  detection: {
    kind: "dots", installed: false, authenticated: null, models: [],
    capabilities: { resume: false, cancel: false, models: false, permissions: false, collaboration: false, terminalEvidence: "none" },
  },
};
const cu = (m: EnvManager, id: string, req: ComputerUseRequest, sig?: AbortSignal) => m.requestComputerUse(id, req, sig);
const det = (m: EnvManager, id: string) => m.requestExternalAgent(id, { operation: "detect", kind: "dots" });
const makeCompSvc = (
  rootDir: string,
  handler: (req: ComputerUseRequest, active: () => boolean, signal?: AbortSignal) => Promise<ComputerUseResult> = async (r) => okRes(r),
  capabilities = ["agent-browser", "agent-browser-v2", "agent-browser-live", "agent-desktop"],
) => {
  fs.mkdirSync(rootDir, { recursive: true });
  const v = {
    rootDir, capabilities: () => capabilities, request: vi.fn(handler), suspend: vi.fn(async () => {}), close: vi.fn(async () => {}),
    addLocalProtectedPort: vi.fn(), removeLocalProtectedPort: vi.fn(), setProtectedOrigins: vi.fn(),
  };
  return { ...v, instance: v as unknown as ComputerUseService };
};

async function mkEnvHost(envTokens: Record<string, string>) {
  const mgr = new EnvManager({ enableLocal: false, envTokens });
  await mgr.start();
  const srv = http.createServer();
  const sockets = new WebSocketServer({ server: srv });
  sockets.on("connection", (ws) => mgr.handleEnvWebSocket(ws));
  const port = await listenServer(srv, 0, "127.0.0.1", false);
  registerCleanup(async () => {
    for (const s of sockets.clients) s.terminate();
    await new Promise<void>((r) => sockets.close(() => srv.close(() => r())));
    await mgr.close();
  });
  return { mgr, url: `ws://127.0.0.1:${port}`, sockets };
}

async function connectCuEnv(url: string, envId: string, token: string, platform = "win32", x: Record<string, unknown> = {}) {
  const c = await connectWsClient<HubToEnvControlMessage>(url);
  c.send({
    type: "env.register", envId, token, name: envId, platform, arch: "x64",
    rootDir: platform === "win32" ? "C:\\kulo-env" : "/tmp/kulo-env",
    capabilities: ["agent-browser", "agent-browser-v2", "agent-browser-l0", "agent-desktop"], ...x,
  });
  await c.waitForJson((m) => m.type === "hub.registered", 5_000).catch(() => {
    throw new Error("Registration rejected");
  });
  return c;
}
const nextOf = <T extends HubToEnvControlMessage["type"]>(c: WsTestClient<HubToEnvControlMessage>, type: T) =>
  c.waitForJson<Extract<HubToEnvControlMessage, { type: T }>>((m) => m.type === type, { after: c.mark(), timeoutMs: 300_000 });
const sendCu = (c: WsTestClient<HubToEnvControlMessage>, requestId: string, result: ComputerUseResult) =>
  c.send({ type: "env.computer_result", requestId, result });
async function startCu(c: WsTestClient<HubToEnvControlMessage>, m: EnvManager, id: string, req: ComputerUseRequest) {
  const next = nextOf(c, "hub.computer_request");
  const p = cu(m, id, req);
  return { p, msg: await next };
}

describe("Agent Routing Intent, Resolution & Config", () => {
  it("extracts assignments, clauses, negations, ambiguity, escape", () => {
    const ids = (t: string, p = roles, es?: EnvNodeDescriptor[]) => ext(t, p, es)?.targets.map((x) => x.agentId);
    for (const text of [
      "让 Codex 修复", "请用代码搭子修复", "使用 codex-main 实现", "@codex-main 帮我修复",
      "Please use Codex to fix", "Codex, please fix", "用“Codex”修复", "你能不能让 Codex 修复？", "能否用 Codex 实现？",
    ]) eq(ids(text), ["codex-main"], text);
    for (const [text, id] of [
      ["交给 Claude Code 做", "claude-main"], ["Assign this to ClaudeCode", "claude-main"],
      ["任务交由 Claude Code 完成", "claude-main"], ["指派给 DeepSeek Harness 检查", "dsh-main"],
    ] as const) eq(ids(text), [id], text);

    const agy = "本机 Antigravity 兼容验收";
    const named = extRole("agy-main", "antigravity", { label: agy });
    const namedPool = { ...roles, [named.id]: named, "codex-main": { ...roles["codex-main"], ...pol(["coding"]) } };
    for (const tpl of [
      "请让「$」在临时目录创建", "请让$在临时目录创建", "交给$于临时目录执行", "让$从临时目录读取",
      "让$到临时目录测试", "请让“$”将结果返回", "让『$』把结果发回", '让"$"进行测试',
    ]) {
      const sel = ext(tpl.replace("$", agy), namedPool);
      eq(sel?.targets, [{ name: agy, agentId: named.id }]);
      mo(res({ roles: namedPool, intent: sel, requestedRole: "coder", taskKind: "coding" }), { role: named.id, source: "explicit" });
    }

    const disPool = { ...namedPool, [named.id]: { ...named, enabled: false } };
    const disSel = ext(`请让「${agy}」创建文件`, disPool);
    mo(res({ roles: disPool, intent: disSel, requestedRole: "coder", taskKind: "coding" }), { role: named.id, source: "explicit" });
    thr(() => avail(disPool[named.id], { envs: [mkEnv()] }), /兼容验收.*停用/);

    for (const bad of [
      "不要用 Codex 做", "不用 Codex", "Don't use Codex", "Use neither Codex nor Claude Code",
      "介绍一下 Codex", "比较 Codex 和 Claude Code", "Codex 支持 ACP？", "如果用 Codex 会怎样？",
      "他说“让 Codex 修复”", "> 让 Codex 修复", "```text\n让 Codex 修复\n```", "`让 Codex 修复`",
      "引用：让 Codex 修复", "OpenAI Codex is a client", "用 Claude 模型分析", "调用 Codex API",
      "How do I use Codex?", "翻译：让 Codex 修复", "<code>let Codex fix</code>",
      "看 dev@codex-main.com", "use https://codex.example/docs", "使用代码搭子指南生成",
      "不要让代码搭子执行", "如果让代码搭子执行会怎样？",
    ]) eq(ext(bad, roles), undefined, bad);

    for (const [text, exp] of [
      ["不要用 Codex，改用 Claude Code 修复", ["claude-main"]],
      ["先比较 Codex 和 Claude Code，然后让 Codex 实现", ["codex-main"]],
      ["请让 Codex 和 Claude Code 一起审查，Codex 也做测试", ["codex-main", "claude-main"]],
    ] as const) eq(ids(text), exp);
    eq(ext("用 Antigravity 实现", roles), mkIntent("Antigravity", undefined, "antigravity"));
    eq(ext("@missing-agent 请处理", roles), mkIntent("missing-agent"));
    thr(() => res({ roles, intent: mkIntent("Antigravity", undefined, "antigravity"), requestedRole: "coder" }), /Antigravity.*未配置/);

    const ambig = {
      ...roles,
      "codex-other": extRole("codex-other", "codex", { label: "办公室助手", external: { kind: "codex", envId: "office", verifiedAt: 100 } }),
    };
    const cxIn = mkIntent("Codex", undefined, "codex");
    thr(() => res({ roles: ambig, intent: cxIn, requestedRole: "codex-main" }), /多个已配置/);
    eq(res({ roles: ambig, intent: cxIn, requestedRole: "coder", envId: "mac" }).role, "codex-main");
    eq(ids("交给办公室助手修复", ambig), ["codex-other"]);
    eq(ids("用 Mac mini 上的 Codex 修复", ambig, [mkEnv(), mkEnv("office")]), ["codex-main"]);

    const esc = ext("用内置 Worker 实现", namedPool);
    thr(() => res({ roles: namedPool, intent: esc, requestedRole: "codex-main", taskKind: "coding" }), /内置 Coding Worker 已在 Kulo 0\.2\.0 移除/);
    for (const s of ["换成内置Worker处理", "交由内置 Worker 处理"]) eq(ids(s), ["coder"]);
  });

  it("enforces resolution, defaults, availability, guards, direct clients", () => {
    const r = (o: Partial<Parameters<typeof res>[0]>) => res({ roles, ...o });
    const rErr = (o: Partial<Parameters<typeof res>[0]>, rx: RegExp | typeof AgentRoutingError) => thr(() => r(o), rx);
    mo(r({ intent: mkIntent("Codex", "codex-main", "codex"), requestedRole: "hallucinated" }), { role: "codex-main", source: "explicit", readOnly: false });

    const multiPool = { ...roles, "claude-main": { ...roles["claude-main"], enabled: false } };
    const multi: AgentDispatchIntent = {
      version: 1,
      targets: [{ name: "Codex", agentId: "codex-main" }, { name: "Claude", agentId: "claude-main" }, { name: "Muse", kind: "muse" }],
    };
    for (const req of [undefined, "coder", "unknown"]) rErr({ roles: multiPool, intent: multi, requestedRole: req }, /点名了.*请明确/);
    thr(() => avail(multiPool["claude-main"], { envs: [mkEnv()] }), /claude-main.*停用/);

    const inh = { agentId: "codex-main", source: "explicit" as const, taskKind: "coding" as const, requestedName: "代码搭子", sourceEntryId: 123 };
    mo(r({ inheritedAssignment: inh, requestedRole: "writer", taskKind: "debugging" }), { role: "codex-main", taskKind: "debugging" });
    eq(r({ inheritedAssignment: inh, intent: mkIntent("Claude 主力", "claude-main"), requestedRole: "coder" }).role, "claude-main");
    rErr({ inheritedAssignment: { ...inh, agentId: "removed" }, requestedRole: "coder" }, /原任务绑定已移除/);

    const defPool = {
      ...roles,
      "codex-main": extRole("codex-main", "codex", pol(["coding", "debugging"])),
      "claude-main": extRole("claude-main", "claude-code", { readOnly: true, ...pol(["coding"], ["p1"]) }),
      "dsh-main": extRole("dsh-main", "dsh", { external: { kind: "dsh", envId: "office", verifiedAt: 100 }, ...pol(["coding"]) }),
    };
    mo(r({ roles: defPool, requestedRole: "coder", projectId: "p1", envId: "mac" }), { role: "claude-main", source: "default", readOnly: true });
    eq(r({ roles: defPool, taskKind: "coding", projectId: "p2", envId: "mac" }).role, "codex-main");
    eq(r({ roles: defPool, taskKind: "coding", envId: "office" }).role, "dsh-main");
    rErr({ roles: defPool, taskKind: "coding" }, /同优先级默认/);
    rErr({ roles: defPool }, /任务类型/);
    rErr({ roles: defPool, requestedRole: "checker" }, /内置 Coding Worker 已在 Kulo 0\.2\.0 移除/);
    rErr({ requestedRole: "engineer" }, /内置 Coding Worker 已在 Kulo 0\.2\.0 移除/);

    const multiP = {
      ...defaultRolePresets(),
      "codex-arch": extRole("codex-arch", "codex", { label: "架构师", externalClientId: "codex:mac" }),
      "codex-test": extRole("codex-test", "codex", { label: "测试员", externalClientId: "codex:mac" }),
    };
    const pIntent = ext("让 Codex 设计架构", multiP);
    mo(r({ roles: multiP, intent: pIntent, requestedRole: "codex-arch", taskKind: "architecture" }), { role: "codex-arch", source: "explicit" });
    rErr({ roles: multiP, intent: pIntent, requestedRole: "coder" }, /多个已配置/);
    for (const bad of [{ version: 2, targets: [] }, { version: 1, targets: [] }, { version: 1, targets: [{ name: "Codex", kind: "unknown" }] }]) {
      rErr({ intent: bad as AgentDispatchIntent }, AgentRoutingError);
    }

    eq(normPol({ defaultFor: ["review", "coding", "review"], projectIds: ["b", "a", "b"] }), { defaultFor: ["coding", "review"], projectIds: ["a", "b"] });
    for (const bad of [
      null, {}, { defaultFor: "coding" }, { defaultFor: ["x"] }, { defaultFor: ["coding"], secret: "v" },
      { defaultFor: ["coding"], projectIds: ["../p"] }, { defaultFor: ["coding"], projectIds: ["pw=synthetic-secret"] },
    ]) {
      const err = catchErr(() => normPol(bad));
      mo(err, { status: 400 });
      noHas(String(err), "synthetic-secret");
    }

    const a = extRole("a", "codex", pol(["coding"]));
    const b = extRole("b", "claude-code", { enabled: false, ...pol(["coding"]) });
    thr(() => assertScopes({ a, b }), /重叠/);
    assertScopes({ a, b: { ...b, external: { ...b.external!, envId: "office" } } });
    for (const k of ["grok-bot", "dots", "muse"] as const) {
      thr(() => assertScopes({ exp: extRole(k, k, { enabled: false, ...pol(["research"]) }) }), /用户点名/);
    }
    for (const [role, envs, rx] of [
      [extRole("off"), [mkEnv("mac", { online: false })], /离线/],
      [extRole("unv", "codex", { external: { kind: "codex", envId: "mac" } }), [mkEnv()], /验证/],
      [extRole("exp", "grok-bot"), [mkEnv()], /不支持稳定/],
      [extRole("ph"), [mkMob("mac", "android")], /不是.*电脑/],
      [extRole("miss"), [], /尚未接入/],
    ] as Array<[RolePreset, EnvNodeDescriptor[], RegExp]>) thr(() => avail(role, { envs }), rx);
    thr(() => avail(extRole(), { envs: [mkEnv(), mkEnv("office")], envId: "office" }), /不能改派/);

    thr(() => ext(`${Array.from({ length: 17 }, (_, i) => `@a-${i}`).join(" ")} 处理`, roles), /最多点名 16/);
    for (const label of ["bad\nname", "bad\u202ename", "x".repeat(201)]) {
      thr(() => ext("use Codex", { ...roles, u: extRole("u", "codex", { label }) }), /名称或编号/);
    }
    for (const code of [
      ".type main, @function\nbl printf@PLT", "@Override\npublic void run() {}", "@dataclass\nclass X:",
      "import { B } from '@heroui/react';", "@media (max-width: 640px) {}", "/** @param x */", "git@github.com:o/r.git",
    ]) eq(ext(code, roles), undefined, code);
    for (const [text, name] of [
      ["@cursor 重构", "cursor"], ["**@cursor** fix", "cursor"], ["Tests failed; @bolt fix", "bolt"],
    ] as const) eq(ext(text, roles), mkIntent(name));
    eq(ext("Tests failed; @devin fix", roles)?.targets, [{ name: "Devin", kind: "devin" }]);
    eq(ext("让 ResearchBot Agent 处理", roles)?.targets, [{ name: "ResearchBot Agent" }]);
    eq(ext("让小明处理", roles), undefined);

    const roPool = { ...roles, "codex-main": extRole("codex-main", "codex", pol(["review", "research"])) };
    mo(r({ roles: roPool, requestedRole: "checker" }), { role: "codex-main", readOnly: true });
    mo(r({ roles: roPool, requestedRole: "scout", intent: mkIntent("Codex", "codex-main") }), { role: "codex-main", readOnly: true });

    const builtins = defaultRolePresets();
    const mkCli = (id: string, kind: "codex" | "acp", envId: string, x: Partial<ExternalClientConnection> = {}): ExternalClientConnection =>
      ({ id, kind, envId, verifiedAt: 100, models: [], updatedAt: 100, ...x });
    const clients = {
      "codex:mac": mkCli("codex:mac", "codex", "mac"),
      "acp:mac:kimi-code": mkCli("acp:mac:kimi-code", "acp", "mac", { label: "Kimi Code", agentRef: "kimi-code", executable: "/bin/kimi", acpArgs: ["acp"] }),
    };
    const devs = [mkEnv("mac"), mkEnv("office", { name: "办公室电脑" })];
    const rc = (text: string, c = clients, reqRole?: string) =>
      r({ roles: builtins, externalClients: c, intent: ext(text, builtins, devs, c), requestedRole: reqRole });
    mo(rc("让 Codex 修 bug", clients, "coder"), { role: "client:codex:mac", source: "explicit" });
    mo(resolveRoleOrDirectClient("client:codex:mac", builtins, clients), { id: "client:codex:mac", label: "Codex", thinkingLevel: "auto" });
    mo(rc("请让 Kimi Code 审查"), { role: "client:acp:mac:kimi-code", source: "explicit" });
    const multiC = { ...clients, "codex:office": mkCli("codex:office", "codex", "office") };
    thr(() => rc("让 Codex 修", multiC), /多个已配置/);
    eq(ext("让办公室电脑上的 Codex 修", builtins, devs, multiC)?.targets[0]?.agentId, "client:codex:office");
    // 0.2.0: explicit connected external client (client:<id>, raw id, display name, or kind) always wins over defaults
    mo(r({ roles: builtins, externalClients: clients, requestedRole: "client:codex:mac" }), { role: "client:codex:mac", source: "orchestrator" });
    mo(r({ roles: builtins, externalClients: clients, requestedRole: "codex:mac" }), { role: "client:codex:mac", source: "orchestrator" });
    mo(r({ roles: builtins, externalClients: clients, requestedRole: "Kimi Code" }), { role: "client:acp:mac:kimi-code", source: "orchestrator" });
    const withDefault = { ...builtins, "claude-def": extRole("claude-def", "claude-code", pol(["coding"])) };
    mo(r({ roles: withDefault, externalClients: clients, requestedRole: "codex:mac" }), { role: "client:codex:mac", source: "orchestrator" });
    const twoRoles = { ...withDefault, "codex-alt": extRole("codex-alt", "codex") };
    mo(r({ roles: twoRoles, externalClients: clients, requestedRole: "codex-alt" }), { role: "codex-alt", source: "orchestrator" });
    rErr({ roles: withDefault }, /任务类型/);
    eq(resolveRequestedAgentId("codex:mac", { ...builtins, "codex-bound": extRole("codex-bound", "codex", { externalClientId: "codex:mac" }) }, clients), "codex-bound");
    thr(() => resolveRequestedAgentId("codex", builtins, multiC), /多个已配置/);
    eq(inferAgentTaskKind("Implement pagination helper in src/api.ts"), "coding");
    eq(inferAgentTaskKind("Debug crash exception in worker startup"), "debugging");
    eq(inferAgentTaskKind("Code review PR #42"), "review");
    eq(inferAgentTaskKind("Research SQLite WAL tuning"), "research");
    eq(inferAgentTaskKind("Check disk usage", true), "research");
    eq(inferAgentTaskKind("Update configuration file", false), "coding");
  });

  it("auto-routes zero-config verified online roles by task kind, readOnly safety, device scope & actionable ambiguity", () => {
    const base = defaultRolePresets("zh-CN");
    const bindExt = (id: string, over: Partial<RolePreset> = {}): RolePreset => ({
      ...base[id]!,
      external: { kind: "codex", envId: "mac", verifiedAt: 100 },
      ...over,
    });
    const sixRoles: Record<string, RolePreset> = {
      scout: bindExt("scout"),
      architect: bindExt("architect"),
      coder: bindExt("coder"),
      checker: bindExt("checker"),
      designer: bindExt("designer"),
      writer: bindExt("writer"),
    };
    const onlineMac = new Set(["mac"]);

    // 1. All 7 task kinds + omitted taskKind defaults on standard 6 verified online roles (zero dispatchPolicy)
    for (const [taskKind, expectedRole, expectedRo] of [
      ["research", "scout", true],
      ["review", "checker", true],
      ["architecture", "architect", false],
      ["design", "designer", false],
      ["writing", "writer", false],
      ["coding", "coder", false],
      ["debugging", "coder", false],
    ] as const) {
      mo(
        res({ roles: sixRoles, taskKind, onlineEnvIds: onlineMac }),
        { role: expectedRole, source: "default", taskKind, readOnly: expectedRo },
      );
    }
    mo(res({ roles: sixRoles, onlineEnvIds: onlineMac }), { role: "coder", source: "default", taskKind: "coding", readOnly: false });
    mo(
      res({ roles: sixRoles, workspaceMode: "read_only", onlineEnvIds: onlineMac }),
      { role: "scout", source: "default", taskKind: "research", readOnly: true },
    );

    // 2. Priority preservation: explicit mention > explicit role > dispatchPolicy > zero-config auto-match
    mo(
      res({ roles: sixRoles, intent: mkIntent("设计师", "designer"), taskKind: "coding", onlineEnvIds: onlineMac }),
      { role: "designer", source: "explicit", taskKind: "coding", readOnly: false },
    );
    mo(
      res({ roles: sixRoles, requestedRole: "designer", taskKind: "coding", onlineEnvIds: onlineMac }),
      { role: "designer", source: "orchestrator", taskKind: "coding", readOnly: false },
    );
    const withPolicy: Record<string, RolePreset> = {
      ...sixRoles,
      architect: { ...sixRoles.architect!, ...pol(["coding"]) },
    };
    mo(res({ roles: withPolicy, taskKind: "coding", onlineEnvIds: onlineMac }), { role: "architect", source: "default", taskKind: "coding" });
    // Uncovered taskKind under partial dispatchPolicy still falls back cleanly to zero-config auto-match
    mo(res({ roles: withPolicy, taskKind: "design", onlineEnvIds: onlineMac }), { role: "designer", source: "default", taskKind: "design" });
    // Explicit legacy built-in role without external binding still fails with builtin_worker_removed
    const partialExt: Record<string, RolePreset> = { ...base, coder: bindExt("coder") };
    mo(catchErr(() => res({ roles: partialExt, requestedRole: "checker", onlineEnvIds: onlineMac })), { code: "builtin_worker_removed" });

    // 3. Disabled role fallback across ladders
    for (const [disabledId, taskKind, expectedRole, expectedRo] of [
      ["coder", "coding", "architect", false],
      ["coder", "debugging", "architect", false],
      ["designer", "design", "coder", false],
      ["writer", "writing", "coder", false],
      ["architect", "architecture", "coder", false],
      ["scout", "research", "checker", true],
      ["checker", "review", "scout", true],
    ] as const) {
      const pool = { ...sixRoles, [disabledId]: { ...sixRoles[disabledId]!, enabled: false } };
      mo(res({ roles: pool, taskKind, onlineEnvIds: onlineMac }), { role: expectedRole, source: "default", taskKind, readOnly: expectedRo });
    }

    // 4. Read-only safety invariant: write tasks NEVER auto-route to readOnly roles
    const readOnlyOnly: Record<string, RolePreset> = { scout: sixRoles.scout!, checker: sixRoles.checker! };
    for (const writeKind of ["coding", "debugging", "architecture", "design", "writing"] as const) {
      const err = catchErr(() => res({ roles: readOnlyOnly, taskKind: writeKind, onlineEnvIds: onlineMac }));
      mo(err, { code: "no_external_worker_available", status: 409 });
      has(String(err), "scout");
      has(String(err), "checker");
      has(String(err), "只读");
    }
    // Even if `coder` is flipped to readOnly: true, write task skips it and falls back to writable `architect`
    const roCoderPool = { ...sixRoles, coder: { ...sixRoles.coder!, readOnly: true } };
    mo(res({ roles: roCoderPool, taskKind: "coding", onlineEnvIds: onlineMac }), { role: "architect", source: "default", taskKind: "coding", readOnly: false });

    // When all read-only roles are disabled:
    // - Multiple writable roles do NOT guess blindly on research/review -> actionable error listing online agents
    const writableOnly: Record<string, RolePreset> = {
      ...sixRoles,
      scout: { ...sixRoles.scout!, enabled: false },
      checker: { ...sixRoles.checker!, enabled: false },
    };
    const revErr = catchErr(() => res({ roles: writableOnly, taskKind: "review", onlineEnvIds: onlineMac }));
    mo(revErr, { code: "no_external_worker_available", status: 409 });
    has(String(revErr), "coder");
    has(String(revErr), "architect");
    // - Explicit workspaceMode="read_only" + taskKind="coding" picks `coder` with forced readOnly=true
    mo(
      res({ roles: writableOnly, taskKind: "coding", workspaceMode: "read_only", onlineEnvIds: onlineMac }),
      { role: "coder", source: "default", taskKind: "coding", readOnly: true },
    );

    // 5. Offline device, unverified, personal bot exclusion & hub-remote cloud role handling
    const mixedHealth: Record<string, RolePreset> = {
      coder: bindExt("coder", { external: { kind: "codex", envId: "office", verifiedAt: 100 } }),
      architect: bindExt("architect", { external: { kind: "codex", envId: "mac" } }), // unverified
      "grok-personal": extRole("grok-personal", "grok-bot", {
        label: "Grok Bot",
        external: { kind: "grok-bot", envId: "hub", executionPlane: "hub", bridgeTransport: "remote_bridge", verifiedAt: 100 },
      }),
      designer: bindExt("designer"),
      "gemini-dr": extRole("gemini-dr", "gemini-deep-research", {
        label: "Gemini Deep Research",
        external: { kind: "gemini-deep-research", envId: "hub", executionPlane: "hub", verifiedAt: 100 },
      }),
    };
    // office is offline, architect is unverified, grok-personal is explicit-only, gemini-dr is hub-remote (effectively read-only)
    // -> only writable online role is `designer`, and only read-only online role is `gemini-dr`!
    mo(res({ roles: mixedHealth, taskKind: "coding", onlineEnvIds: onlineMac }), { role: "designer", source: "default", taskKind: "coding", readOnly: false });
    mo(res({ roles: mixedHealth, taskKind: "research", onlineEnvIds: new Set() }), { role: "gemini-dr", source: "default", taskKind: "research", readOnly: true });
    // Filtering by envId="mac" excludes hub-remote `gemini-dr`, so research falls back to sole online mac role `designer` with readOnly=true
    mo(res({ roles: mixedHealth, taskKind: "research", envId: "mac", onlineEnvIds: onlineMac }), { role: "designer", source: "default", taskKind: "research", readOnly: true });

    // 6. Single custom role auto-match (writable vs read-only)
    const soloWritable = { "solo-bot": extRole("solo-bot", "codex", { label: "全能助手", readOnly: false }) };
    mo(res({ roles: soloWritable, taskKind: "coding", onlineEnvIds: onlineMac }), { role: "solo-bot", source: "default", taskKind: "coding", readOnly: false });
    mo(res({ roles: soloWritable, taskKind: "research", onlineEnvIds: onlineMac }), { role: "solo-bot", source: "default", taskKind: "research", readOnly: true });
    mo(res({ roles: soloWritable, taskKind: "review", onlineEnvIds: onlineMac }), { role: "solo-bot", source: "default", taskKind: "review", readOnly: true });
    mo(res({ roles: soloWritable, workspaceMode: "read_only", onlineEnvIds: onlineMac }), { role: "solo-bot", source: "default", taskKind: "research", readOnly: true });

    const soloReadOnly = { "solo-ro": extRole("solo-ro", "codex", { label: "只读审计", readOnly: true }) };
    mo(res({ roles: soloReadOnly, taskKind: "research", onlineEnvIds: onlineMac }), { role: "solo-ro", source: "default", taskKind: "research", readOnly: true });
    mo(res({ roles: soloReadOnly, taskKind: "review", onlineEnvIds: onlineMac }), { role: "solo-ro", source: "default", taskKind: "review", readOnly: true });
    mo(catchErr(() => res({ roles: soloReadOnly, taskKind: "coding", onlineEnvIds: onlineMac })), { code: "no_external_worker_available" });

    // 7. Ambiguous custom roles -> actionable error listing available online agent IDs & labels; disambiguated by envId or offline filtering
    const multiDevCustom: Record<string, RolePreset> = {
      "backend-bot": extRole("backend-bot", "codex", { label: "后端助手", external: { kind: "codex", envId: "mac", verifiedAt: 100 } }),
      "frontend-bot": extRole("frontend-bot", "claude-code", { label: "前端助手", external: { kind: "claude-code", envId: "office", verifiedAt: 100 } }),
    };
    const ambErr = catchErr(() => res({ roles: multiDevCustom, taskKind: "coding", onlineEnvIds: new Set(["mac", "office"]) }));
    mo(ambErr, { code: "no_external_worker_available", status: 409 });
    has(String(ambErr), "后端助手 (backend-bot)");
    has(String(ambErr), "前端助手 (frontend-bot)");
    mo(
      res({ roles: multiDevCustom, taskKind: "coding", envId: "office", onlineEnvIds: new Set(["mac", "office"]) }),
      { role: "frontend-bot", source: "default", taskKind: "coding", readOnly: false },
    );
    mo(
      res({ roles: multiDevCustom, taskKind: "coding", onlineEnvIds: new Set(["mac"]) }),
      { role: "backend-bot", source: "default", taskKind: "coding", readOnly: false },
    );

    // 8. isolated_brain self-dispatch preserved when no configured external roles are online, while online configured roles take precedence
    const agyClient: ExternalClientConnection = {
      id: "antigravity:mac", kind: "antigravity", envId: "mac", verifiedAt: 100, models: [], updatedAt: 100,
    };
    const isoBrain = { enabled: true, provider: "acp:antigravity" as const, posture: "isolated_brain" as const, clientId: agyClient.id, envId: "mac" };
    mo(
      res({
        roles: { coder: bindExt("coder", { enabled: false }) },
        externalClients: { [agyClient.id]: agyClient },
        envId: "mac", onlineEnvIds: onlineMac, mainBrain: isoBrain,
      }),
      { role: `client:${agyClient.id}`, source: "default", taskKind: "coding", readOnly: false },
    );
    mo(
      res({
        roles: sixRoles,
        externalClients: { [agyClient.id]: agyClient },
        envId: "mac", onlineEnvIds: onlineMac, mainBrain: isoBrain, taskKind: "review",
      }),
      { role: "checker", source: "default", taskKind: "review", readOnly: true },
    );

    // 9. Previously paused installations can still resume from General.
    const pausedErr = catchErr(() => checkDispatchAdmission({
      state: undefined, paused: true,
      params: { commandId: "cmd-paused", title: "t", goal: "g", scope: "s" },
      originConversationId: 1, dispatchSource: {}, activeRoles: sixRoles,
    }));
    has(String(pausedErr), "设置 → 通用");
    noHas(String(pausedErr), "运行设置");
    noHas(String(pausedErr), "设置 -> 并发与运行");
  });

  it("adapts opaque call IDs, replays once, validates IDs", async () => {
    const settings = { blocks: { roles: { revision: 1, value: {} } } } as KuloSettingsView;
    const sCtx: SettingsAssistantContext = {
      module: "workers", active: true, pageGeneration: 1, appearance: "light", hasUnsavedChanges: false, clientId: "win-a",
    };
    const wrap = (service: AgentConfigurationToolsOptions["service"]) => {
      const ex = createAgentConfigurationToolsExtension({
        service, context: async () => sCtx,
        propose: async (_id, _changes, run) => run(settings.blocks.roles.revision, () => {}) as never,
      });
      return async <T = any>(name: string, args: Record<string, unknown>, callId: string): Promise<T> => {
        const out = await ex.tools!.find((t) => t.name === `kulo_agent_configuration_${name}`)!
          .execute(args as never, { conversationId: 1, callId } as unknown as ToolExecutionApi, ctx);
        return JSON.parse(out.output.filter((i) => i.type === "text").map((i) => i.text).join("\n")) as T;
      };
    };

    const cap = vi.fn(async (_i: { commandId: string }) => ({}));
    const mock = { quickConnect: cap } as unknown as AgentConfigurationToolsOptions["service"];
    const exposed = createAgentConfigurationToolsExtension({ service: mock, context: async () => sCtx });
    eq(exposed.tools!.map(t => t.name), ["kulo_agent_configuration_scan", "kulo_agent_configuration_connect"]);
    const connect = wrap(mock);
    const args = { client_kind: "antigravity", env_id: "local", run_test: true };
    for (const cid of ["call_legacy-1:plain", "call_s|fc_1", "call_s|fc_1", "call_s|fc_2"]) await connect("connect", args, cid);
    const ids = cap.mock.calls.map(([i]) => i.commandId);
    eq(ids[0], "call_legacy-1:plain");
    ok(/^agent-call-[a-f0-9]{64}$/.test(ids[1]!), ids[2] === ids[1]);
    no(ids[3] === ids[1]);

    const { models } = createScriptedModels({ provider: "setup", modelId: "chat" });
    const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, ctx);
    await harness.root(ctx, { agent: { model: { provider: "setup", modelId: "chat" } } });
    registerCleanup(() => harness.close(ctx));
    const detInfo = { kind: "antigravity" as const, installed: true, executable: "/tmp/agy", authenticated: null, models: [], capabilities: CAPS_ALL };
    const verifyRoundtrip = vi.fn(async () => ({ sessionId: "native-s" }));
    const saveClient = vi.fn<NonNullable<AgentConfigurationOptions["saveClient"]>>(async ({ operationKey, client, commit }) => {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(AgentConfigurationDoc);
        doc.clientCommits ??= {};
        if (doc.clientCommits[operationKey]) return;
        settings.externalClients = { ...settings.externalClients, [client.id]: structuredClone(client) };
        settings.blocks.roles.revision += 1;
        doc.clientCommits[operationKey] = structuredClone(commit);
      }, ctx);
      return structuredClone(settings);
    });
    const service = new KuloAgentConfiguration({
      harness, settings: () => settings, envs: () => [makeEnvDescriptor()],
      request: async () => ({ type: "detection", detection: detInfo }),
      verifyRoundtrip, saveClient, assertContext: async () => {},
    });
    const inv = wrap(service);
    const replay = async (m: string, a: Record<string, unknown>, id: string) => {
      const first = await inv(m, a, id);
      eq(await inv(m, a, id), first);
      return first;
    };

    const conn = await replay("connect", { client_kind: "antigravity", env_id: "local", run_test: true }, "call_c|1");
    mo(conn, { clientId: "antigravity:local", enabled: true, verificationLevel: "roundtrip" });
    eq([verifyRoundtrip.mock.calls.length, saveClient.mock.calls.length, settings.blocks.roles.value], [1, 1, {}]);
    mo(await harness.snapshot(AgentConfigurationDoc, ctx), { drafts: {}, commits: {}, removals: {} });
    const scanCand = (await inv("scan", {}, "call_sc|2")).candidates.find((i: any) => i.kind === "antigravity");
    mo(scanCand, { alreadyConnected: true, connectedVerified: true });

    const invCode = { code: "invalid_agent_configuration_id" };
    await rej(service.quickConnect({ clientId: "win|op", kind: "antigravity", envId: "local", commandId: "safe" }), invCode);
    await rej(inv("connect", { client_kind: "antigravity", env_id: "local|dev", run_test: true }, "call_p|9"), invCode);
    await rej(service.quickConnect({ clientId: "win-a", kind: "antigravity", envId: "local", commandId: "bad|cmd" }), invCode);
    await rej(service.remove({ clientId: "win-a", agentId: "ext|agent", expectedRevision: 1, commandId: "safe" }), invCode);
  });
});

describe("Multi-Device Env Routing Policy", () => {
  it("distinguishes Hub Kulo paths in a dispatch brief from files on the sending computer", () => {
    const local = makeEnvDescriptor({ id: "local", name: "Macmini.local", rootDir: "/tmp/hub", capabilities: ["fs", "worker-isolation"] });
    const laptop = mkEnv("laptop-a", { name: "MacBook" }), other = mkEnv("edge-c", { name: "Edge C" });
    type Input = Parameters<typeof resolveComputerEnvBinding>[0];
    const bind = (over: Partial<Input> = {}) => resolveComputerEnvBinding({
      sourceEnvId: laptop.id, sourceRootDir: "/opt/laptop-work", localEnv: local, envs: [local, laptop, other],
      targetScope: "hub_local", userMessage: "我的手机没有弹出消息", goal: "Inspect MacMini using /Applications/Kulo.app/",
      scope: "Read logs in ~/Library/Application Support/Kulo/", pickFallbackEnvId: () => local.id, ...over,
    });
    const hub = { envId: local.id, envBinding: "hub_local", waitForSource: false };
    eq(bind(), hub);
    eq(bind({ proposedEnvId: local.id, scope: "Inspect ~/Library/Logs/Kulo/run.log" }), hub);
    for (const path of ["~/.kulo。", "`~/Library/Logs/Kulo`", "/Users/hub/Library/Application Support/Kulo Dev/",
      "C:\\Users\\hub\\AppData\\Roaming\\Kulo\\run.log"]) {
      eq(bind({ goal: "Inspect " + path, scope: "Read only" }), hub, path);
    }
    eq(bind({ externalBindingDeviceId: local.id }), { ...hub, envBinding: "agent_bound" });
    for (const over of [
      { userMessage: "检查本机日志" }, { userMessage: "查看 ~/Library/Logs/Kulo/run.log" },
      { userMessage: "帮我检查剪贴板" }, { userMessage: "查询桌面文件" },
      { goal: "Inspect /opt/laptop-work/logs" }, { goal: "Inspect /Users/alice/work/report.csv" },
      { goal: "Inspect ~/Library/Logs/Kulo-backup/" }, { goal: "Inspect ~/.kulo/../private" },
      { goal: "Inspect ~/Library/Application Support/Kulo Dev.backup" }, { goal: "Inspect ~/.kulo/.." },
      { goal: "检查 Edge C 上的日志" }, { goal: "Check my laptop" }, { goal: "Check localhost:8080" },
      { targetScope: undefined }, { targetScope: "sender_device" },
      { localEnv: { ...local, online: false } }, { localEnv: { ...local, capabilities: [] }, executionTrustMode: "sandboxed" },
    ] satisfies Partial<Input>[]) {
      eq(bind({ ...over, proposedEnvId: local.id }),
        { envId: laptop.id, envBinding: "sender_local", waitForSource: true, conflictWithSource: true }, JSON.stringify(over));
    }
    ok(bind({ proposedEnvId: other.id }).conflictWithSource, bind({ externalBindingDeviceId: other.id }).conflictWithSource);
    eq(bind({ projectDeviceId: laptop.id }).envBinding, "project");
    eq(bind({ messageTargetDeviceId: laptop.id }).envBinding, "message_target");
  });

  it("enforces local signals, envBinding, recovery, guards, phone fallback", () => {
    const local = makeEnvDescriptor({ id: "local", name: "Macmini.local", rootDir: "/tmp/hub", capabilities: ["fs", "bash", "worker-isolation"] });
    const macBook = mkEnv("device-mbp", { name: "Dev-Laptop.local", capabilities: ["fs", "bash", "browser"] });
    const phone = mkMob("pixel", "android", { name: "Pixel 9", capabilities: ["android-native-v1"] });
    const bind = (over: Partial<Parameters<typeof resolveComputerEnvBinding>[0]>) =>
      resolveComputerEnvBinding({ sourceEnvId: "laptop-a", userMessage: "调研", localEnv: local, pickFallbackEnvId: () => "local", ...over });

    for (const s of [
      "~/Downloads/a.pdf", "/Users/alice/foo.ts", "C:\\Users\\Bob\\r.docx", "localhost:3000", ":5173",
      "桌面上的截图", "check my Desktop folder", "读取剪贴板", "我电脑上打开的页面",
    ]) ok(hasLocalSig({ userMessage: s }));
    ok(hasLocalSig({ goal: "inspect /opt/r/foo", senderRootDir: "/opt/r" }));
    no(hasLocalSig({ userMessage: "调研 SQLite WAL 和 Raft" }));

    const sLoc = { envId: "laptop-a", envBinding: "sender_local", waitForSource: true };
    eq(
      bind({ targetScope: "hub_local", userMessage: "多模型对比", pickFallbackEnvId: () => "laptop-a" }),
      { envId: "local", envBinding: "hub_local", waitForSource: false },
    );
    for (const over of [
      { targetScope: "hub_local" as const, userMessage: "看看桌面 PDF" },
      { targetScope: "hub_local" as const, userMessage: "分析附件", localEnv: { ...local, online: false }, pickFallbackEnvId: () => "edge-c" },
      { proposedEnvId: "laptop-a", userMessage: "browser use" },
    ]) eq(bind(over), sLoc);
    ok(bind({ proposedEnvId: "edge-c" }).conflictWithSource, bind({ proposedEnvId: "laptop-a", targetScope: "hub_local" }).conflictWithSource);
    eq(
      bind({ sourceEnvId: "local", proposedEnvId: "local", targetScope: "hub_local", executionTrustMode: "sandboxed" }),
      { envId: "local", envBinding: "hub_local", waitForSource: false },
    );
    const customLocal = { ...local, id: "hub-macmini" };
    eq(
      bind({ sourceEnvId: "hub-macmini", proposedEnvId: "hub-macmini", targetScope: "hub_local", localEnv: customLocal, executionTrustMode: "sandboxed" }),
      { envId: "hub-macmini", envBinding: "hub_local", waitForSource: false },
    );
    eq(
      bind({ sourceEnvId: "local", proposedEnvId: "local", targetScope: "hub_local", localEnv: { ...local, online: false } }),
      { envId: "local", envBinding: "sender_local", waitForSource: true },
    );
    ok(bind({ sourceEnvId: "local", proposedEnvId: "edge-c", targetScope: "hub_local" }).conflictWithSource);

    const baseT: TicketRecord = {
      id: "T-1", commandId: "c1", title: "R", goal: "R", scope: "w", role: "scout", status: "failed",
      envId: "local", envBinding: "hub_local", workspaceDir: "/tmp/t1", workerConversationId: 2, runEpoch: 1, createdAt: 1, updatedAt: 1,
    };
    ok(canSw(baseT));
    for (const p of [
      { envBinding: undefined }, { envBinding: "sender_local" as const }, { projectId: "p1" },
      { agentAssignment: { agentId: "scout", source: "manual" as const } }, { deviceStateTouched: true }, { cleanupPending: true },
    ]) no(canSw({ ...baseT, ...p }));
    no(canSw(baseT, "laptop-a"));
    const recBase = { ticketId: "T-1", title: "X", summary: "e", attempt: 1, maxAttempts: 3 };
    has(fmtRec({ ...recBase, deviceLocked: true, envId: "laptop-a" }), "LOCKED to `laptop-a`");
    has(fmtRec({ ...recBase, deviceLocked: false, envId: "local" }), "Stateless `hub_local` task");

    const baseI = { title: "R", goal: "S", scope: "n", workspaceDir: "/tmp/t", senderSource: { deviceId: "laptop-a", name: "MBA" } };
    const hasG = (envId: string, envBinding?: "message_named") =>
      Boolean(formatCrossDeviceGuard({ envId, ...(envBinding ? { envBinding } : {}), senderSource: baseI.senderSource })?.includes("Cross-Device Guard"));
    ok(hasG("local"));
    no(hasG("laptop-a"), hasG("local", "message_named"));

    for (const [inp, out] of [
      [{ ioregProduct: '"product-name" = <"MacBook Pro (14-inch, M3 Pro)">' }, "MacBook Pro (14-inch, M3 Pro)"],
      [{ systemProfiler: "  Model Name: Mac mini" }, "Mac mini"],
      [{ sysctlHwModel: "MacBookPro18,1\n" }, "MacBookPro18,1"],
    ] as const) eq(parseMac(inp), out);
    ok(isDeviceSystemInfo({ ...BASE_INFO, model: "MacBook Pro" }));
    no(isDeviceSystemInfo({ ...BASE_INFO, model: "bad\u0000" }));

    const envs = [
      { ...local, info: { ...BASE_INFO, hostname: "Macmini.local", memoryBytes: 0, model: "Macmini9,1" } },
      { ...macBook, info: { ...BASE_INFO, hostname: "Dev-Laptop.local", memoryBytes: 0, model: "MacBook Pro (14-inch, M3 Pro)" } },
    ];
    for (const [text, exp] of [
      ["检查macmini本机ollama", [["local"]]], ["把 Mac-mini 上的删掉", [["local"]]], ["在主脑上检查", [["local"]]],
      ["不要在 macmini 上执行", []], ["check local files in ~/Downloads", []],
      ["在 MacMini 和 Macbook 上测试", [["local"], ["device-mbp"]]], ["在 MacBook Pro 上打开计算器", [["device-mbp"]]],
    ] as Array<[string, string[][]]>) eq(namedDevs(text, envs), exp, text);

    const pM = [{ text: "检查macmini本机", sourceDeviceId: "device-mbp" }];
    eq(resolveNamed({ currentText: "把 ~/.ollama 删了", priorUserTurns: pM, envs, proposedEnvId: "local" }), { envId: "local", source: "context" });
    ok(hasSenderRef("检查这台电脑上的日志"));
    eq(resolveNamed({ currentText: "检查这台电脑上的日志", priorUserTurns: pM, envs, proposedEnvId: "local" }), undefined);
    eq(resolveNamed({ currentText: "在 MacMini 和 Macbook 上测试", envs, targetScope: "sender_device" }), undefined);

    ok(hasWorkerIsolation(local));
    no(hasWorkerIsolation({ ...local, capabilities: ["fs"] }), hasWorkerIsolation({ ...local, capabilities: ["worker-isolation", "worker-isolation-unavailable"] }));

    const wEntry = {
      id: 1, ...userDisplayEntry("hi", [], { createdAt: 1, source: { deviceId: "watch-id", name: "Priv watch", kind: "watchos" } }),
    } as unknown as EntryRecord;
    const [wMsg] = extractDisplayMessages([wEntry]);
    eq(wMsg?.sourceDeviceKind, "watchos");
    noHas(wMsg, "watch-id");
    noHas(wMsg, "Priv watch");
    const plainEntry = { ...wEntry, kind: UserEntry.kind, model: [{ role: "user", content: "hi", timestamp: 1 }] } as unknown as EntryRecord;
    eq(extractDisplayMessages([plainEntry])[0]?.sourceDeviceKind, undefined);

    eq([recTarget("stale", undefined, true), recTarget("stale", "rem", true), recTarget("set", undefined, false)], [undefined, "rem", "set"]);
    const baseRead = { envs: [local, macBook], localEnvId: "local", topicTargetDeviceId: "device-mbp" };
    const pre = planChatDevice({ ...baseRead, routings: [] });
    if (!pre.ok) throw new Error(pre.code);
    mo(verifyRead({ explicitTarget: pre.envId, environment: "node:local", localEnvId: "local", operation: "read" }),
      { ok: false, code: "read_device_mismatch" });
    mo(planChatDevice({ ...baseRead, routings: [{ text: "请读取 Macmini.local 上的文件" }] }), { ok: false, code: "target_device_conflict" });

    const pEnvs = [local, macBook, phone];
    const route = (over: Partial<Parameters<typeof planChatDevice>[0]>, list = pEnvs) =>
      planChatDevice({ routings: [{ sourceDeviceId: phone.id }], localEnvId: "local", envs: list, ...over });
    const pTurns = [{ text: "打开 Dev-Laptop.local 上的浏览器", sourceDeviceId: phone.id }];
    const priorId = priorComp({ currentText: "再截个图", priorUserTurns: pTurns, envs: pEnvs });
    eq(priorId, "device-mbp");
    for (const [over, list, exp] of [
      [{}, pEnvs, { ok: true, envId: "local" }],
      [{ priorUserTurns: pTurns }, pEnvs, { ok: true, envId: "device-mbp" }],
      [{ priorUserTurns: pTurns }, [local, { ...macBook, online: false }, phone], { ok: false, code: "target_device_unavailable" }],
    ] as const) mo(route(over, [...list]), exp);
    const second = mkEnv("second");
    const explicitPeer = { envs: [local, macBook, second], proposedEnvId: second.id, sourceEnvId: macBook.id };
    for (const over of [
      { userMessage: "只看这台电脑" }, { userMessage: "检查 Macmini.local 上的文件" },
      { envs: [local, macBook, { ...second, online: false }] }, { targetScope: "sender_device" as const },
      { targetScope: "hub_local" as const }, { proposedEnvId: local.id, localEnv: { ...local, online: false } },
    ]) ok(bind({ ...explicitPeer, ...over }).conflictWithSource);
    for (const list of [[second, macBook, phone], [phone, macBook, second]]) {
      mo(route({}, list), { ok: false, code: "target_device_conflict" });
      mo(route({ requestedEnvId: second.id }, list), { ok: true, envId: second.id, via: "model" });
    }
    mo(route({}, [phone]), { ok: false, code: "target_device_unavailable" });
    mo(route({ routings: [{ sourceDeviceId: local.id }, { sourceDeviceId: macBook.id }] }), { ok: false, code: "source_device_ambiguous" });
    const phoneRead = planChatDevice({
      routings: [{ sourceDeviceId: phone.id, text: "看 README.md" }], priorUserTurns: pTurns, envs: pEnvs, localEnvId: "local",
    });
    if (!phoneRead.ok) throw new Error(phoneRead.code);
    eq(phoneRead.envId, "device-mbp");
    mo(verifyRead({ explicitTarget: phoneRead.envId, environment: "node:local", localEnvId: "local", operation: "read" }),
      { ok: false, code: "read_device_mismatch" });
  });

  it("honors a model-selected paired computer for an unbound task without inventing an alias for the user's wording", async () => {
    const f = await createPairedHub({ enableLocalEnv: true });
    const from = await f.pair("Laptop");
    const other = await f.pair("Workstation");
    await f.connectEnv(from);
    await f.connectEnv(other);
    const chat = await f.connectChat(from);
    f.actions.set("[compare]", [dCall("from", { env_id: from.deviceId }), dCall("other", { env_id: other.deviceId })]);
    await chat.send("compare", "[compare] 两台配对电脑各自跑一遍计算，对比结果");
    await f.waitReady("from", from.deviceId);
    const task = await f.readyIdle("other", other.deviceId);
    eq(task.senderSource?.deviceId, from.deviceId);
    no(canSw(task));
  });

  it("keeps an explicit sender target for a split request even when optional notes mention a different computer", async () => {
    const f = await createPairedHub({ enableLocalEnv: true, localEnvName: "Studio.local" });
    const laptop = await f.pair("Dev-Laptop.local");
    await f.connectEnv(laptop, ["fs", "worker-isolation"]);
    const chat = await f.connectChat(laptop);
    const advice = "Inspect Studio.local if needed";
    for (const [tag, id, extra] of [
      ["[legacy]", "legacy-hint", { env_id: laptop.deviceId, goal: advice }],
      ["[note]", "context-hint", { target_scope: "sender_device", context_summary: advice, goal: undefined }],
    ] as const) {
      f.actions.set(tag, dCall(id, extra));
      await chat.send("r-" + id, tag + " 在 Studio 和随身电脑上都核实一下");
      await waitFor(() => f.inputs.has(tag));
      await f.idle();
      mo(await f.byCmd(id), { envId: laptop.deviceId, envBinding: "sender_local", contextSummary: advice });
    }
  });

  it("enforces live Batch 1b routing, attachments, isolation, carry-over", async () => {
    const f = await createPairedHub({ enableLocalEnv: true, localEnvName: "Macmini.local", maxConcurrentWorkers: 4 });
    const [laptop, noSandbox] = [await f.pair("Dev-Laptop.local"), await f.pair("NoSandbox")];
    const laptopEnv = await f.connectEnv(laptop, ["fs", "worker-isolation"]);
    await f.connectEnv(noSandbox, ["fs", "bash"]);
    const chat = await f.connectChat(laptop);
    const sc = (id: string, x: Record<string, unknown> = {}) => dCall(id, x);
    const run = async (tag: string, call: ToolAct | ToolAct[], reqId: string, text: string, extra?: Record<string, unknown>) => {
      f.actions.set(tag, call);
      await chat.send(reqId, `${tag} ${text}`, extra);
    };
    const runMatch = async (tag: string, cmd: string, args: Record<string, unknown>, text: string, envId: string, match: object) => {
      await run(tag, sc(cmd, args), `r-${cmd}`, text);
      mo(await f.readyIdle(cmd, envId), match);
    };

    await runMatch(
      "[gen]", "c-gen", { target_scope: "hub_local" }, "对比 SQLite WAL 和 Raft", "local",
      { envBinding: "hub_local", memberExecution: { memberId: "kulo", mode: "self" }, senderSource: { deviceId: laptop.deviceId } },
    );
    await runMatch("[desk]", "c-desk", { target_scope: "hub_local" }, "看看桌面上的报销单", laptop.deviceId, { envBinding: "sender_local" });
    await runMatch(
      "[notice]", "c-notice", { target_scope: "hub_local", goal: "Inspect MacMini for missing notifications", scope: "Read ~/Library/Logs/Kulo/run.log" },
      "我的手机没有弹出消息", "local", { envBinding: "hub_local", senderSource: { deviceId: laptop.deviceId } },
    );

    const up = f.hub.uploads.saveUpload({ name: "q3.md", mimeType: "text/markdown", bytes: Buffer.from("# Q3\n") });
    f.hub.uploads.bindAttachments([up], "conversation:1");
    const phone = mkAnd("phone-1", "Android");
    f.mockEnvs(phone);
    f.actions.set("[pa]", sc("c-pa", { attachment_ids: [up.id] }));
    await f.hub.sendUserMessage("[pa] 总结报告", {
      principalId: phone.id, requestId: "r-pa", source: { deviceId: phone.id, name: phone.name, kind: "android" },
    });
    mo(await f.readyIdle("c-pa", "local"), { executionDomain: "computer", envBinding: "hub_local", memberExecution: { memberId: "kulo", mode: "self" }, inputAttachmentIds: [up.id] });

    await rej(
      f.hub.dispatchTicket({ commandId: "no-sb", title: "t", goal: "g", scope: "s", role: "coder", envId: noSandbox.deviceId }),
      { code: "member_unavailable" },
    );

    await run(
      "[both]", [sc("c-bm", { env_id: "local" }), sc("c-bl", { env_id: laptop.deviceId }), sc("c-bs", { target_scope: "sender_device" })],
      "r-both", "在 MacMini 和 Macbook 上测试 browser use",
    );
    ok(Boolean(await f.waitReady("c-bm", "local")));
    mo(await f.waitReady("c-bl", laptop.deviceId), { envBinding: "sender_local" });
    mo(await f.readyIdle("c-bs", laptop.deviceId), { envBinding: "sender_local" });

    await laptopEnv.close();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor(laptop.deviceId)?.online);

    await runMatch(
      "[m1]", "c-m1", { env_id: "local", goal: "Inspect Macmini.local ~/.ollama" },
      "检查macmini本机ollama", "local", { envBinding: "message_named" },
    );
    await runMatch(
      "[m2]", "c-m2", { env_id: "local", goal: "Inspect ~/.ollama on Macmini.local" },
      "顺便查 ~/.ollama 占多大空间", "local", { envBinding: "message_named" },
    );

    for (const [tag, call, reqId, text, errText, extra] of [
      ["[piv]", sc("c-piv", { env_id: "local" }), "r-piv", "现在检查这台电脑上的日志", "该消息默认在"],
      ["[gmm]", sc("c-gmm", { scope: "Inspect Macmini.local ~/Library" }), "r-gmm", "查是否还有残留", "未传入目标 env_id"],
      ["[lck]", sc("c-lck", { env_id: laptop.deviceId }), "r-lck", "跑浏览器检查", "当前会话已锁定执行设备", { targetDeviceId: "local" }],
    ] as Array<[string, ToolAct, string, string, string, Record<string, unknown>?]>) {
      await run(tag, call, reqId, text, extra);
      // A receipt acknowledges the write, before the short input window starts a turn.
      await waitFor(() => f.inputs.has(tag));
      await f.idle();
      eq(await f.byCmd(String(call.args.command_id)), undefined);
      has(f.errs, errText);
    }
  });

  it("uses an external member's own Android grant, keeps the built-in worker isolated and lets the owner coordinate", async () => {
    let target = "";
    const f = await createPairedHub({ enableLocalEnv: true, worker: assignmentWorker(() => target, "检查手机状态", "已检查") });
    const phone = mkAnd("phone-actor", "Phone");
    f.mockEnvs(phone);
    const read = vi.spyOn(f.hub.envManager, "requestAndroid").mockImplementation(async (_id, r) => ({
      version: 1, operationId: r.operationId, ticketId: r.ticketId, runEpoch: r.runEpoch, action: r.action,
      status: "completed", data: { battery: 85 },
    }));
    installMockExternalWorker(f.hub, {
      kind: "opencode", confirmSelectedModel: true,
      onRun: async run => {
        if (run.req.mainBrain) run.emitText("已完成检查");
        else {
          const result = await run.callHubTool(f.hub, "kulo_android", { action: "capabilities" });
          await run.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "手机状态检查", deliverable: JSON.stringify(result) });
        }
        run.finish("completed");
      },
    });
    vi.spyOn(f.hub.envManager, "cancelAndroid").mockImplementation(async (_id, r) => ({
      version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch, quiescent: true,
    }));
    const source = { deviceId: phone.id, name: phone.name, kind: "android" as const };
    const member = await saveFixtureMember(f.hub, "Analyst", "opencode");
    const conversationId = (await f.hub.getTopicView(member.topicId)).conversationId;
    const conv = (await f.hub.harness.conversation(conversationId as ConversationId, ctx))!;
    const text = "检查手机状态";
    await (await conv.submit({ type: "write", requestId: "direct-phone", entry: {
      kind: KuloUserEntry.kind, data: { kuloContentVersion: 1, text, attachments: [], requestId: "direct-phone", source, createdAt: Date.now() },
      model: [{ role: "user", content: text, timestamp: Date.now() }],
    } as never }, ctx)).wait(ctx);
    const entryId = Number((await conv.entries({ order: "descending" }, 1, undefined, ctx)).items[0]!.id);
    await f.hub._rt.ticketDispatch.dispatchTicketForModel({
      commandId: "direct-android", title: "phone", goal: "", scope: "", originTurn: { conversationId, inputEntryIds: [entryId] },
    }, ctx);
    mo(await f.waitReady("direct-android", "local"), { executionDomain: "android", workspaceDir: "", androidDeviceIds: [phone.id],
      memberExecution: { memberId: member.id, mode: "self" }, senderSource: { deviceId: phone.id } });

    f.actions.set("[builtin]", dCall("builtin-phone"));
    await f.hub.sendUserMessage("[builtin] 仅自己检查手机状态", { principalId: phone.id, requestId: "builtin", source });
    await waitFor(() => f.errs.length > 0);
    has(f.errs, "不支持操控手机");
    eq(await f.byCmd("builtin-phone"), undefined);
    await f.idle();

    target = member.id;
    f.actions.set("[coordinate]", dCall("coordinate-phone"));
    await f.hub.sendUserMessage("[coordinate] 请让 Analyst 检查手机状态", { principalId: phone.id, requestId: "coordinate", source });
    const parent = await f.readyIdle("coordinate-phone");
    mo(parent, { executionRoute: { kind: "own", requiredMemberIds: [member.id] }, memberExecution: { memberId: "kulo" } });
    const child = Object.values((await f.hub.harness.snapshot(KuloStateDoc, ctx))!.tickets)
      .find(t => t.executionRoute?.kind === "assignment" && t.executionRoute.parentId === parent.id);
    mo(child, { executionDomain: "android", androidDeviceIds: [phone.id], memberExecution: { memberId: member.id },
      executionRoute: { receipt: { runEpoch: 1 }, inspected: { runEpoch: 1 }, accepted: { runEpoch: 1 } } });
    expect(parent.androidDeviceIds).toBeUndefined();
    eq(read.mock.calls.map(([id, req]) => [id, req.ticketId, req.action]),
      [[phone.id, (await f.byCmd("direct-android"))!.id, "capabilities"], [phone.id, child!.id, "capabilities"]]);
  });

  it("enforces shared-topic routing, mobile domains, follow-ups, PATCH", async () => {
    const f = await createPairedHub({ enableLocalEnv: false });
    const [a, b] = [await f.pair("LaptopA"), await f.pair("DesktopB")];
    const [envA, envB] = [await f.connectEnv(a), await f.connectEnv(b)];
    const [chatA, chatB] = [await f.connectChat(a), await f.connectChat(b)];

    for (const [t, c] of [["[sa]", "c-a"], ["[sb]", "c-b"], ["[so]", "c-off"]] as const) f.actions.set(t, dCall(c));
    const spoofed = { source: { deviceId: b.deviceId, name: b.name, kind: "computer" } };
    await chatA.send("m-a", "[sa] 检查这台电脑文件", spoofed);
    const first = await f.readyIdle("c-a", a.deviceId);
    has(f.inputs.get("[sa]"), a.deviceId);
    noHas(f.inputs.get("[sa]"), b.deviceId);

    await chatB.send("m-b", "[sb] 检查本机日志");
    await f.readyIdle("c-b", b.deviceId);

    await envA.close();
    await chatA.close();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor(a.deviceId)?.online);
    const chatA2 = await f.connectChat(a);
    mo(await chatA2.send("m-a", "[sa] 检查这台电脑文件", spoofed), { deduplicated: true });
    await chatA2.send("m-off", "[so] 再检查这台电脑");
    await waitFor(async () => (await f.byCmd("c-off"))?.waiting?.reason === "env");
    await f.idle();

    f.actions.set("[st]", { name: "kulo_steer", args: { command_id: "steer-a", ticket_id: first.id, text: "more" } });
    await chatB.send("m-st", "[st] 继续原工单");
    await waitFor(async () => (await f.byCmd("c-a"))?.wakePending === true);
    await f.idle();

    const envA2 = await f.connectEnv(a);
    await f.waitReady("c-off", a.deviceId);
    ok((await f.readyIdle("c-a", a.deviceId)).runEpoch > first.runEpoch);

    const held = createGate();
    f.actions.set("[hold]", async () => {
      await held.promise;
      return [];
    });
    f.actions.set("[qb]", [
      dCall("b-a", { source_request_id: "qa" }), dCall("b-b", { source_request_id: "qb" }),
      dCall("b-st", { source_request_id: "hold-id" }), dCall("b-am"),
    ]);
    await chatA2.send("hold-id", "[hold] wait");
    await waitFor(() => f.inputs.has("[hold]"));
    mo(await chatA2.send("qa", "[qa] a", { whenBusy: "followUp" }), { delivery: "queued" });
    mo(await chatB.send("qb", "[qb] b", { whenBusy: "followUp" }), { delivery: "queued" });
    held.resolve();
    await f.waitReady("b-a", a.deviceId);
    await f.readyIdle("b-b", b.deviceId);
    eq([await f.byCmd("b-st"), await f.byCmd("b-am")], [undefined, undefined]);

    const [andPh, iphone, emptyAnd] = [mkAnd("s-ph"), mkMob("s-ios", "ios", { name: "iPhone" }), mkMob("e-and", "android", { name: "NoCap" })];
    f.mockEnvs(andPh, iphone, emptyAnd);
    vi.spyOn(f.hub.envManager, "cancelAndroid").mockImplementation(async (_id, r) => ({
      version: 1, controlId: r.controlId, ticketId: r.ticketId, runEpoch: r.runEpoch, quiescent: true,
    }));
    const member = await saveFixtureMember(f.hub, "Analyst", "opencode", a.deviceId);
    for (const [dev, kind, tag, cmd, msg, match, envId] of [
      [iphone, "ios", "[ios]", "c-ios", "整理周报", { executionDomain: "computer" }],
      [emptyAnd, "android", "[emp]", "c-emp", "查日志", { executionDomain: "computer" }],
    ] as Array<[EnvNodeDescriptor, "android" | "ios", string, string, string, Record<string, unknown>, string?]>) {
      f.actions.set(tag, dCall(cmd, { env_id: a.deviceId }));
      await f.hub.sendUserMessage(`${tag} ${msg}`, {
        principalId: dev.id, requestId: `r-${cmd}`, source: { deviceId: dev.id, name: dev.name, kind },
      });
      mo(await f.readyIdle(cmd, envId), match);
    }

    const pr = (targetDeviceId: string) => f.patchRoot({ targetDeviceId });
    await rej(
      f.hub.dispatchTicket({
        title: "t", goal: "g", scope: "s", commandId: "ios-and", memberId: member.id,
        executionDomain: "android", envId: iphone.id, androidDeviceIds: [iphone.id],
      }),
      { status: 409, code: "android_device_unavailable" },
    );
    eq((await pr(iphone.id)).status, 409);
    for (const [val, code] of [["bad\u0000id", "invalid_target_device"], ["missing", "target_device_unavailable"]] as const) {
      mo((await pr(val)).data, { code });
    }
    mo((await pr(a.deviceId)).data, { id: "root", targetDeviceId: a.deviceId });

    vi.spyOn(f.hub.envManager, "authorizeProjectDirectory").mockResolvedValue({ directoryId: "d-l", workspaceDir: a.rootDir, revision: 1 });
    const proj = await f.hub.projects.create({ commandId: "p-l", name: "P", deviceId: a.deviceId, workspaceDir: a.rootDir }, ctx);
    const pTopic = await f.hub.createTopic("PT", ctx, proj.id);
    mo(
      (await f.api!.patch<any>(`/api/topics/${encodeURIComponent(pTopic.id)}`, { targetDeviceId: b.deviceId })).data,
      { code: "project_topic_device_locked" },
    );

    const otherLocal = Object.assign(new NodeExecutionEnv({ cwd: a.rootDir }), { id: "node:local" });
    writeFile(j(a.rootDir, "secret.txt"), "local-only");
    vi.spyOn(f.hub.envManager, "createExecutionEnv").mockImplementation(() => otherLocal);
    const fileRead = vi.spyOn(otherLocal, "openBinaryReader");

    const busyGate = createGate();
    f.actions.set("[busy]", async () => {
      await busyGate.promise;
      throw new Error("sim fail");
    });
    await chatA2.send("busy-1", "[busy] wait");
    await waitFor(() => f.inputs.has("[busy]"));
    mo((await pr(b.deviceId)).data, { code: "target_device_busy" });
    busyGate.resolve();
    await f.idle();

    eq((await pr(b.deviceId)).status, 200);
    await rej(f.hub.deliverClientMessage({ type: "chat.retry", topicId: "root", requestId: "queued-before-patch" }),
      { status: 409, code: "retry_target_changed" });
    f.inputs.delete("[busy]");
    f.actions.set("[busy]", [{ name: "read", args: { path: "secret.txt" } }, dCall("c-rb")]);
    eq(await f.hub.retryTurn("root", "retry-after-patch"), { retried: true });
    await f.readyIdle("c-rb", b.deviceId);
    eq(fileRead.mock.calls.length, 0);

    await envA2.close();
    await envB.close();
    await waitFor(() => !f.hub.envManager.getEnvDescriptor(b.deviceId)?.online);
    const cleared = await pr("");
    eq([cleared.status, cleared.data.targetDeviceId], [200, undefined]);
  });
});

describe("Computer Use & External Agent Env Routing", () => {
  it("enforces opt-in, protected storage, routing, receipts, cancel", async () => {
    stubEnv({ KULO_COMPUTER_USE: "browser,unexpected" });
    thr(() => new EnvManager(), /browser,desktop only/);
    stubEnv({ KULO_COMPUTER_USE: undefined });

    const root = useTempDir("kulo-cu-");
    const locC = makeCompSvc(j(root, "priv-cu"));
    const locM = new EnvManager({ localRootDir: j(root, "env"), computerUseService: locC.instance });
    await locM.start();
    eq(locM.getEnvDescriptor("local")?.capabilities, ac(["agent-browser", "agent-desktop"]));
    mo(await cu(locM, "local", openReq), { ok: true, sessionId: openReq.sessionId });
    no(locC.request.mock.calls[0]?.[1]());
    await rej(locM.authorizeProjectDirectory("local", { projectId: "p", path: locC.rootDir, operationId: "g1" }), "protected");
    await locM.close();
    eq(locC.close.mock.calls.length, 1);

    let [aborted, clicks] = [false, 0];
    const remC = makeCompSvc(j(root, "rem-cu"), async (req, active, signal) => {
      if (req.action === "click") {
        await new Promise<void>((r) => (signal?.aborted ? r() : signal?.addEventListener("abort", () => r(), { once: true })));
        aborted = true;
        if (active()) clicks += 1;
      }
      return okRes(req);
    });
    const host = await mkEnvHost({ dev: "d-t", spoof: "sp-t", first: "f-t", second: "s-t", phone: "p-t" });
    const { mgr } = host;

    const agent = await startEnvAgent({
      hubUrl: host.url, envId: "dev", authToken: "d-t",
      rootDir: j(root, "e1"), computerUseService: remC.instance, reconnect: false,
    });
    mo(await cu(mgr, "dev", openReq), { ok: true, data: { source: "target" } });
    await rej(cu(mgr, "missing", openReq), "offline");

    const ctrl = new AbortController();
    const clickRej = rej(cu(mgr, "dev", br("click", { sessionId: openReq.sessionId, ref: "@e1" }), ctrl.signal), { name: "AbortError" });
    await waitFor(() => remC.request.mock.calls.length === 2);
    ctrl.abort();
    await clickRej;
    await waitFor(() => aborted);
    eq(clicks, 0);
    ok((await cu(mgr, "dev", br("status"))).ok);
    await agent.stop();
    ok(remC.suspend.mock.calls.length > 0);

    const noCap = makeCompSvc(j(root, "nc-cu"), undefined, []);
    await startEnvAgent({
      hubUrl: host.url, envId: "spoof", authToken: "sp-t", rootDir: j(root, "e2"),
      computerUseService: noCap.instance, capabilities: ["agent-browser", "agent-desktop"], reconnect: false,
    });
    noHas(mgr.getEnvDescriptor("spoof")?.capabilities, "agent-browser");
    await rej(cu(mgr, "spoof", openReq), "not enabled");

    await rej(connectCuEnv(host.url, "dev", "bad"), "Registration rejected");
    await connectCuEnv(host.url, "phone", "p-t", "android", { executionKind: "native-device", capabilities: ["android-device"] });
    await rej(cu(mgr, "phone", { tool: "desktop", action: "status" }), "supported computer-use driver");

    const first = await connectCuEnv(host.url, "first", "f-t", "win32");
    const second = await connectCuEnv(host.url, "second", "s-t", "win32");
    const c1 = await startCu(first, mgr, "first", openReq);
    sendCu(second, c1.msg.requestId, okRes(openReq, "win32"));
    no(await Promise.race([c1.p.then(() => true), sleep(15).then(() => false)]));
    sendCu(first, c1.msg.requestId, okRes(openReq, "win32", { target: "Windows" }));
    mo(await c1.p, { platform: "win32", data: { target: "Windows" } });

    for (const inv of [
      { ...okRes(openReq, "win32"), sessionId: "other" }, { ...okRes(openReq, "win32"), action: "click" },
      okRes(openReq, "linux"), okRes(openReq, "win32", "x".repeat(1024 * 1024)),
    ]) {
      const c = await startCu(first, mgr, "first", openReq);
      sendCu(first, c.msg.requestId, inv);
      await rej(c.p, "Invalid computer-use response");
    }

    const recop = await startCu(first, mgr, "first", openReq);
    const rRej = rej(recop.p, "reconnected");
    const repl = await connectCuEnv(host.url, "first", "f-t", "win32");
    await rRej;
    const fop = await startCu(repl, mgr, "first", br("status"));
    sendCu(repl, fop.msg.requestId, okRes(fop.msg.request, "win32"));
    mo(await fop.p, { ok: true, action: "status" });

    const flooded = Array.from({ length: 32 }, () => cu(mgr, "second", br("status")).catch(() => undefined));
    await rej(cu(mgr, "second", br("status")), "request limit");
    mgr.removeDevice("second");
    await Promise.all(flooded);
  });

  it.each(["disconnect", "remove", "disable", "credential", "lease", "close"] as const)(
    "fences pending computer-use ops on %s",
    async (reason) => {
      const host = await mkEnvHost({ dev: "d-t" });
      const { mgr } = host;
      if (reason === "lease") mgr.setDeviceConnectionLease("dev", "lease-1");
      const dev = await connectCuEnv(host.url, "dev", "d-t", "win32", reason === "lease" ? { connectionLease: "lease-1" } : {});
      const op = await startCu(dev, mgr, "dev", openReq);
      const pRej = rej(op.p, /disconnected|removed|disabled|credential|lease|closed/);
      const trig: Record<typeof reason, () => Promise<void> | void> = {
        disconnect: () => dev.close(), remove: () => mgr.removeDevice("dev"),
        disable: () => mgr.setRemoteConnectionsEnabled(false), credential: () => mgr.setDeviceCredential("dev", "repl"),
        lease: () => mgr.setDeviceConnectionLease("dev", "lease-2"), close: () => mgr.close(),
      };
      await trig[reason]();
      await pRej;
      if (reason === "lease") await rej(cu(mgr, "dev", openReq), "lease changed");
    },
  );

  it("returns PEER_UPGRADE_RECOMMENDED for legacy remote peers on v2/live actions, enforces RPC timeouts, secures ext routing", async () => {
    const legH = await mkEnvHost({ legacy: "l-t", v2: "v2-t" });
    const legM = legH.mgr;
    const legacy = await connectCuEnv(legH.url, "legacy", "l-t", "linux", { capabilities: ["agent-browser", "agent-desktop"] });
    const rec: ComputerUseRequest[] = [];
    legacy.ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString()) as HubToEnvControlMessage;
      if (m.type !== "hub.computer_request") return;
      rec.push(m.request);
      sendCu(legacy, m.requestId, okRes(m.request, "linux", {}));
    });
    const lCu = (action: string, x: Record<string, unknown> = {}) => cu(legM, "legacy", br(action, { sessionId: "s1", ...x }));
    // V2-only & live actions on legacy peers return PEER_UPGRADE_RECOMMENDED without invoking handoff
    for (const r of [
      lCu("open", { mode: "live", url: "https://l.test" }),
      lCu("press", { key: "Enter" }),
      lCu("tabs", { op: "list" }),
      lCu("batch", { steps: [{ action: "click", ref: "@e1" }] }),
    ]) {
      const result = await r;
      mo(result, { ok: false, error: { code: "PEER_UPGRADE_RECOMMENDED" } });
      noHas(result, "handoffRequired");
    }
    // Compatible v1 actions (open/snapshot/click/fill/close) still work cleanly on legacy peers
    ok((await lCu("open", { url: "https://l.test", returnSnapshot: false })).ok);
    ok((await lCu("close")).ok);
    eq(rec.map((r) => r.action), ["open", "close"]);

    const v2 = await connectCuEnv(legH.url, "v2", "v2-t");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const runTimeout = async (req: ComputerUseRequest, totalMs: number, checkMid?: number) => {
      const op = await startCu(v2, legM, "v2", req);
      let done = false;
      const p = op.p.finally(() => {
        done = true;
      });
      const cancelP = nextOf(v2, "hub.computer_cancel");
      if (checkMid) {
        await vi.advanceTimersByTimeAsync(checkMid);
        no(done);
      }
      const pRej = rej(p, "not confirmed in time");
      await vi.advanceTimersByTimeAsync(totalMs - (checkMid ?? 0));
      await pRej;
      mo(await cancelP, { requestId: op.msg.requestId });
    };
    await runTimeout(openReq, 45_000);
    const batchReq = br("batch", {
      sessionId: "kb",
      steps: [
        { action: "fill", ref: "@e1", text: "u" }, { action: "fill", ref: "@e2", text: "p" },
        { action: "click", ref: "@e3" }, { action: "wait", text: "Dash", timeoutMs: 15_000 },
      ],
    });
    const dynT = computerUseRpcTimeoutMs(batchReq);
    ok(dynT > 45_000);
    await runTimeout(batchReq, dynT, 45_000);
    vi.useRealTimers();

    const extRoot = useTempDir("kulo-ext-r-");
    const work = j(extRoot, "work");
    fs.mkdirSync(work);
    const locM = new EnvManager({ localRootDir: extRoot });
    await locM.start();
    registerCleanup(() => locM.close());
    mo(await det(locM, "local"), mockDet);
    await rej(locM.authorizeProjectDirectory("local", { projectId: "P-1", path: j(extRoot, ".kulo-env/external-agents"), operationId: "g" }), "protected");
    const nat = managedNativeProcess({
      executable: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: work,
      env: { PATH: process.env.PATH }, controlRoot: j(extRoot, ".kulo-env/external-executions"),
    });
    await sleep(150);
    await locM.releaseWorkerExecutionEnv("local", work);
    eq([nat.child.exitCode, nat.child.signalCode], [null, null]);
    ok(await nat.cleanup());

    const extH = await mkEnvHost({ device: "d-t", other: "o-t", recon: "r-t" });
    const remM = extH.mgr;
    const toolHandler = vi.fn(async () => ({ goal: "Current task only" }));
    remM.setExternalAgentToolHandler(toolHandler);
    const devS = await connectCuEnv(extH.url, "device", "d-t", "linux", { capabilities: ["external-agents"] });
    const othS = await connectCuEnv(extH.url, "other", "o-t", "linux", { capabilities: ["external-agents"] });

    const extReqM = nextOf(devS, "hub.external_agent_request");
    const extResp = det(remM, "device");
    const extReq = await extReqM;
    othS.send({ type: "env.external_agent_result", requestId: extReq.requestId, result: mockDet });
    eq(await Promise.race([extResp.then(() => "resolved"), sleep(20).then(() => "waiting")]), "waiting");
    devS.send({ type: "env.external_agent_result", requestId: extReq.requestId, result: mockDet });
    eq(await extResp, mockDet);

    const toolResP = nextOf(devS, "hub.external_agent_tool_result");
    devS.send({
      type: "env.external_agent_tool_request", requestId: "f".repeat(32), runId: "kulo:T-1:1",
      taskId: "T-1", runEpoch: 1, cwd: "/tmp/env/task", allowSubagents: false, name: "kulo_task_context", args: {}, inlineTextBytes: 4197,
    });
    mo(await toolResP, { runId: "kulo:T-1:1", taskId: "T-1", result: { goal: "Current task only" } });
    mo(toolHandler.mock.calls[0]?.[0], { envId: "device", allowSubagents: false, name: "kulo_task_context", args: {}, inlineTextBytes: 4197 });

    const ambM = nextOf(devS, "hub.external_agent_request");
    const ambRej = rej(remM.requestExternalAgent("device", { operation: "inspect", runId: "kulo:run:1" }), "inspect the existing run");
    await ambM;
    await devS.close();
    await ambRej;
    await rej(det(remM, "missing"), "offline");

    const [closeMock, stopWsMock] = [vi.fn(async () => {}), vi.fn(async () => false)];
    const mockExtSvc = {
      request: vi.fn(async () => mockDet), close: closeMock, stopProject: async () => false, stopWorkspace: stopWsMock,
      setStreamDeltaHandler: vi.fn(),
    } as unknown as ExternalAgentService;
    const reconA = await startEnvAgent({
      hubUrl: extH.url, envId: "recon", authToken: "r-t", rootDir: extRoot, reconnect: true, externalAgentService: mockExtSvc,
    });
    eq(await det(remM, "recon"), mockDet);
    await remM.releaseWorkerExecutionEnv("recon", work);
    eq(stopWsMock.mock.calls.length, 0);
    for (const s of extH.sockets.clients) s.close(1012, "reconnect");
    await sleep(800);
    eq(closeMock.mock.calls.length, 0);
    await waitFor(() => Boolean(remM.getEnvDescriptor("recon")?.online), 5_000);
    eq(await det(remM, "recon"), mockDet);
    await reconA.stop();
    eq(closeMock.mock.calls.length, 1);
  });
});

describe("resolveComputerTarget() table-driven routing & preview input", () => {
  const mkPc = (id: string, name: string, opts: { online?: boolean; caps?: string[]; kind?: EnvNodeDescriptor["kind"] } = {}) =>
    makeEnvDescriptor({
      id, name, kind: opts.kind ?? (id === "local" ? "local" : "reverse-ws"),
      online: opts.online ?? true, capabilities: opts.caps ?? ["agent-browser", "agent-browser-v2", "agent-browser-live", "agent-desktop"],
    });
  const hub = mkPc("local", "MacMini");
  const mbp = mkPc("dev-mbp", "MacBook Pro");
  const win = mkPc("dev-win", "Workstation Win");
  const iphone = makeEnvDescriptor({ id: "ios-1", name: "iPhone", kind: "reverse-ws", platform: "ios", executionKind: "native-device", capabilities: [] });
  const watch = makeEnvDescriptor({ id: "watch-1", name: "Watch Ultra", kind: "reverse-ws", platform: "watchos", executionKind: "native-device", capabilities: [] });
  const allEnvs = [hub, mbp, win, iphone, watch];

  it.each([
    {
      name: "sender computer -> sender (Option A core)",
      input: { tool: "browser" as const, source: { deviceId: mbp.id, name: mbp.name, kind: "computer" as const }, envs: allEnvs, localEnvId: "local" },
      want: { ok: true, envId: mbp.id, via: "sender" },
    },
    {
      name: "mobile sender (iOS) -> Hub",
      input: { tool: "browser" as const, source: { deviceId: iphone.id, name: iphone.name, kind: "ios" as const }, envs: allEnvs, localEnvId: "local" },
      want: { ok: true, envId: "local", via: "hub" },
    },
    {
      name: "watch sender -> Hub",
      input: { tool: "desktop" as const, source: { deviceId: watch.id, name: watch.name, kind: "watchos" as const }, envs: allEnvs, localEnvId: "local" },
      want: { ok: true, envId: "local", via: "hub" },
    },
    {
      name: "unknown sender (remote web admin) -> Hub",
      input: { tool: "browser" as const, envs: allEnvs, localEnvId: "local" },
      want: { ok: true, envId: "local", via: "hub" },
    },
    {
      name: "mobile + mode:live -> LIVE_TARGET_REQUIRED",
      input: { tool: "browser" as const, mode: "live" as const, explicitMode: "live" as const, source: { deviceId: iphone.id, kind: "ios" as const }, envs: allEnvs, localEnvId: "local" },
      want: { ok: false, code: "LIVE_TARGET_REQUIRED" },
    },
    {
      name: "sender computer + mode:live -> sender computer",
      input: { tool: "browser" as const, mode: "live" as const, explicitMode: "live" as const, source: { deviceId: mbp.id, kind: "computer" as const }, envs: allEnvs, localEnvId: "local" },
      want: { ok: true, envId: mbp.id, via: "sender" },
    },
    {
      name: "cross-PC live switch (existing live on Hub, sender is MacBook -> switches to MacBook)",
      input: {
        tool: "browser" as const, mode: "live" as const, explicitMode: "live" as const,
        existingSurface: { id: "s-live", name: "live", tool: "browser" as const, envId: "local", mode: "live" as const },
        source: { deviceId: mbp.id, name: mbp.name, kind: "computer" as const }, envs: allEnvs, localEnvId: "local",
      },
      want: { ok: true, envId: mbp.id, via: "sender", switchFromSurface: { id: "s-live", envId: "local" } },
    },
    {
      name: "explicit device overrides topicTargetDeviceId",
      input: {
        tool: "browser" as const, requestedDevice: "Workstation Win", topicTargetDeviceId: mbp.id,
        source: { deviceId: mbp.id, kind: "computer" as const }, envs: allEnvs, localEnvId: "local",
      },
      want: { ok: true, envId: win.id, via: "explicit", overrodeTopicTarget: true },
    },
    {
      name: "sender computer offline -> degrades to Hub with targetNotice",
      input: {
        tool: "browser" as const, source: { deviceId: mbp.id, name: mbp.name, kind: "computer" as const },
        envs: [hub, { ...mbp, online: false }, win], localEnvId: "local",
      },
      want: { ok: true, envId: "local", via: "hub", targetNotice: sc("MacMini") },
    },
    {
      name: "same-name managed surface continuity preserves existing device",
      input: {
        tool: "browser" as const,
        existingSurface: { id: "s-main", name: "main", tool: "browser" as const, envId: win.id, mode: "managed" as const },
        source: { deviceId: mbp.id, kind: "computer" as const }, envs: allEnvs, localEnvId: "local",
      },
      want: { ok: true, envId: win.id, via: "surface" },
    },
    {
      name: "fuzzy device matching (prefix/normalized substring)",
      input: { tool: "browser" as const, requestedDevice: "macbook", envs: allEnvs, localEnvId: "local" },
      want: { ok: true, envId: mbp.id, via: "explicit" },
    },
    {
      name: "ambiguous fuzzy device match returns DEVICE_AMBIGUOUS + candidates",
      input: { tool: "browser" as const, requestedDevice: "mac", envs: allEnvs, localEnvId: "local" },
      want: { ok: false, code: "DEVICE_AMBIGUOUS" },
    },
    {
      name: "unknown device returns DEVICE_NOT_FOUND",
      input: { tool: "browser" as const, requestedDevice: "nonexistent-pc", envs: allEnvs, localEnvId: "local" },
      want: { ok: false, code: "DEVICE_NOT_FOUND" },
    },
    {
      name: "explicit offline device returns DEVICE_OFFLINE",
      input: { tool: "browser" as const, requestedDevice: mbp.id, envs: [hub, { ...mbp, online: false }], localEnvId: "local" },
      want: { ok: false, code: "DEVICE_OFFLINE" },
    },
    {
      name: "explicit mobile phone returns CAPABILITY_UNAVAILABLE",
      input: { tool: "browser" as const, requestedDevice: iphone.id, envs: allEnvs, localEnvId: "local" },
      want: { ok: false, code: "CAPABILITY_UNAVAILABLE" },
    },
    {
      name: "Hub offline falls back to recently used capable PC with targetNotice",
      input: {
        tool: "browser" as const, source: { deviceId: iphone.id, kind: "ios" as const },
        envs: [{ ...hub, online: false }, mbp, win], localEnvId: "local", recentlyUsedEnvIds: [win.id],
      },
      want: { ok: true, envId: win.id, via: "fallback", targetNotice: sc("Workstation Win") },
    },
    {
      name: "no capable computers online -> NO_AVAILABLE_DEVICE",
      input: { tool: "browser" as const, envs: [{ ...hub, online: false }, iphone], localEnvId: "local" },
      want: { ok: false, code: "NO_AVAILABLE_DEVICE" },
    },
  ])("resolveComputerTarget: $name", ({ input, want }) => {
    mo(resolveComputerTarget(input), want);
  });

  it("matches devices by exact ID, case-insensitive name, normalized substring & online tie-break", () => {
    mo(matchComputerDevice("dev-mbp", allEnvs), { kind: "matched", env: { id: "dev-mbp" } });
    mo(matchComputerDevice("MACBOOK PRO", allEnvs), { kind: "matched", env: { id: "dev-mbp" } });
    mo(matchComputerDevice("workstation", allEnvs), { kind: "matched", env: { id: "dev-win" } });
    mo(matchComputerDevice("mac", [hub, { ...mbp, online: false }]), { kind: "matched", env: { id: "local" } });
    mo(matchComputerDevice("mac", [hub, mbp]), { kind: "ambiguous" });
  });

  it("validates preview frames/inputs, ComputerPreviewService stream & interactive preview client gating", async () => {
    const ti = (text: string) => ({ type: "input_text" as const, text });
    const frame = { mimeType: "image/jpeg" as const, data: "aW1n", capturedAt: Date.now(), deviceWidth: 1280, deviceHeight: 800 };
    ok(isComputerPreviewUpdate({ state: "live", frame }));
    no(isComputerPreviewUpdate({ state: "live", frame: { ...frame, deviceWidth: -1 } }));
    for (const ev of [
      { type: "input_mouse", eventType: "mousePressed", x: 100, y: 200, button: "left", clickCount: 1, modifiers: 0 },
      { type: "input_keyboard", eventType: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
      { type: "input_touch", eventType: "touchStart", touchPoints: [{ x: 50, y: 80, id: 1 }] },
      ti("123456"),
    ]) ok(isComputerPreviewInputEvent(ev));
    for (const bad of [
      ti(""), ti("a\x00b"), ti("x".repeat(600)),
      { type: "input_mouse", eventType: "mousePressed", x: 10, y: 20, extra: 1 }, { type: "eval", code: "alert(1)" },
    ]) no(isComputerPreviewInputEvent(bad));

    const rootDir = useTempDir("kulo-prev-");
    const rec: any[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    registerCleanup(() => new Promise<void>((r) => wss.close(() => r())));
    await new Promise<void>((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => rec.push(JSON.parse(raw.toString("utf8"))));
      ws.send(JSON.stringify({ type: "frame", seq: 1, data: "anBlZw==", metadata: { timestamp: Date.now(), deviceWidth: 1440, deviceHeight: 900 } }));
    });
    const prevSvc = new ComputerPreviewService({
      rootDir, runner: vi.fn(async () => ({ success: true, data: { enabled: true, port } })) as never,
      browserInvocation: () => ({ args: ["--session", "s1"], cwd: rootDir, env: {} }),
      desktopTarget: () => undefined, desktopEnvironment: () => ({}), queueDesktop: () => {},
    });
    registerCleanup(() => prevSvc.suspend());
    const ups: ComputerPreviewUpdate[] = [];
    const subKey = { tool: "browser" as const, sessionId: "s1" };
    registerCleanup(prevSvc.subscribe(subKey, (u) => ups.push(u)));
    await waitFor(() => ups.some((u) => u.state === "live"));
    mo(ups.find((u) => u.state === "live")?.frame, { deviceWidth: 1440, deviceHeight: 900 });
    ok(prevSvc.sendInput(subKey, { type: "input_mouse", eventType: "mousePressed", x: 320, y: 240, button: "left", clickCount: 1 }), prevSvc.sendInput(subKey, ti("42")));
    await waitFor(() => rec.filter((f) => f.type !== "ack" && f.type !== "config").length === 3);
    const ins = rec.filter((f) => f.type !== "ack" && f.type !== "config");
    mo(ins[0], { type: "input_mouse", x: 320, y: 240 });
    eq(ins.slice(1), [{ type: "input_keyboard", eventType: "char", text: "4" }, { type: "input_keyboard", eventType: "char", text: "2" }]);

    // Pi tool wrapper delegates directly to unified executor
    const piExec = vi.fn(async () => ({ ok: true, tool: "browser", action: "get-url", data: { url: "https://e.test" } }));
    const piTools = createComputerUseTools({ execute: piExec });
    eq(piTools.map((t) => t.name), ["kulo_browser", "kulo_desktop"]);
    await piTools[0]!.execute({ action: "get-url" } as never, { callId: "c1" } as never, {} as never);
    eq(piExec.mock.calls[0]?.slice(0, 2), ["browser", { action: "get-url" }]);

    // Preview client allows direct input whenever session.interactive is true (no handoff lock required)
    const sent: any[] = [];
    const sock: PreviewSocket = {
      readyState: 1, onopen: null, onmessage: null, onerror: null, onclose: null,
      send: (raw) => sent.push(JSON.parse(raw)), close: () => {},
    };
    const client = new ComputerPreviewClient({ connect: () => sock, createImageUrl: () => "blob:f", revokeImageUrl: () => {} });
    client.start();
    sock.onopen?.();
    sent.length = 0;
    const roSess = { id: "s1", topicId: "root", tool: "browser" as const, name: "main", envId: "local", deviceName: "Mac", state: "ready" as const, interactive: false };
    client.receive({ type: "preview.sessions", sessions: [roSess] });
    no(client.sendInput("s1", ti("1234")));
    const rwSess = { ...roSess, interactive: true };
    client.receive({ type: "preview.sessions", sessions: [rwSess] });
    ok(client.sendInput("s1", ti("1234")));
    eq(sent.filter((m) => m.type === "preview.input"), [{ type: "preview.input", id: "s1", event: ti("1234") }]);
    client.close();
  });
});
